"""Translate Venice image responses into the normal chat/file flow."""

import asyncio
import io
import json
import time
import uuid

import aiohttp
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from PIL import Image

from open_webui.utils.venice import build_image_payload, image_inputs, is_venice_url, safe_image_error
from open_webui.utils.venice_proxy import ProxyUnavailable, proxy_for_venice


async def _bounded_body(response, limit):
    body = bytearray()
    async for chunk in response.content.iter_chunked(64 * 1024):
        body.extend(chunk)
        if len(body) > limit:
            raise ValueError('Venice 返回的数据超过大小限制。')
    return bytes(body)


def _image_error_message(status, body, secrets):
    detail = safe_image_error(body, secrets)
    text = detail.lower()
    error = body.get('error') if isinstance(body, dict) else None
    code = error.get('code') if isinstance(error, dict) else None
    policy_rejection = (
        code in ('content_policy_violation', 'content_policy_error', 'moderation_blocked')
        or (
            'content policy' in text
            and any(word in text for word in ('violat', 'reject', 'block', 'not allowed'))
        )
        # Venice documents this boolean on content-policy rejections only.
        or (status == 422 and isinstance(body, dict) and type(body.get('retryable')) is bool)
    )
    if policy_rejection:
        return (
            f'图片请求被 Venice 或模型提供商的内容规则拒绝（HTTP {status}）。'
            '请使用符合服务规则的图片与描述；如认为误判，请联系 Venice 支持。'
        )
    if not detail and status == 422:
        detail = 'Venice 未提供具体原因，请检查图片尺寸、格式和所选模型的参数要求。'
    return f'Venice 图片请求失败（HTTP {status}）。' + detail


async def request_image(session, base_url, key, payload, edit=False, ssl=True, upscale=False):
    if not is_venice_url(base_url):
        raise HTTPException(status_code=400, detail='Venice 图片服务地址无效。')
    endpoint = '/image/upscale' if upscale else '/image/edit' if edit else '/image/generate'
    try:
        async with session.post(
            base_url.rstrip('/') + endpoint,
            json=payload,
            headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'},
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=180),
            ssl=ssl,
            proxy=await proxy_for_venice(base_url),
        ) as response:
            if response.status != 200:
                body = {}
                if response.status in (400, 403, 413, 415, 422):
                    try:
                        body = json.loads(await _bounded_body(response, 16384))
                    except (ValueError, TypeError):
                        body = {}
                raise HTTPException(
                    status_code=response.status if 400 <= response.status <= 599 else 502,
                    detail=_image_error_message(
                        response.status, body, [key, payload.get('prompt'), payload.get('image')],
                    ),
                )
            if response.headers.get('Content-Type', '').split(';')[0].lower() != 'image/png':
                raise ValueError('Venice 返回的图片格式无效。')
            image_bytes = await _bounded_body(response, 50_000_000)
            with Image.open(io.BytesIO(image_bytes)) as image:
                max_pixels = 16_777_216 if upscale else 33_177_600
                if image.format != 'PNG' or image.width * image.height > max_pixels:
                    raise ValueError('Venice 返回的图片格式或尺寸无效。')
                image.verify()
            return image_bytes
    except asyncio.TimeoutError as error:
        raise HTTPException(status_code=504, detail='Venice 图片响应超时，未自动重试。') from error
    except aiohttp.ClientError as error:
        raise HTTPException(status_code=502, detail='无法连接 Venice 图片服务。') from error
    except ProxyUnavailable as error:
        raise HTTPException(status_code=503, detail='网站代理不可用，请检查节点。') from error
    except (ValueError, OSError, Image.DecompressionBombError) as error:
        raise HTTPException(status_code=502, detail='Venice 返回了无效的图片数据。') from error


def image_completion_response(image_url, model_id, stream):
    content = f'![生成的图片]({image_url})\n\n[下载图片]({image_url}?attachment=true)'
    return content_completion_response(content, model_id, stream)


def content_completion_response(content, model_id, stream):
    envelope = {
        'id': 'chatcmpl-' + uuid.uuid4().hex,
        'object': 'chat.completion',
        'created': int(time.time()),
        'model': model_id,
    }
    if not stream:
        return {
            **envelope,
            'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': content},
                         'finish_reason': 'stop'}],
        }

    async def chunks():
        for delta, finish in (({'role': 'assistant', 'content': content}, None), ({}, 'stop')):
            body = {
                **envelope, 'object': 'chat.completion.chunk',
                'choices': [{'index': 0, 'delta': delta, 'finish_reason': finish}],
            }
            yield 'data: ' + json.dumps(body, ensure_ascii=False) + '\n\n'
        yield 'data: [DONE]\n\n'

    return StreamingResponse(chunks(), media_type='text/event-stream')


async def generate_image_completion(request, form_data, model, base_url, key, user, metadata):
    # Import the existing owner-checked file and storage services only at runtime,
    # avoiding the images/files/openai module dependency cycle.
    from open_webui.env import AIOHTTP_CLIENT_SESSION_SSL
    from open_webui.routers.images import upload_image
    from open_webui.utils.files import get_image_base64_from_url
    from open_webui.utils.session_pool import get_session

    try:
        edit = model['type'] == 'inpaint'
        upscale = model['type'] == 'upscale'
        prompt, refs = image_inputs(form_data.get('messages'), use_context=edit or upscale)
        images = []
        if len(refs) > 1:
            raise ValueError('图片处理一次请只上传一张图片。')
        for ref in refs:
            if ref.startswith('data:image/'):
                images.append(ref)
            elif ref.startswith('/api/v1/files/'):
                # This resolver verifies that the current user can read the file.
                data = await get_image_base64_from_url(ref, user=user)
                if not data:
                    raise ValueError('无法读取输入图片，请重新上传。')
                images.append(data)
            else:
                raise ValueError('请通过上传按钮添加输入图片。')
        payload = build_image_payload(
            {**model, 'id': form_data['model']}, prompt, images,
            scale=form_data.get('venice_upscale_scale', 2),
        )
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    image_bytes = await request_image(
        await get_session(), base_url, key, payload, edit=edit, upscale=upscale,
        ssl=AIOHTTP_CLIENT_SESSION_SSL,
    )
    _, file = await upload_image(request, image_bytes, 'image/png', metadata or {}, user)
    return image_completion_response(str(file['url']), form_data['model'], form_data.get('stream', False))
