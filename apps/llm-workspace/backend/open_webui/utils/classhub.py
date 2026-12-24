"""ClassHub boundary: live membership is checked by the private Node gateway.

No imported accounts, passwords, browser role claims or first-user promotion.
The short-lived signed assertion is overwritten by the gateway on every request.
"""
import asyncio
from dataclasses import dataclass
import json
import logging
import os
import re
import time
from urllib.parse import urlparse

import aiohttp
import jwt
from fastapi import HTTPException
from starlette.responses import JSONResponse

SOL_MODEL_ID = 'gpt-6.2-sol'
ASTRA_MODEL_ID = 'gpt-6.2-astra'
GPT_62_MODEL_NAMES = {ASTRA_MODEL_ID: 'Astra6.2', SOL_MODEL_ID: 'Sol6.2'}
OPENAI_BASE_URL = 'https://api.openai.com/v1'
_LEGACY_OPENAI_MODELS = (
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6-luna',
    'gpt-image-2.6-sunburst (OpenAI)',
)
OPENAI_MODEL_IDS = (*GPT_62_MODEL_NAMES, *_LEGACY_OPENAI_MODELS)
MODEL_IDS = ('deepseek-v4-1-flash-1017-uncensored', *OPENAI_MODEL_IDS)
IMAGE_MODEL = 'gpt-image-2.6-sunburst'
CLASSHUB_MAX_OUTPUT_TOKENS = 4096
CLASSHUB_IMAGE_RESERVATION_TOKENS = 10000
CLASSHUB_GENERATED_FILE_LIMIT = 20
CLASSHUB_GENERATED_BYTE_LIMIT = 50 * 1024 * 1024
CLASSHUB_GENERATED_FILE_BYTE_LIMIT = 8 * 1024 * 1024
_locks = {}
log = logging.getLogger(__name__)


def _quota_base_url():
    value = os.getenv('CLASSHUB_QUOTA_URL', '')
    parsed = urlparse(value)
    if (
        parsed.scheme != 'http'
        or parsed.hostname not in {'127.0.0.1', '::1', 'localhost'}
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path.rstrip('/') != '/api/llm/quota'
    ):
        raise HTTPException(503, 'AI 工作区用量服务尚未安全配置。')
    return value.rstrip('/')


async def _quota_call(action, user_id, payload):
    secret = os.getenv('LLM_GATEWAY_SECRET', '')
    if len(secret) < 32:
        raise HTTPException(503, 'AI 工作区用量服务尚未安全配置。')
    now = int(time.time())
    token = jwt.encode(
        {
            'sub': str(user_id),
            'iat': now,
            'exp': now + 30,
            'aud': 'classhub-llm-quota',
            'iss': 'classhub-llm-worker',
        },
        secret,
        algorithm='HS256',
    )
    try:
        timeout = aiohttp.ClientTimeout(total=5)
        async with aiohttp.ClientSession(timeout=timeout, trust_env=False) as session:
            async with session.post(
                f'{_quota_base_url()}/{action}',
                json=payload,
                allow_redirects=False,
                headers={'Authorization': f'Bearer {token}'},
            ) as response:
                if action == 'settle' and response.status == 204:
                    return {}
                try:
                    data = await response.json(content_type=None)
                except ValueError:
                    data = None
                if response.status != 200 or not isinstance(data, dict):
                    status = response.status if response.status in {400, 401, 409, 429} and isinstance(data, dict) else 503
                    raise HTTPException(status, '暂时无法核实 AI 额度，请稍后重试。' if status == 503 else data.get('detail'))
                if action == 'reserve' and (
                    not isinstance(data.get('callId'), str) or not data['callId']
                    or data.get('reservedTokens') != payload.get('amount')
                ):
                    raise HTTPException(503, '无法确认 AI 额度预留，请稍后重试。')
                return data
    except HTTPException:
        raise
    except (aiohttp.ClientError, asyncio.TimeoutError) as error:
        raise HTTPException(503, '暂时无法核实 AI 额度，请稍后重试。') from error


@dataclass
class ClassHubReservation:
    user_id: str
    call_id: str
    reserved_tokens: int
    settled: bool = False

    # Observe only the terminal usage fields. Forward every byte unchanged and
    # never log or retain a transcript. Handle split SSE lines and Responses.
    _tail: bytes = b''
    _usage: dict | None = None

    def observe(self, chunk):
        lines = (self._tail + chunk).split(b'\n')
        self._tail = lines.pop()
        if len(self._tail) > 262144:
            self._tail = b''
        for line in lines:
            if not line.startswith(b'data:') or b'"usage"' not in line:
                continue
            try:
                event = json.loads(line[5:])
                if isinstance(event, dict):
                    usage = classhub_response_usage(event.get('response') or event)
                    if usage:
                        self._usage = usage
            except (ValueError, RecursionError):
                continue

    async def settle(self, used_tokens=None):
        if self.settled:
            return True
        usage = self._usage if used_tokens is None else used_tokens
        if isinstance(usage, dict):
            body = usage
        else:
            body = {'usedTokens': 0 if usage == 0 else self.reserved_tokens}
        try:
            await _quota_call('settle', self.user_id, {'callId': self.call_id, **body})
            self.settled = True
            return True
        except HTTPException as error:
            # The unresolved reservation remains charged and therefore fails closed.
            log.warning('ClassHub quota settlement deferred: %s', error.detail)
            return False

    async def release(self):
        return await self.settle(0)


def _media_reference_count(value):
    if isinstance(value, dict):
        kind = value.get('type')
        if kind in ('input_file', 'item_reference', 'input_audio', 'input_video', 'file') or value.get('file_id'):
            raise HTTPException(400, '工作区暂不支持外部文件或历史上下文引用。')
        count = int(kind in ('image_url', 'input_image'))
        return count + sum(_media_reference_count(item) for item in value.values())
    if isinstance(value, list):
        return sum(_media_reference_count(item) for item in value)
    return 0


def _completion_output_field(payload):
    present = [name for name in ('max_tokens', 'max_completion_tokens', 'max_output_tokens') if name in payload]
    if len(present) > 1:
        if any(payload[name] != payload[present[0]] for name in present[1:]):
            raise HTTPException(400, '请只设置一个一致的模型输出上限。')
        for name in present[1:]:
            payload.pop(name)
        return present[0]
    if present:
        return present[0]
    if 'input' in payload and 'messages' not in payload:
        return 'max_output_tokens'
    model = str(payload.get('model') or '').lower()
    if re.match(r'^(?:[a-z-]+\.)?gpt-(?:[5-9]|[1-9][0-9])', model):
        return 'max_completion_tokens'
    return 'max_tokens'


async def reserve_classhub_completion(user, payload):
    if os.getenv('CLASSHUB_MODE') != 'true':
        return None
    if not isinstance(payload, dict):
        raise HTTPException(400, '模型请求格式无效。')
    if any(payload.get(key) for key in (
        'previous_response_id', 'conversation', 'prompt', 'background', 'audio',
        'web_search_options', 'best_of', 'extra_body', 'prediction',
    )):
        raise HTTPException(400, '工作区不接受无法核算的上下文或额外生成请求。')
    tools = payload.get('tools') or []
    if not isinstance(tools, list) or len(tools) > 32 or any(
        not isinstance(tool, dict) or tool.get('type') != 'function' for tool in tools
    ):
        raise HTTPException(400, '工作区仅支持本地函数工具。')
    if payload.get('modalities') not in (None, ['text']) or payload.get('service_tier') not in (None, 'auto', 'default'):
        raise HTTPException(400, '工作区仅支持标准文本输出。')
    reasoning = payload.get('reasoning') or {}
    if not isinstance(reasoning, dict) or any(effort not in (None, 'none', 'minimal', 'low', 'medium', 'high')
                                             for effort in (reasoning.get('effort'), payload.get('reasoning_effort'))):
        raise HTTPException(400, '推理级别超出工作区限制。')
    venice = payload.get('venice_parameters') or {}
    if not isinstance(venice, dict) or venice.get('enable_web_search') not in (False, None, 'off') or venice.get('enable_web_scraping'):
        raise HTTPException(400, '工作区未开放额外付费检索。')
    if 'input' in payload and 'messages' not in payload:
        payload['store'] = False
    elif payload.get('stream'):
        payload['stream_options'] = {'include_usage': True}
    output_field = _completion_output_field(payload)
    requested = payload.get(output_field, CLASSHUB_MAX_OUTPUT_TOKENS)
    if isinstance(requested, bool) or not isinstance(requested, int) or not 1 <= requested <= CLASSHUB_MAX_OUTPUT_TOKENS:
        raise HTTPException(400, f'模型输出上限必须为 1 至 {CLASSHUB_MAX_OUTPUT_TOKENS} token。')
    # Enforce the limit in the field the actual upstream endpoint consumes.
    for name in ('max_tokens', 'max_completion_tokens', 'max_output_tokens'):
        payload.pop(name, None)
    payload[_completion_output_field(payload)] = requested
    if 'n' in payload and (isinstance(payload['n'], bool) or not isinstance(payload['n'], int) or payload['n'] != 1):
        raise HTTPException(400, '班级工作区每次请求只能生成一个回复。')
    try:
        body_size = len(json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
    except (TypeError, ValueError) as error:
        raise HTTPException(400, '模型请求包含无法核算的内容。') from error
    input_bound = 1024 + body_size + _media_reference_count(payload) * 16384
    amount = max(4096, input_bound + requested)
    if amount > 100000:
        raise HTTPException(413, '模型上下文超过班级工作区的单次额度上限。')
    allocation = await _quota_call('reserve', user.id, {'amount': amount})
    return ClassHubReservation(str(user.id), allocation['callId'], allocation['reservedTokens'])


async def reserve_classhub_embedding(user, payload):
    if os.getenv('CLASSHUB_MODE') != 'true':
        return None
    try:
        body_size = len(json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
    except (TypeError, ValueError) as error:
        raise HTTPException(400, '向量请求包含无法核算的内容。') from error
    amount = max(2048, body_size + 1024)
    if amount > 100000:
        raise HTTPException(413, '向量请求超过班级工作区的单次额度上限。')
    allocation = await _quota_call('reserve', user.id, {'amount': amount})
    return ClassHubReservation(str(user.id), allocation['callId'], allocation['reservedTokens'])


def classhub_response_usage(response):
    if not isinstance(response, dict) or not isinstance(response.get('usage'), dict):
        return None
    usage = response['usage']
    total = usage.get('total_tokens')
    input_tokens = usage.get('input_tokens', usage.get('prompt_tokens'))
    output_tokens = usage.get('output_tokens', usage.get('completion_tokens'))
    if all(isinstance(value, int) and not isinstance(value, bool) and value >= 0 for value in (input_tokens, output_tokens)):
        if input_tokens + output_tokens > 0 and total in (None, input_tokens + output_tokens):
            return {'usedTokens': input_tokens + output_tokens, 'promptTokens': input_tokens, 'completionTokens': output_tokens}
    if isinstance(total, int) and not isinstance(total, bool) and total > 0:
        return {'usedTokens': total}
    return None


async def reserve_classhub_image(user, prompt, n=1, size=None):
    if os.getenv('CLASSHUB_MODE') != 'true':
        return None
    if isinstance(n, bool) or not isinstance(n, int) or n != 1:
        raise HTTPException(400, '班级工作区每次请求只能生成一张图片。')
    if size not in (None, '512x512', '1024x1024'):
        raise HTTPException(400, '班级工作区图片尺寸仅支持 512x512 或 1024x1024。')
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode('utf-8')) > 16000:
        raise HTTPException(400, '图片描述不能为空且不能超过 16,000 字节。')
    await _check_generated_capacity(user, CLASSHUB_GENERATED_FILE_BYTE_LIMIT)
    allocation = await _quota_call('reserve', user.id, {'amount': CLASSHUB_IMAGE_RESERVATION_TOKENS})
    return ClassHubReservation(str(user.id), allocation['callId'], allocation['reservedTokens'])


def _generated_file(file):
    meta = file.meta if isinstance(file.meta, dict) else {}
    data = meta.get('data') if isinstance(meta.get('data'), dict) else {}
    return data.get('classhub_generated') is True or str(file.filename or '').startswith('generated-image')


async def _check_generated_capacity(user, incoming_bytes):
    from open_webui.models.files import Files

    files = [file for file in await Files.get_files_by_user_id(user.id) if _generated_file(file)]
    used_bytes = sum(
        meta.get('size', 0)
        for file in files
        for meta in [file.meta if isinstance(file.meta, dict) else {}]
        if isinstance(meta.get('size', 0), int) and meta.get('size', 0) >= 0
    )
    if len(files) >= CLASSHUB_GENERATED_FILE_LIMIT or used_bytes + incoming_bytes > CLASSHUB_GENERATED_BYTE_LIMIT:
        raise HTTPException(429, '生成文件空间已满，请先删除不需要的图片。')


async def classhub_generated_metadata(user, image_data, metadata):
    if os.getenv('CLASSHUB_MODE') != 'true':
        return metadata or {}
    if not isinstance(image_data, (bytes, bytearray)) or len(image_data) > CLASSHUB_GENERATED_FILE_BYTE_LIMIT:
        raise HTTPException(413, '生成图片超过班级工作区的单文件大小上限。')
    await _check_generated_capacity(user, len(image_data))
    return {**(metadata or {}), 'classhub_generated': True}


def classhub_model_name(model_id, name, base_url):
    if base_url.rstrip('/') == OPENAI_BASE_URL:
        return GPT_62_MODEL_NAMES.get(model_id, name)
    return name


def is_official_openai_responses(base_url, config):
    return (
        base_url.rstrip('/') == OPENAI_BASE_URL
        and config.get('enable', True)
        and config.get('provider') == 'openai'
        and config.get('api_type') == 'responses'
        and not config.get('azure')
    )


def check_gpt_62_route(selected, outgoing, base_url, config):
    if os.getenv('CLASSHUB_MODE') != 'true':
        return
    for model_id in GPT_62_MODEL_NAMES:
        if selected == model_id or selected.endswith(f'.{model_id}'):
            if outgoing != model_id or not is_official_openai_responses(base_url, config):
                from fastapi import HTTPException

                raise HTTPException(503, '该模型的 OpenAI 官方连接暂不可用。')
            return


async def upgrade_default_openai_models():
    """Upgrade the shipped model list once, leaving customized lists available for admin edits."""
    from open_webui.models.config import Config

    marker = 'classhub.migrations.openai_gpt_62'
    configs_key = 'openai.api_configs'
    urls_key = 'openai.api_base_urls'
    values = await Config.get_many(marker, configs_key, urls_key)
    if values.get(marker):
        return

    updates = {marker: True}
    configs = values.get(configs_key) or {}
    for index, url in enumerate(values.get(urls_key) or []):
        key = str(index) if str(index) in configs else url
        connection = configs.get(key, {})
        if (
            is_official_openai_responses(url, connection)
            and connection.get('model_ids') in (
                list(_LEGACY_OPENAI_MODELS),
                [SOL_MODEL_ID, *_LEGACY_OPENAI_MODELS],
            )
        ):
            updates[configs_key] = {**configs, key: {**connection, 'model_ids': list(OPENAI_MODEL_IDS)}}
            break
    await Config.upsert(updates)


def decode_identity(assertion, secret):
    if len(secret or '') < 32:
        raise ValueError('ClassHub gateway secret is not configured')
    data = jwt.decode(assertion, secret, algorithms=['HS256'], audience='classhub-llm', issuer='classhub', options={'require': ['sub', 'role', 'exp', 'iat']})
    if not re.fullmatch(r'[a-f0-9]{24}', data['sub']) or data['role'] not in {'user', 'admin'}:
        raise ValueError('Invalid ClassHub identity')
    return data


async def resolve_user(data):
    from open_webui.models.users import Users
    user_id = data['sub']
    # Concurrent first requests for one account must not create duplicate users.
    async with _locks.setdefault(user_id, asyncio.Lock()):
        user = await Users.get_user_by_id(user_id)
        values = {'name': str(data.get('name') or '班级成员')[:100], 'role': data['role']}
        if not user:
            user = await Users.insert_new_user(id=user_id, email=f'{user_id}@classhub.invalid', profile_image_url='/LLM/user.png', **values)
        elif user.role != values['role'] or user.name != values['name']:
            user = await Users.update_user_by_id(user_id, values)
        if not user:
            raise RuntimeError('ClassHub account sync failed')
        return user


def configuration_path(path, method):
    path = path.rstrip('/') or '/'
    if path == '/api/v1/configs/banners' and method == 'GET':
        return False
    if path.startswith(('/api/v1/configs', '/api/v1/functions', '/api/v1/tools', '/api/v1/skills', '/api/v1/pipelines', '/ollama', '/api/events/webhooks')):
        return True
    if '/config' in path and method not in {'GET', 'HEAD'}:
        return True
    if path.startswith('/openai/'):
        return not ((method == 'GET' and path == '/openai/models') or (method == 'POST' and path in {'/openai/chat/completions', '/openai/responses'}))
    if method == 'POST' and path in {'/api/embeddings', '/api/v1/embeddings', '/api/message', '/api/v1/messages', '/api/message/count_tokens', '/api/v1/messages/count_tokens', '/api/models/unload'}:
        return True
    if method not in {'GET', 'HEAD'} and path.startswith('/api/v1/audio'):
        return True
    if path.startswith('/api/v1/images/'):
        return not (method == 'POST' and path == '/api/v1/images/generations')
    return method not in {'GET', 'HEAD'} and path.startswith('/api/v1/models')


class ClassHubMiddleware:
    def __init__(self, app, secret=None, resolver=resolve_user):
        self.app, self.secret, self.resolver = app, secret or os.environ.get('LLM_GATEWAY_SECRET'), resolver

    async def __call__(self, scope, receive, send):
        if scope['type'] not in {'http', 'websocket'}:
            return await self.app(scope, receive, send)
        if scope['type'] == 'websocket':
            # Polling rechecks the live roster on every request, including revocation.
            return await send({'type': 'websocket.close', 'code': 1008})
        path, method = scope['path'], scope['method']
        if path in {'/health', '/ready'}:
            return await self.app(scope, receive, send)
        try:
            headers = dict(scope['headers'])
            data = decode_identity(headers.get(b'x-classhub-identity', b'').decode(), self.secret)
        except (jwt.PyJWTError, ValueError, TypeError, KeyError):
            return await JSONResponse({'detail': '请通过班级网站登录 AI 工作区。'}, 401)(scope, receive, send)
        if path.startswith(('/oauth', '/api/v1/auths')) and not (method == 'GET' and path == '/api/v1/auths/'):
            return await JSONResponse({'detail': '账号身份由班级网站管理。'}, 403)(scope, receive, send)
        if data['role'] != 'admin' and configuration_path(path, method):
            return await JSONResponse({'detail': '供应商、模型及全站配置仅管理员可修改。'}, 403)(scope, receive, send)
        # Disable alternate execution/providers and identity edits in this integration.
        if (path.startswith('/api/v1/users/') and method not in {'GET', 'HEAD'} and path not in {'/api/v1/users/user/settings/update', '/api/v1/users/user/status/update', '/api/v1/users/user/info/update'}) or path.startswith(('/api/v1/functions', '/api/v1/pipelines', '/api/v1/tools', '/api/v1/skills', '/ollama')):
            return await JSONResponse({'detail': '此功能未在班级工作区开放。'}, 403)(scope, receive, send)
        try:
            user = await self.resolver(data)
        except Exception:
            return await JSONResponse({'detail': 'AI 工作区身份验证暂时不可用。'}, 503)(scope, receive, send)
        scope.setdefault('state', {})['classhub_user'] = user
        # Keep request handling and the original streaming transport unchanged.
        return await self.app(scope, receive, send)


async def allowed_model_ids():
    from open_webui.models.config import Config
    configs = await Config.get('openai.api_configs') or {}
    if not isinstance(configs, dict):
        return set()
    result = set()
    for config in configs.values():
        if not isinstance(config, dict) or not config.get('enable', True):
            continue
        model_ids = config.get('model_ids')
        if not isinstance(model_ids, list):
            continue
        prefix = config.get('prefix_id') or ''
        if not isinstance(prefix, str):
            continue
        result.update(f'{prefix}.{model}' if prefix else model for model in model_ids if isinstance(model, str) and model)
    return result


async def check_model(model):
    if os.getenv('CLASSHUB_MODE') == 'true' and model not in await allowed_model_ids():
        from fastapi import HTTPException
        raise HTTPException(403, '该模型尚未在班级工作区开放。')


async def filter_models(models):
    allowed = await allowed_model_ids()
    return [model for model in models if model.get('id') in allowed]
