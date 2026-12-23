"""Venice catalog metadata and non-OpenAI image request validation."""

import base64
import copy
import io
import re
from urllib.parse import urlparse

from PIL import Image

MODEL_TYPES = {
    'text': '文本', 'image': '文生图', 'inpaint': '图生图', 'upscale': '图片放大',
    'video': '视频', 'music': '音乐与音效', 'tts': '语音合成', 'asr': '语音识别',
    'embedding': '向量', 'decision': '决策',
}
MAX_IMAGE_BYTES = 25_000_000


def model_tags(kind, spec):
    tags = [MODEL_TYPES.get(kind, kind)]
    if spec.get('uncensored') is True:
        tags.append('无审查')
    privacy = {'private': '私密', 'anonymized': '匿名化', 'tee': 'TEE', 'e2ee': 'E2EE可用'}
    if spec.get('privacy') in privacy:
        tags.append(privacy[spec['privacy']])
    for key, label in {
        'supportsReasoning': '推理', 'supportsVision': '视觉', 'supportsFunctionCalling': '工具调用',
        'optimizedForCode': '编程', 'supportsAudioInput': '音频输入', 'supportsVideoInput': '视频输入',
        'supportsWebSearch': '联网搜索', 'supportsTeeAttestation': 'TEE鉴证', 'supportsE2EE': 'E2EE可用',
    }.items():
        if (spec.get('capabilities') or {}).get(key) is True:
            tags.append(label)
    labels = {
        'default': '默认推荐', 'fastest': '快速', 'highest_quality': '高质量',
        'most_intelligent': '高智能', 'most_uncensored': '最高无审查',
        'function_calling_default': '工具推荐', 'default_vision': '视觉推荐',
        'default_reasoning': '推理推荐', 'default_code': '编程推荐',
        'text-to-video': '文生视频', 'image-to-video': '图生视频', 'video': '视频编辑',
        'high_resolution': '高分辨率', 'ultra_high_resolution': '超高分辨率',
        'long_duration': '长时长', 'cinematic': '电影感', 'photorealistic': '写实',
        'open_source': '开源', 'audio': '含音频', 'venice_recommendations': 'Venice推荐',
    }
    mode = (spec.get('constraints') or {}).get('model_type')
    if mode in labels:
        tags.append(labels[mode])
    for name in [*(spec.get('traits') or []), *(spec.get('model_sets') or [])]:
        if isinstance(name, str) and name != 'uncensored':
            tags.append(labels.get(name, name)[:80])
    if spec.get('voice_changer') is True:
        tags.append('变声')
    for key, label in (('supports_lyrics', '支持歌词'), ('supports_loop', '循环音效'),
                       ('supports_speed', '可调语速')):
        if spec.get(key) is True:
            tags.append(label)
    if spec.get('voices'):
        tags.append('多音色')
    if spec.get('voice_cloning'):
        tags.append('声音克隆')
    if spec.get('betaModel') is True:
        tags.append('Beta')
    if spec.get('deprecation'):
        tags.append('下线公告')
    if spec.get('offline') is True:
        tags.append('离线')
    return [{'name': name} for name in dict.fromkeys(tags)]


def is_venice_url(url):
    try:
        parsed = urlparse(url)
        return (
            parsed.scheme == 'https' and parsed.hostname == 'api.venice.ai'
            and parsed.port in (None, 443) and not parsed.username and not parsed.password
            and parsed.path.rstrip('/') == '/api/v1' and not parsed.query and not parsed.fragment
        )
    except (ValueError, TypeError):
        return False


def normalize_venice_models(catalog):
    if not isinstance(catalog, dict) or not isinstance(catalog.get('data'), list):
        raise ValueError('Venice 模型目录格式无效。')
    models = []
    for item in catalog['data']:
        if not isinstance(item, dict):
            raise ValueError('Venice 模型条目格式无效。')
        spec = item.get('model_spec')
        kind = item.get('type')
        if not isinstance(spec, dict) or not isinstance(kind, str) or not re.fullmatch(r'[a-z_]{1,40}', kind):
            raise ValueError('Venice 模型类型或规格无效。')
        model_id = item.get('id')
        if not isinstance(model_id, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}', model_id):
            raise ValueError('Venice 模型 ID 无效。')
        name = spec.get('name', model_id)
        if not isinstance(name, str) or not name or len(name) > 512:
            raise ValueError('Venice 模型名称无效。')
        for field in ('capabilities', 'constraints', 'pricing'):
            if field in spec and not isinstance(spec[field], dict):
                raise ValueError('Venice 模型规格格式无效。')
        selected_spec = copy.deepcopy(spec)
        capabilities = spec.get('capabilities') or {}
        vision = kind in ('inpaint', 'upscale', 'video', 'decision') or (
            kind == 'text' and capabilities.get('supportsVision') is True
        )
        meta = {
            'description': str(spec.get('description') or '')[:10000],
            'tags': model_tags(kind, spec),
            'capabilities': {
                'vision': vision, 'file_upload': kind in ('text', 'asr', 'music', 'embedding') or vision,
                'function_calling': kind == 'text' and capabilities.get('supportsFunctionCalling') is True,
            },
        }
        if kind != 'text':
            meta['capabilities'].update({
                key: False for key in ('builtin_tools', 'file_context', 'web_search',
                                      'image_generation', 'code_interpreter', 'terminal', 'memory', 'usage')
            })
        models.append({
            'id': model_id, 'name': name, 'type': kind, 'object': 'model',
            'created': item.get('created', 0), 'owned_by': 'venice.ai', 'provider': 'venice',
            'context_length': item.get('context_length', spec.get('availableContextTokens')),
            'model_spec': selected_spec, 'info': {'meta': meta},
        })
    return models


def _message_images(message):
    content = message.get('content')
    refs = []
    if isinstance(content, list):
        for part in content:
            if isinstance(part, dict) and part.get('type') in ('image_url', 'input_image'):
                image = part.get('image_url')
                url = image.get('url') if isinstance(image, dict) else image
                if isinstance(url, str) and url:
                    refs.append(url)
    elif isinstance(content, str):
        # Only generated, owner-checked local file links are reused from assistant text.
        refs = re.findall(r'!\[[^\]]*\]\((/api/v1/files/[^)\s]+/content(?:\?[^)\s]*)?)\)', content)
    return list(dict.fromkeys(refs))


def image_inputs(messages, use_context=False):
    if not isinstance(messages, list):
        raise ValueError('缺少图片描述。')
    last_user = next((i for i in range(len(messages) - 1, -1, -1)
                      if messages[i].get('role') == 'user'), None)
    if last_user is None:
        raise ValueError('缺少图片描述。')
    message = messages[last_user]
    content = message.get('content')
    prompt = content if isinstance(content, str) else '\n'.join(
        part.get('text', '') for part in (content or [])
        if isinstance(part, dict) and part.get('type') in ('text', 'input_text')
        and isinstance(part.get('text'), str)
    )
    refs = _message_images(message)
    if not refs and use_context:
        for previous in reversed(messages[:last_user]):
            refs = _message_images(previous)
            if refs:
                break
    return prompt, refs


def _input_base64(data_url, *, max_pixels=33_177_600, output_scale=1):
    if not isinstance(data_url, str) or len(data_url) > (MAX_IMAGE_BYTES * 4 // 3 + 128):
        raise ValueError('请选择小于 25 MB 的 PNG、JPEG 或 WebP 图片。')
    match = re.fullmatch(r'data:(image/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})', data_url)
    if not match:
        raise ValueError('请选择 PNG、JPEG 或 WebP 图片。')
    try:
        image_bytes = base64.b64decode(match[2], validate=True)
        if len(image_bytes) >= MAX_IMAGE_BYTES:
            raise ValueError('图片必须小于 25 MB。')
        with Image.open(io.BytesIO(image_bytes)) as image:
            mime = Image.MIME.get(image.format)
            if mime != match[1]:
                raise ValueError('图片格式与内容不一致。')
            pixels = image.width * image.height
            if not 65_536 <= pixels <= max_pixels:
                raise ValueError(f'输入图片总像素需在 65,536 至 {max_pixels:,} 之间。')
            if pixels * output_scale ** 2 > max_pixels:
                raise ValueError(f'{output_scale} 倍放大后的总像素超过 {max_pixels:,}，请上传较小的图片。')
            image.verify()
    except (OSError, Image.DecompressionBombError) as error:
        raise ValueError('图片内容无效，请重新上传。') from error
    return match[2]


def build_image_payload(model, prompt, images=None, *, scale=2):
    kind = model.get('type')
    if kind == 'upscale':
        if type(scale) is not int or scale not in (2, 4):
            raise ValueError('图片放大倍数只能选择 2 倍或 4 倍。')
        if not images or len(images) != 1:
            raise ValueError('图片放大请上传一张图片，或使用上一张生成结果。')
        # Venice can reduce 4x automatically to fit its final-pixel limit.
        image = _input_base64(images[0], max_pixels=16_777_216, output_scale=2 if scale == 2 else 1)
        return {'image': image, 'scale': scale}
    if kind not in ('image', 'inpaint'):
        raise ValueError('请选择文生图或图生图模型。')
    constraints = model.get('model_spec', {}).get('constraints') or {}
    limit = constraints.get('promptCharacterLimit', 10000 if kind == 'image' else 32768)
    if not isinstance(limit, int) or limit <= 0:
        raise ValueError('模型提示词限制无效。')
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > limit:
        raise ValueError(f'请填写图片描述，长度不超过 {limit:,} 个字符。')
    images = images or []
    payload = {'model': model['id'], 'prompt': prompt.strip(), 'safe_mode': False}
    if kind == 'inpaint':
        if len(images) != 1:
            raise ValueError('图生图请上传一张图片，或在上一张生成结果后继续描述修改要求。')
        payload.update(image=_input_base64(images[0]), output_format='png')
    else:
        if images:
            raise ValueError('这个模型用于文生图。修改图片请选择“图生图”模型。')
        payload.update(format='png', return_binary=True)
        if isinstance(constraints.get('steps'), dict) and constraints['steps'].get('default'):
            payload['steps'] = constraints['steps']['default']
        if constraints.get('defaultAspectRatio'):
            payload['aspect_ratio'] = constraints['defaultAspectRatio']
    if constraints.get('defaultResolution'):
        payload['resolution'] = constraints['defaultResolution']
    return payload


def safe_image_error(body, secrets=()):
    messages = []
    if isinstance(body, dict):
        error = body.get('error')
        if isinstance(error, dict):
            error = error.get('message')
        for value in (error, body.get('message'), body.get('detail')):
            if isinstance(value, str):
                messages.append(value)
            elif isinstance(value, list):
                messages.extend(item['msg'] for item in value[:3]
                                if isinstance(item, dict) and isinstance(item.get('msg'), str))
        def collect_errors(value, depth=0):
            if not isinstance(value, dict) or depth > 3 or len(messages) >= 5:
                return
            errors = value.get('_errors')
            if isinstance(errors, list):
                messages.extend(item for item in errors[:3] if isinstance(item, str))
            for key, child in value.items():
                if key not in ('input', 'body', '_errors'):
                    collect_errors(child, depth + 1)
        collect_errors(body.get('details'))
    message = '；'.join(messages[:3])
    for secret in secrets:
        if isinstance(secret, str) and len(secret) >= 3:
            message = message.replace(secret, '[已隐藏]')
    message = re.sub(r'https?://\S+|[A-Za-z0-9+/_=-]{80,}', '[数据已省略]', message)
    return re.sub(r'[\x00-\x1f\x7f]+', ' ', message).strip()[:500]
