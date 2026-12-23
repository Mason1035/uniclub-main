import base64
import io
import json
import unittest
from unittest.mock import AsyncMock, patch

from PIL import Image
from fastapi import HTTPException

from open_webui.utils.venice import (
    build_image_payload,
    image_inputs,
    is_venice_url,
    normalize_venice_models,
    safe_image_error,
)
from open_webui.utils.venice_images import image_completion_response, request_image


def model(model_id='test-image', kind='image', **spec):
    return {
        'id': model_id,
        'type': kind,
        'model_spec': {'name': model_id, 'uncensored': True, **spec},
    }


def input_png(width=256, height=256):
    data = io.BytesIO()
    Image.new('RGB', (width, height), 'white').save(data, format='PNG')
    return 'data:image/png;base64,' + base64.b64encode(data.getvalue()).decode()


class VeniceCatalogTests(unittest.TestCase):
    def test_upscaler_is_included_without_inventing_an_uncensored_label(self):
        upscaler = model('upscaler', 'upscale', privacy='private')
        del upscaler['model_spec']['uncensored']
        result = normalize_venice_models({'data': [upscaler]})
        self.assertEqual([item['id'] for item in result], ['upscaler'])
        meta = result[0]['info']['meta']
        self.assertIn({'name': '图片放大'}, meta['tags'])
        self.assertNotIn({'name': '无审查'}, meta['tags'])
        self.assertIs(meta['capabilities']['vision'], True)
        self.assertIs(meta['capabilities']['file_upload'], True)

    def test_all_model_types_are_included_and_only_official_flags_get_uncensored_tags(self):
        public = model('uncensored-in-name')
        public['model_spec']['uncensored'] = False
        invalid_flag = model('string-flag')
        invalid_flag['model_spec']['uncensored'] = 'true'
        result = normalize_venice_models({'data': [
            model('chat', 'text'), model('generate'), model('edit', 'inpaint'),
            public, invalid_flag, model('video', 'video'),
        ]})
        self.assertEqual([m['id'] for m in result], ['chat', 'generate', 'edit',
                                                 'uncensored-in-name', 'string-flag', 'video'])
        self.assertNotIn({'name': '无审查'}, result[3]['info']['meta']['tags'])
        self.assertNotIn({'name': '无审查'}, result[4]['info']['meta']['tags'])
        self.assertEqual(result[2]['info']['meta']['capabilities']['vision'], True)
        self.assertEqual(result[1]['info']['meta']['capabilities']['function_calling'], False)

    def test_all_ten_types_slash_ids_capabilities_and_original_metadata_are_preserved(self):
        kinds = ['text', 'image', 'inpaint', 'upscale', 'video', 'music', 'tts', 'asr', 'embedding', 'decision']
        catalog = [model('provider/' + kind, kind, uncensored=False, privacy='anonymized',
                         traits=['default'], betaModel=True,
                         capabilities={'supportsReasoning': True, 'supportsVision': True},
                         deprecation={'date': '2027-01-01'}) for kind in kinds]
        result = normalize_venice_models({'data': catalog})
        self.assertEqual(len(result), 10)
        self.assertEqual([item['type'] for item in result], kinds)
        self.assertEqual(result[0]['model_spec']['traits'], ['default'])
        self.assertEqual(result[0]['model_spec']['deprecation'], {'date': '2027-01-01'})
        self.assertIn({'name': '匿名化'}, result[0]['info']['meta']['tags'])
        self.assertIn({'name': '推理'}, result[0]['info']['meta']['tags'])
        self.assertIn({'name': 'Beta'}, result[0]['info']['meta']['tags'])
        self.assertIs(result[7]['info']['meta']['capabilities']['file_upload'], True)
        self.assertIs(result[4]['info']['meta']['capabilities']['file_context'], False)

    def test_keeps_exact_token_cache_and_resolution_prices(self):
        pricing = {
            'input': {'usd': 0.33}, 'output': {'usd': 1.32},
            'cache_input': {'usd': 0.00825},
        }
        result = normalize_venice_models({'data': [model('deepseek', 'text', pricing=pricing)]})
        self.assertEqual(result[0]['model_spec']['pricing'], pricing)

    def test_bad_catalog_is_not_silently_treated_as_empty(self):
        with self.assertRaises(ValueError):
            normalize_venice_models({'error': 'Invalid key'})

    def test_venice_credentials_are_only_used_with_exact_api_origin(self):
        self.assertTrue(is_venice_url('https://api.venice.ai/api/v1'))
        for url in ('http://api.venice.ai/api/v1', 'https://api.venice.ai.evil.test/api/v1',
                    'https://api.venice.ai@evil.test/api/v1', 'https://api.venice.ai/other'):
            self.assertFalse(is_venice_url(url))


class VeniceImageTests(unittest.TestCase):
    def test_upscale_uses_only_an_image_and_the_selected_scale(self):
        source = input_png()
        for scale in (2, 4):
            payload = build_image_payload(model('upscaler', 'upscale'), '', [source], scale=scale)
            self.assertEqual(payload, {'image': source.split(',', 1)[1], 'scale': scale})

    def test_upscale_rejects_bad_scales_and_missing_or_multiple_inputs(self):
        for scale in (True, False, '4', 3, 8, None):
            with self.subTest(scale=scale), self.assertRaises(ValueError):
                build_image_payload(model('upscaler', 'upscale'), '', [input_png()], scale=scale)
        for images in ([], [input_png(), input_png()]):
            with self.assertRaises(ValueError):
                build_image_payload(model('upscaler', 'upscale'), '', images)

    def test_upscale_checks_2x_output_limit_and_allows_provider_to_reduce_4x(self):
        large = input_png(2049, 2048)
        with self.assertRaisesRegex(ValueError, '像素'):
            build_image_payload(model('upscaler', 'upscale'), '', [large], scale=2)
        payload = build_image_payload(model('upscaler', 'upscale'), '', [large], scale=4)
        self.assertEqual(payload['scale'], 4)

    def test_generation_uses_model_constraints_and_binary_png(self):
        image_model = model(constraints={'promptCharacterLimit': 30, 'defaultResolution': '1K'})
        payload = build_image_payload(image_model, 'A blue mountain')
        self.assertEqual(payload['format'], 'png')
        self.assertIs(payload['return_binary'], True)
        self.assertEqual(payload['resolution'], '1K')
        self.assertNotIn('output_format', payload)

    def test_edit_strips_data_prefix_and_uses_edit_format_field(self):
        source = input_png()
        payload = build_image_payload(model('edit', 'inpaint'), 'Change the sky', [source])
        self.assertEqual(payload['image'], source.split(',', 1)[1])
        self.assertEqual(payload['output_format'], 'png')
        self.assertNotIn('format', payload)
        self.assertNotIn('return_binary', payload)

    def test_invalid_edit_is_rejected_before_any_billable_request(self):
        for images in ([], ['data:image/svg+xml;base64,PHN2Zy8+'], [input_png(16, 16)]):
            with self.subTest(images=len(images)):
                with self.assertRaises(ValueError):
                    build_image_payload(model('edit', 'inpaint'), 'Change it', images)
        with self.assertRaises(ValueError):
            build_image_payload(model(), 'Describe this', [input_png()])
        with self.assertRaises(ValueError):
            build_image_payload(model(constraints={'promptCharacterLimit': 3}), 'Too long')

    def test_latest_upload_wins_and_edit_can_reuse_previous_generated_image(self):
        history = [
            {'role': 'assistant', 'content': '![image](/api/v1/files/previous/content)'},
            {'role': 'user', 'content': 'Make the sky blue'},
        ]
        prompt, refs = image_inputs(history, use_context=True)
        self.assertEqual(prompt, 'Make the sky blue')
        self.assertEqual(refs, ['/api/v1/files/previous/content'])
        self.assertEqual(image_inputs(history, use_context=False)[1], [])
        history[-1]['content'] = [
            {'type': 'text', 'text': 'Edit this'},
            {'type': 'image_url', 'image_url': {'url': input_png()}},
        ]
        self.assertEqual(len(image_inputs(history, use_context=True)[1]), 1)
        self.assertTrue(image_inputs(history, use_context=True)[1][0].startswith('data:image/png;'))

    def test_provider_validation_does_not_echo_secrets_or_payloads(self):
        detail = safe_image_error(
            {'error': {'message': 'Invalid dimensions secret-key ' + 'A' * 120},
             'input': {'prompt': 'private prompt'}},
            ['secret-key', 'private prompt'],
        )
        self.assertIn('Invalid dimensions', detail)
        self.assertNotIn('secret-key', detail)
        self.assertNotIn('private prompt', detail)
        self.assertNotIn('A' * 120, detail)


class FakeBody:
    def __init__(self, body):
        self.body = body

    async def iter_chunked(self, size):
        yield self.body


class FakeResponse:
    def __init__(self, body, status=200, content_type='image/png'):
        self.status = status
        self.headers = {'Content-Type': content_type}
        self.content = FakeBody(body)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass


class FakeSession:
    def __init__(self, response):
        self.response = response
        self.requests = []

    def post(self, url, **kwargs):
        self.requests.append((url, kwargs))
        return self.response


class VeniceTransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_image_requests_use_the_configured_venice_proxy(self):
        image = base64.b64decode(input_png().split(',', 1)[1])
        session = FakeSession(FakeResponse(image))
        with patch('open_webui.utils.venice_images.proxy_for_venice',
                   AsyncMock(return_value='http://127.0.0.1:12345')):
            await request_image(session, 'https://api.venice.ai/api/v1', 'test-key', {'model': 'image'})
        self.assertEqual(session.requests[0][1]['proxy'], 'http://127.0.0.1:12345')

    async def test_upscale_calls_its_own_endpoint_and_handles_errors_without_a_prompt(self):
        image = base64.b64decode(input_png().split(',', 1)[1])
        payload = build_image_payload(model('upscaler', 'upscale'), '', [input_png()], scale=4)
        session = FakeSession(FakeResponse(image))
        result = await request_image(session, 'https://api.venice.ai/api/v1', 'test-key',
                                     payload, upscale=True)
        self.assertEqual(result, image)
        self.assertEqual(session.requests[0][0], 'https://api.venice.ai/api/v1/image/upscale')
        self.assertEqual(session.requests[0][1]['json']['scale'], 4)
        self.assertEqual(len(session.requests), 1)
        failed = FakeSession(FakeResponse(b'{"error":"Image too large"}', 400, 'application/json'))
        with self.assertRaises(HTTPException) as error:
            await request_image(failed, 'https://api.venice.ai/api/v1', 'test-key',
                                payload, upscale=True)
        self.assertEqual(error.exception.status_code, 400)
        self.assertIn('Image too large', error.exception.detail)
        self.assertEqual(len(failed.requests), 1)

    async def test_content_policy_rejection_is_explained_in_chinese_without_retry(self):
        body = {'error': 'Your prompt violates the content policy of Venice.ai or the model provider'}
        session = FakeSession(FakeResponse(json.dumps(body).encode(), 422, 'application/json'))
        payload = build_image_payload(model('qwen-edit-uncensored', 'inpaint'), 'Change the sky', [input_png()])
        with self.assertRaises(HTTPException) as error:
            await request_image(session, 'https://api.venice.ai/api/v1', 'test-key', payload, edit=True)
        self.assertEqual(error.exception.status_code, 422)
        self.assertIn('内容规则拒绝', error.exception.detail)
        self.assertIn('Venice', error.exception.detail)
        self.assertNotIn('Your prompt violates', error.exception.detail)
        self.assertIs(session.requests[0][1]['json']['safe_mode'], False)
        self.assertEqual(len(session.requests), 1)

    async def test_official_retryable_flag_still_surfaces_a_policy_error_without_retry(self):
        for retryable in (True, False):
            body = {'error': 'Request rejected', 'retryable': retryable}
            session = FakeSession(FakeResponse(json.dumps(body).encode(), 422, 'application/json'))
            with self.assertRaises(HTTPException) as error:
                await request_image(session, 'https://api.venice.ai/api/v1', 'test-key',
                                    {'model': 'edit', 'prompt': 'Change this'}, edit=True)
            self.assertIn('内容规则拒绝', error.exception.detail)
            self.assertEqual(len(session.requests), 1)

    async def test_generic_422_is_not_mislabeled_as_a_content_policy_rejection(self):
        session = FakeSession(FakeResponse(b'{}', 422, 'application/json'))
        with self.assertRaises(HTTPException) as error:
            await request_image(session, 'https://api.venice.ai/api/v1', 'test-key',
                                {'model': 'edit', 'prompt': 'Change this'}, edit=True)
        self.assertIn('未提供具体原因', error.exception.detail)
        self.assertNotIn('内容规则拒绝', error.exception.detail)

    async def test_generation_and_edit_use_distinct_authenticated_endpoints(self):
        image = base64.b64decode(input_png().split(',', 1)[1])
        for edit in (False, True):
            session = FakeSession(FakeResponse(image))
            payload = {'model': 'image-model', 'prompt': 'A mountain'}
            result = await request_image(session, 'https://api.venice.ai/api/v1', 'test-key', payload, edit)
            self.assertEqual(result, image)
            self.assertEqual(len(session.requests), 1)
            url, options = session.requests[0]
            self.assertEqual(url.rsplit('/', 1)[-1], 'edit' if edit else 'generate')
            self.assertEqual(options['headers']['Authorization'], 'Bearer test-key')
            self.assertIs(options['allow_redirects'], False)

    async def test_validation_error_surfaces_reason_without_key(self):
        session = FakeSession(FakeResponse(
            json.dumps({'error': 'Image too small test-key'}).encode(), 422, 'application/json',
        ))
        with self.assertRaises(HTTPException) as error:
            await request_image(session, 'https://api.venice.ai/api/v1', 'test-key',
                                {'model': 'edit', 'prompt': 'Change this'}, edit=True)
        self.assertEqual(error.exception.status_code, 422)
        self.assertIn('Image too small', error.exception.detail)
        self.assertNotIn('test-key', error.exception.detail)
        self.assertEqual(len(session.requests), 1)

    async def test_non_image_or_corrupt_response_is_not_saved_as_an_image(self):
        for content_type in ('application/json', 'image/png'):
            session = FakeSession(FakeResponse(b'not an image', content_type=content_type))
            with self.assertRaises(HTTPException) as error:
                await request_image(session, 'https://api.venice.ai/api/v1', 'test-key',
                                    {'model': 'image', 'prompt': 'A mountain'})
            self.assertEqual(error.exception.status_code, 502)

    async def test_streaming_result_has_preview_download_and_terminal_event(self):
        response = image_completion_response('/api/v1/files/result/content', 'test-image', True)
        chunks = [chunk async for chunk in response.body_iterator]
        self.assertEqual(chunks[-1], 'data: [DONE]\n\n')
        first = json.loads(chunks[0].removeprefix('data: '))
        content = first['choices'][0]['delta']['content']
        self.assertIn('![生成的图片](/api/v1/files/result/content)', content)
        self.assertIn('/api/v1/files/result/content?attachment=true', content)
        self.assertNotIn('usage', first)  # image requests do not invent token usage


if __name__ == '__main__':
    unittest.main()
