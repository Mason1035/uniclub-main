"""Owner-scoped Venice audio/video jobs and non-chat model completions."""

import asyncio
import base64
import io
import ipaddress
import json
import mimetypes
import os
from pathlib import Path
import re
import socket
import time
from urllib.parse import urljoin, urlparse, urlsplit, urlunsplit
import uuid

import aiohttp
from fastapi import HTTPException, UploadFile
from fastapi.responses import FileResponse, StreamingResponse

from open_webui.utils.venice import image_inputs, is_venice_url, safe_image_error
from open_webui.utils.venice_images import _bounded_body, content_completion_response
from open_webui.utils.venice_media_payload import SCHEMAS, build_media_payload
from open_webui.utils.venice_proxy import ProxyUnavailable, get_proxy_manager, proxy_for_venice

MAX_MEDIA_BYTES = 256_000_000
JOB_ENDPOINTS = {'/audio', '/video', '/audio/voice-changer'}


def public_download_url(value):
    try:
        parsed = urlparse(value)
        if (parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password
                or parsed.port not in (None, 443)):
            return False
        try:
            return ipaddress.ip_address(parsed.hostname).is_global
        except ValueError:
            return parsed.hostname.lower() not in ('localhost', 'localhost.localdomain')
    except (ValueError, TypeError):
        return False


class PublicResolver(aiohttp.abc.AbstractResolver):
    async def resolve(self, host, port=0, family=socket.AF_INET):
        addresses = await asyncio.get_running_loop().getaddrinfo(
            host, port, family=family, type=socket.SOCK_STREAM,
        )
        if not addresses or any(not ipaddress.ip_address(item[4][0]).is_global for item in addresses):
            raise OSError('下载地址不是公共网络地址。')
        return [{'hostname': host, 'host': item[4][0], 'port': port, 'family': item[0],
                 'proto': item[2], 'flags': 0} for item in addresses]

    async def close(self):
        pass


async def download_media(url):
    # Resolve public addresses locally and pin them even when the proxy performs CONNECT.
    try:
        proxy = await get_proxy_manager().get_proxy()
    except ProxyUnavailable as error:
        raise HTTPException(503, '网站代理不可用，请检查节点。') from error
    connector = aiohttp.TCPConnector() if proxy else aiohttp.TCPConnector(resolver=PublicResolver())
    async with aiohttp.ClientSession(connector=connector, trust_env=False) as session:
        for _ in range(4):
            if not public_download_url(url):
                raise HTTPException(502, 'Venice 返回的下载地址无效。')
            request_url = url
            options = {}
            if proxy:
                parsed = urlsplit(url)
                try:
                    addresses = await PublicResolver().resolve(parsed.hostname, 443, family=socket.AF_UNSPEC)
                except OSError as error:
                    raise HTTPException(502, 'Venice 返回的下载地址无效。') from error
                address = addresses[0]['host']
                authority = f'[{address}]' if ':' in address else address
                request_url = urlunsplit(parsed._replace(netloc=authority))
                options = {'proxy': proxy, 'headers': {'Host': parsed.netloc}, 'server_hostname': parsed.hostname}
            async with session.get(request_url, allow_redirects=False, timeout=aiohttp.ClientTimeout(total=180),
                                   **options) as response:
                if response.status in (301, 302, 303, 307, 308):
                    url = urljoin(url, response.headers.get('Location', ''))
                    continue
                if response.status != 200:
                    raise HTTPException(502, '无法下载已完成的媒体，请取回上次任务重试下载。')
                return response.headers.get('Content-Type', '').split(';')[0].lower(), await _bounded_body(response, MAX_MEDIA_BYTES)
        raise HTTPException(502, '媒体下载重定向次数过多。')


async def request_media(session, base_url, key, endpoint, payload, file_asset=None):
    allowed = endpoint in SCHEMAS or any(endpoint == prefix + suffix for prefix in JOB_ENDPOINTS
                                         for suffix in ('/retrieve', '/complete'))
    if not is_venice_url(base_url) or not allowed:
        raise HTTPException(400, 'Venice 服务地址或接口无效。')
    headers = {'Authorization': 'Bearer ' + key}
    kwargs = {'json': payload}
    if file_asset is not None:
        form = aiohttp.FormData()
        for name, value in payload.items():
            if name != 'file':
                form.add_field(name, json.dumps(value) if not isinstance(value, str) else value)
        form.add_field('file', file_asset['data'], filename=file_asset.get('name', 'source.wav'),
                       content_type=file_asset['mime'])
        kwargs = {'data': form}
    try:
        async with session.post(base_url.rstrip('/') + endpoint, headers=headers, allow_redirects=False,
                                timeout=aiohttp.ClientTimeout(total=180),
                                proxy=await proxy_for_venice(base_url), **kwargs) as response:
            mime = response.headers.get('Content-Type', '').split(';')[0].lower()
            if response.status not in (200, 201, 202):
                try:
                    body = json.loads(await _bounded_body(response, 16384))
                except (ValueError, TypeError):
                    body = {}
                detail = safe_image_error(body, [key, payload.get('prompt'), payload.get('input'),
                                                payload.get('state'), payload.get('image')])
                if response.status == 409 and isinstance(body, dict) and body.get('consent_flow'):
                    policy = (body.get('consent') or {}).get('policy_text', '')
                    detail = ('上游要求先确认素材授权，尚未提交生成。请阅读授权文本：' + str(policy)
                              + '。确认后可在高级参数填写 consents.seedance 的三项确认；详见 '
                              'https://docs.venice.ai/guides/media/seedance-face-consent')
                raise HTTPException(response.status if 400 <= response.status <= 599 else 502,
                                    f'Venice 请求失败（HTTP {response.status}）。{detail}')
            if mime == 'application/json' or mime.endswith('+json'):
                return mime, json.loads(await _bounded_body(response, 32_000_000))
            if mime.startswith('text/plain'):
                return mime, (await _bounded_body(response, 2_000_000)).decode('utf-8')
            if not (mime.startswith(('audio/', 'video/')) or mime == 'application/octet-stream'):
                raise HTTPException(502, 'Venice 返回了不支持的媒体格式。')
            return mime, await _bounded_body(response, MAX_MEDIA_BYTES)
    except asyncio.TimeoutError as error:
        raise HTTPException(504, 'Venice 响应超时，未重新提交生成；已排队的任务可稍后取回。') from error
    except aiohttp.ClientError as error:
        raise HTTPException(502, '无法连接 Venice，未重新提交生成；已排队的任务可稍后取回。') from error
    except ProxyUnavailable as error:
        raise HTTPException(503, '网站代理不可用，请检查节点。') from error
    except (ValueError, UnicodeError) as error:
        raise HTTPException(502, 'Venice 返回的数据格式或大小无效。') from error


class JobStore:
    def __init__(self, root, owner):
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', owner):
            raise ValueError('任务所属账户无效。')
        self.root = Path(root)
        self.owner = owner
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)

    def save(self, job):
        identifier = str(uuid.UUID(job['id']))
        path = self.root / f'{self.owner}-{identifier}.json'
        temporary = path.with_suffix('.' + uuid.uuid4().hex + '.tmp')
        with open(temporary, 'w', opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
            json.dump(job, stream, ensure_ascii=False)
        temporary.replace(path)

    def create(self, model, chat_id, endpoint, response):
        queue_id = response.get('queue_id')
        if not isinstance(queue_id, str) or not queue_id or len(queue_id) > 512:
            raise HTTPException(502, 'Venice 没有返回有效任务编号；请勿反复提交。')
        job = {'id': str(uuid.uuid4()), 'owner': self.owner, 'model': model,
               'chat_id': chat_id or '', 'endpoint': endpoint, 'queue_id': queue_id,
               'created': time.time(), 'download_url': response.get('download_url')}
        self.save(job)
        return job

    def latest(self, model, chat_id):
        jobs = []
        for path in self.root.glob(self.owner + '-*.json'):
            try:
                job = json.loads(path.read_text())
                if (job.get('owner') == self.owner and job.get('model') == model
                        and job.get('chat_id') == (chat_id or '')):
                    jobs.append(job)
            except (ValueError, OSError):
                continue
        return max(jobs, key=lambda item: item['created']) if jobs else None


async def run_queued_media(session, base_url, key, endpoint, payload, file_asset, store,
                           model_id, chat_id, *, resume=False):
    if resume:
        job = store.latest(model_id, chat_id)
        if not job:
            raise HTTPException(404, '当前聊天与模型没有可以取回的任务。')
        if job.get('result_url'):
            return job, None, None
    else:
        _, queued = await request_media(session, base_url, key, endpoint, payload, file_asset)
        if not isinstance(queued, dict):
            raise HTTPException(502, 'Venice 返回的任务格式无效。')
        job = store.create(model_id, chat_id, endpoint, queued)
    retrieve = job['endpoint'].removesuffix('/queue') + '/retrieve'
    for _ in range(180):
        mime, result = await request_media(session, base_url, key, retrieve,
                                          {'model': model_id, 'queue_id': job['queue_id']})
        if isinstance(result, bytes):
            return job, mime, result
        status = result.get('status') if isinstance(result, dict) else None
        if status == 'COMPLETED' and job.get('download_url'):
            mime, result = await download_media(job['download_url'])
            return job, mime, result
        if status not in ('PROCESSING', 'QUEUED', 'IN_PROGRESS', 'COMPLETED'):
            raise HTTPException(502, 'Venice 任务失败或返回了未知状态；没有重新提交生成。')
        await asyncio.sleep(5)
    raise HTTPException(504, '任务仍在处理中。点击“取回上次任务”继续查看，不会重新生成。')


async def load_assets(form_data, metadata, user, *, use_context=False):
    from open_webui.routers.files import get_file_by_id, get_file_content_by_id
    from open_webui.utils.files import get_image_base64_from_url

    _, refs = image_inputs(form_data.get('messages'), use_context=False)
    entries = ((metadata or {}).get('user_message') or {}).get('files')
    if entries is None:
        entries = (metadata or {}).get('files') or form_data.get('files') or []
    if not isinstance(entries, list) or len(entries) > 30:
        raise HTTPException(413, '单次最多上传 30 个素材。')
    assets = []
    seen = set()
    for entry in entries:
        identifier = entry.get('id') if isinstance(entry, dict) else None
        if isinstance(entry, dict) and not identifier and isinstance(entry.get('url'), str) and entry['url'].startswith('data:'):
            ref = entry['url']
            match = re.fullmatch(r'data:((?:image|audio|video)/[A-Za-z0-9.+-]+|text/plain|application/json);base64,([A-Za-z0-9+/]+=*)', ref)
            total = sum(len(asset['data']) for asset in assets)
            if not match or len(ref) > (100_000_000 - total) * 4 // 3 + 128 or match[1] == 'image/svg+xml':
                raise HTTPException(400, '临时素材格式或大小无效。')
            try:
                data = base64.b64decode(match[2], validate=True)
            except ValueError as error:
                raise HTTPException(400, '临时素材编码无效。') from error
            assets.append({'mime': match[1], 'data': data, 'url': ref, 'name': entry.get('name', 'source')})
            seen.add(ref)
            continue
        if not identifier or entry.get('type') not in ('file', 'image'):
            continue
        if not isinstance(identifier, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', identifier):
            raise HTTPException(400, '上传素材编号无效。')
        file = await get_file_by_id(identifier, user=user, db=None)
        response = await get_file_content_by_id(identifier, user=user, db=None)
        if not isinstance(response, FileResponse):
            raise HTTPException(400, '上传素材已不存在，请重新上传。')
        path = Path(response.path)
        if path.stat().st_size + sum(len(asset['data']) for asset in assets) > 100_000_000:
            raise HTTPException(413, '本次输入素材总量不能超过 100 MB。')
        mime = (file.meta or {}).get('content_type') or ''
        if mime in ('', 'application/octet-stream'):
            mime = mimetypes.guess_type(file.filename)[0] or mime
        if mime.startswith('image/') and mime not in ('image/png', 'image/jpeg', 'image/webp'):
            raise HTTPException(400, '图片素材请选择 PNG、JPEG 或 WebP。')
        if not mime.startswith(('image/', 'audio/', 'video/')) and mime not in ('text/plain', 'application/json'):
            raise HTTPException(400, '请选择图片、音频、视频或文本素材。')
        data = await asyncio.to_thread(path.read_bytes)
        url = f'data:{mime};base64,' + base64.b64encode(data).decode()
        assets.append({'mime': mime, 'data': data, 'url': url, 'name': file.filename})
        seen.add('/api/v1/files/' + identifier + '/content')
        seen.add(url)
    if not assets and not refs and use_context:
        messages = form_data.get('messages') or []
        last_user = next((index for index in range(len(messages) - 1, -1, -1)
                          if messages[index].get('role') == 'user'), 0)
        for previous in reversed(messages[:last_user]):
            text = previous.get('content')
            if not isinstance(text, str):
                continue
            media = re.search(r'<(?:audio|video)>(/api/v1/files/([A-Za-z0-9_-]+)/content)</(?:audio|video)>', text)
            if media:
                return await load_assets(form_data, {'user_message': {'files': [{'id': media[2], 'type': 'file'}]}}, user)
            if '![' in text and '/api/v1/files/' in text:
                break
        _, refs = image_inputs(form_data.get('messages'), use_context=True)
    for ref in refs:
        if ref.split('?')[0] in seen:
            continue
        if ref.startswith('/api/v1/files/'):
            ref = await get_image_base64_from_url(ref, user=user)
        if not isinstance(ref, str) or not re.fullmatch(r'data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*', ref):
            raise HTTPException(400, '请通过上传按钮添加图片。')
        if len(ref) > min(34_000_000, (100_000_000 - sum(len(asset['data']) for asset in assets)) * 4 // 3 + 128):
            raise HTTPException(413, '图片必须小于 25 MB。')
        mime, encoded = ref.removeprefix('data:').split(';base64,', 1)
        try:
            data = base64.b64decode(encoded, validate=True)
        except ValueError as error:
            raise HTTPException(400, '图片编码无效。') from error
        assets.append({'mime': mime, 'data': data, 'url': ref, 'name': 'image'})
    if len(assets) > 30 or sum(len(asset['data']) for asset in assets) > 100_000_000:
        raise HTTPException(413, '本次素材总量不能超过 30 个或 100 MB。')
    return assets


async def save_media(request, data, mime, metadata, user):
    from open_webui.routers.files import upload_file_handler
    from open_webui.models.chats import Chats

    extension = mimetypes.guess_extension(mime) or '.bin'
    file = await upload_file_handler(request, file=UploadFile(
        file=io.BytesIO(data), filename='venice-result' + extension,
        headers={'content-type': mime},
    ), metadata=metadata or {}, process=False, user=user)
    if (metadata or {}).get('chat_id') and (metadata or {}).get('message_id'):
        await Chats.insert_chat_files(metadata['chat_id'], metadata['message_id'], [file.id], user.id)
    return f'/api/v1/files/{file.id}/content'


def media_markup(url, kind):
    if kind in ('video', 'audio'):
        label = '视频' if kind == 'video' else '音频'
        return f'<{kind}>{url}</{kind}>\n\n[下载{label}]({url}?attachment=true)'
    return f'[下载 JSON 结果]({url}?attachment=true)'


async def generate_media_completion(request, form_data, model, base_url, key, user, metadata):
    from open_webui.env import DATA_DIR
    from open_webui.utils.session_pool import get_session

    metadata = metadata or {}
    prompt, _ = image_inputs(form_data.get('messages'))
    options = form_data.get('venice_options') or {}
    if not isinstance(options, dict):
        raise HTTPException(400, 'Venice 模型参数必须是 JSON 对象。')
    resume = prompt.strip() == '取回上次任务' or options.get('resume_latest') is True
    kind = model['type']
    assets = [] if resume else await load_assets(form_data, metadata, user,
        use_context=kind == 'video' or model['model_spec'].get('voice_changer') is True)
    if kind == 'embedding' and not prompt.strip():
        text = next((asset for asset in assets if asset['mime'] in ('text/plain', 'application/json')), None)
        if text:
            try:
                prompt = text['data'].decode('utf-8-sig')
            except UnicodeDecodeError as error:
                raise HTTPException(400, '文本素材请使用 UTF-8 编码。') from error
    try:
        if resume:
            if kind not in ('video', 'music'):
                raise ValueError('这个模型没有异步任务可取回。')
            endpoint = '/video/queue' if kind == 'video' else '/audio/voice-changer/queue' if model['model_spec'].get('voice_changer') else '/audio/queue'
            payload = {}
        else:
            endpoint, payload = build_media_payload({**model, 'id': form_data['model']}, prompt, options, assets)
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    file_asset = next((asset for asset in assets if asset['mime'].startswith(('audio/', 'video/'))), None) if 'file' in payload else None

    async def run():
        session = await get_session()
        job = None
        store = None
        if endpoint.endswith('/queue'):
            store = JobStore(Path(DATA_DIR) / 'venice-jobs', user.id)
            job, mime, result = await run_queued_media(session, base_url, key, endpoint, payload,
                file_asset, store, form_data['model'], metadata.get('chat_id'), resume=resume)
            if job.get('result_url'):
                return media_markup(job['result_url'], 'video' if kind == 'video' else 'audio')
        else:
            mime, result = await request_media(session, base_url, key, endpoint, payload, file_asset)
        if kind == 'asr':
            return result if isinstance(result, str) else str(result.get('text', ''))
        if isinstance(result, dict):
            data = json.dumps(result, ensure_ascii=False, indent=2).encode()
            url = await save_media(request, data, 'application/json', metadata, user)
            if kind == 'embedding':
                vectors = result.get('data') or []
                dimensions = len(vectors[0].get('embedding', [])) if vectors else 0
                return f'已生成 {len(vectors)} 组向量，每组 {dimensions} 维。\n\n' + media_markup(url, 'json')
            return '```json\n' + data.decode() + '\n```\n\n' + media_markup(url, 'json')
        if not isinstance(result, bytes) or not result:
            raise HTTPException(502, 'Venice 没有返回可用结果。')
        if mime == 'application/octet-stream':
            formats = {'mp3': 'audio/mpeg', 'wav': 'audio/wav', 'flac': 'audio/flac',
                       'opus': 'audio/ogg', 'aac': 'audio/aac', 'pcm': 'audio/L16'}
            mime = 'video/mp4' if kind == 'video' else formats.get(payload.get('response_format') or model['model_spec'].get('default_format'), 'audio/mpeg')
        url = await save_media(request, result, mime, metadata, user)
        if job:
            job['result_url'] = url
            store.save(job)
            try:
                await request_media(session, base_url, key, job['endpoint'].removesuffix('/queue') + '/complete',
                                    {'model': job['model'], 'queue_id': job['queue_id']})
            except HTTPException:
                pass  # The local copy is safe; cleanup failures must not trigger another generation.
        return media_markup(url, 'video' if kind == 'video' else 'audio')

    if not form_data.get('stream'):
        return content_completion_response(await run(), form_data['model'], False)

    async def chunks():
        task = asyncio.create_task(run())
        try:
            yield ':connected\n\n'
            while not task.done():
                await asyncio.wait([task], timeout=10)
                if not task.done():
                    yield ':waiting\n\n'
            content = await task
            response = content_completion_response(content, form_data['model'], True)
            async for chunk in response.body_iterator:
                yield chunk
        except HTTPException as error:
            yield 'data: ' + json.dumps({'error': {'message': error.detail}}, ensure_ascii=False) + '\n\n'
            yield 'data: [DONE]\n\n'
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    return StreamingResponse(chunks(), media_type='text/event-stream')
