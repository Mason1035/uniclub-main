"""ClassHub boundary: live membership is checked by the private Node gateway.

No imported accounts, passwords, browser role claims or first-user promotion.
The short-lived signed assertion is overwritten by the gateway on every request.
"""
import asyncio
import os
import re

import jwt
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
_locks = {}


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
    if path == '/api/v1/configs/banners' and method == 'GET':
        return False
    if path.startswith(('/api/v1/configs', '/api/v1/functions', '/api/v1/tools', '/api/v1/skills', '/api/v1/pipelines', '/ollama', '/api/events/webhooks')):
        return True
    if '/config' in path and method not in {'GET', 'HEAD'}:
        return True
    if path.startswith('/openai/'):
        return not ((method == 'GET' and path == '/openai/models') or (method == 'POST' and path in {'/openai/chat/completions', '/openai/responses'}))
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
