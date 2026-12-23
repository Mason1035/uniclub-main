"""Build non-chat requests from the official Venice OpenAPI schemas and catalog."""

import copy
import json
from pathlib import Path

from jsonschema import Draft4Validator

SCHEMAS = json.loads(Path(__file__).with_name('venice_schemas.json').read_text())


def _options(value):
    if value is None:
        return {}
    if not isinstance(value, dict) or len(json.dumps(value)) > 32768:
        raise ValueError('模型参数必须是小于 32 KB 的 JSON 对象。')
    return copy.deepcopy(value)


def _allowed_fields(schema):
    fields = set(schema.get('properties', {}))
    for branch in schema.get('anyOf', []) + schema.get('oneOf', []):
        fields.update(_allowed_fields(branch))
    return fields


def validate_payload(endpoint, payload):
    schema = copy.deepcopy(SCHEMAS[endpoint])
    # The live catalog is authoritative; the documentation's model enum can lag it.
    if 'model' in schema.get('properties', {}):
        schema['properties']['model'] = {'type': 'string', 'minLength': 1}
    error = next(Draft4Validator(schema).iter_errors(payload), None)
    if error:
        field = '.'.join(str(part) for part in error.absolute_path) or '请求'
        # Validation messages can contain user text or image data; show only the field.
        raise ValueError(f'{field} 参数无效，请检查选项、格式及模型限制。')


def _resolve_assets(value, assets):
    if isinstance(value, dict):
        return {key: _resolve_assets(item, assets) for key, item in value.items()}
    if isinstance(value, list):
        return [_resolve_assets(item, assets) for item in value]
    if isinstance(value, str) and value.startswith(('@image', '@audio', '@video')):
        for kind in ('image', 'audio', 'video'):
            prefix = '@' + kind
            if value.startswith(prefix) and value[len(prefix):].isdigit():
                matches = [asset for asset in assets if asset['mime'].startswith(kind + '/')]
                index = int(value[len(prefix):]) - 1
                if not 0 <= index < len(matches):
                    raise ValueError(f'{value} 没有对应的上传素材。')
                return matches[index]['url']
    return value


def build_media_payload(model, prompt, options, assets, *, quote=False):
    kind = model['type']
    spec = model.get('model_spec') or {}
    constraints = spec.get('constraints') or {}
    options = _resolve_assets(_options(options), assets)
    options.pop('resume_latest', None)
    question = options.pop('question', None)
    if 'model' in options:
        raise ValueError('请通过模型列表选择模型。')
    text = prompt.strip() if isinstance(prompt, str) else ''
    images = [asset['url'] for asset in assets if asset['mime'].startswith('image/')]
    videos = [asset['url'] for asset in assets if asset['mime'].startswith('video/')]
    audio = [asset for asset in assets if asset['mime'].startswith('audio/')]
    payload = {'model': model['id']}

    if kind == 'video':
        endpoint = '/video/quote' if quote else '/video/queue'
        for key, values in (('duration', constraints.get('durations')),
                            ('resolution', constraints.get('resolutions')),
                            ('aspect_ratio', constraints.get('aspect_ratios'))):
            if values:
                if key == 'resolution':
                    def rank(value):
                        number = ''.join(char for char in value if char.isdigit() or char == '.')
                        return float(number or 1) * (1000 if 'k' in value.lower() else 1)
                    payload[key] = min(values, key=rank)
                else:
                    payload[key] = values[0]
        payload.setdefault('duration', '5s')
        if not quote:
            if text:
                limit = constraints.get('prompt_character_limit', 2500)
                if len(text) > limit:
                    raise ValueError(f'图片或视频描述不能超过 {limit:,} 个字符。')
                payload['prompt'] = text
            if 'reference-to-video' in model['id']:
                if images:
                    payload['reference_image_urls'] = images
                if videos:
                    payload['reference_video_urls'] = videos
                if audio:
                    payload['reference_audio_urls'] = [asset['url'] for asset in audio]
            else:
                if images:
                    payload['image_url'] = images[0]
                if len(images) > 1:
                    payload['end_image_url'] = images[1]
                if videos:
                    payload['video_url'] = videos[0]
                if audio:
                    payload['audio_url'] = audio[0]['url']
            if 'multi-angle' in model['id']:
                payload['camera_trajectory'] = [
                    {'time': 0, 'azimuth': 0, 'elevation': 0, 'distance': 1},
                    {'time': 1, 'azimuth': 45, 'elevation': 0, 'distance': 1},
                ]
        elif videos:
            payload['video_url'] = videos[0]
        payload.update(options)
        if 'upscale' in model['id']:
            resolution = payload.pop('resolution', '2x')
            payload.setdefault('upscale_factor', 4 if resolution == '4x' else 2)
        if not quote:
            mode = constraints.get('model_type')
            if mode == 'image-to-video' and not any(payload.get(key) for key in (
                'image_url', 'reference_image_urls', 'elements', 'keyframes',
                'reference_video_urls', 'reference_audio_urls', 'reference_document_urls',
            )):
                raise ValueError('这个模型需要上传图片或参考素材。')
            if mode == 'video' and not payload.get('video_url'):
                raise ValueError('这个模型需要上传输入视频。')
            if not payload.get('prompt') and 'multi-angle' not in model['id'] and 'upscale' not in model['id']:
                raise ValueError('请填写视频描述。')
        for key, constraint in (('duration', 'durations'), ('resolution', 'resolutions'),
                                ('aspect_ratio', 'aspect_ratios')):
            values = constraints.get(constraint)
            if key in payload and values and payload[key] not in values:
                raise ValueError(f'{key} 不在这个模型支持的选项中。')
    elif kind == 'music':
        changer = spec.get('voice_changer') is True
        endpoint = '/audio/voice-changer' if changer else '/audio'
        endpoint += '/quote' if quote else '/queue'
        if quote:
            if spec.get('default_duration') is not None:
                payload['duration_seconds'] = spec['default_duration']
            if spec.get('pricing', {}).get('per_thousand_characters'):
                payload['character_count'] = max(1, len(text))
        elif changer:
            if not audio and not options.get('audio_url'):
                raise ValueError('变声模型需要上传一段音频。')
            if audio:
                payload['file'] = audio[0].get('name', 'source.wav')
        else:
            minimum = spec.get('min_prompt_length', 1)
            maximum = spec.get('prompt_character_limit', 10000)
            if not minimum <= len(text) <= maximum:
                raise ValueError(f'音频描述长度需在 {minimum} 至 {maximum} 个字符之间。')
            payload['prompt'] = text
            if spec.get('default_duration') is not None:
                payload['duration_seconds'] = spec['default_duration']
        if not quote:
            voices = spec.get('voices') or []
            if spec.get('default_voice') or voices:
                payload['voice'] = spec.get('default_voice') or voices[0]
        payload.update(options)
        if not quote and not changer:
            if spec.get('lyrics_required') and not payload.get('lyrics_prompt'):
                raise ValueError('这个模型必须填写歌词。')
            for key, flag in (('lyrics_prompt', 'supports_lyrics'), ('force_instrumental', 'supports_force_instrumental'),
                              ('lyrics_optimizer', 'supports_lyrics_optimizer'), ('loop', 'supports_loop'),
                              ('speed', 'supports_speed'), ('language_code', 'supports_language_code')):
                if key in payload and not spec.get(flag):
                    raise ValueError(f'这个模型不支持 {key}。')
        duration = payload.get('duration_seconds')
        if duration is not None:
            try:
                seconds = float(duration)
            except (TypeError, ValueError) as error:
                raise ValueError('音频时长无效。') from error
            if spec.get('duration_options') and seconds not in spec['duration_options']:
                raise ValueError('音频时长不在模型支持的选项中。')
            if not spec.get('min_duration', 0) <= seconds <= spec.get('max_duration', 3600):
                raise ValueError('音频时长超出模型限制。')
    elif kind == 'tts':
        endpoint = '/audio/speech'
        payload.update(input=text, streaming=False)
        if spec.get('default_format'):
            payload['response_format'] = spec['default_format']
        voices = spec.get('voices') or []
        if voices:
            payload['voice'] = voices[0]
        payload.update(options)
        if payload.get('response_format') not in (None, *(spec.get('supported_formats') or ['mp3', 'wav', 'flac', 'opus', 'aac', 'pcm'])):
            raise ValueError('这个模型不支持所选音频格式。')
    elif kind == 'asr':
        endpoint = '/audio/transcriptions'
        sources = audio + [asset for asset in assets if asset['mime'].startswith('video/')]
        if len(sources) != 1:
            raise ValueError('语音识别请上传一段音频或视频。')
        payload.update(file=sources[0].get('name', 'recording.wav'), response_format='json', **options)
    elif kind == 'embedding':
        endpoint = '/embeddings'
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = text
        payload.update(input=parsed if isinstance(parsed, list) else text, encoding_format='float', **options)
        if not payload.get('input'):
            raise ValueError('请输入要转为向量的文本或文本数组。')
    elif kind == 'decision':
        endpoint = '/decisions'
        try:
            structured = json.loads(text)
        except ValueError:
            structured = {}
        if isinstance(structured, dict) and 'state' in structured and 'questions' in structured:
            payload.update(state=structured['state'], questions=structured['questions'])
        else:
            payload['state'] = text
            if question:
                payload['questions'] = {'answer': {'type': 'noul', 'instructions': question}}
        if images:
            payload['images'] = images
        payload.update(options)
        if not payload.get('questions'):
            raise ValueError('请填写判断问题，或发送包含 state 和 questions 的 JSON。')
    else:
        raise ValueError('这个模型类型还没有对应的 Venice 调用接口。')

    allowed = _allowed_fields(SCHEMAS[endpoint])
    if set(payload) - allowed:
        raise ValueError('存在这个接口不支持的参数，请检查高级选项。')
    voice = payload.get('voice')
    voices = spec.get('voices') or []
    if voice and voices and voice not in voices and not spec.get('supports_custom_voice_id') and not spec.get('voice_cloning'):
        raise ValueError('请选择这个模型支持的音色。')
    validate_payload(endpoint, payload)
    return endpoint, payload
