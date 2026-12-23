import unittest
import json
import tempfile
import base64
import sys
from types import SimpleNamespace
from pathlib import Path
from unittest.mock import AsyncMock, patch

from open_webui.utils.venice_media_payload import build_media_payload
from open_webui.utils.venice_media import JobStore, download_media, load_assets, public_download_url, request_media, run_queued_media
from backend.tests.test_venice import FakeResponse


def model(kind, model_id=None, **spec):
    return {'id': model_id or kind, 'type': kind, 'model_spec': spec}


class MediaPayloadTests(unittest.TestCase):
    def test_speech_uses_selected_voice_and_model_format(self):
        endpoint, body = build_media_payload(
            model('tts', 'tts-kokoro', voices=['af_sky'], default_format='mp3'),
            '你好', {'voice': 'af_sky'}, [],
        )
        self.assertEqual(endpoint, '/audio/speech')
        self.assertEqual(body['input'], '你好')
        self.assertEqual(body['voice'], 'af_sky')
        self.assertEqual(body['response_format'], 'mp3')
        self.assertNotIn('prompt', body)

    def test_video_defaults_match_model_constraints_and_reference_images(self):
        image = 'data:image/png;base64,aGVsbG8='
        endpoint, body = build_media_payload(model(
            'video', 'example-reference-to-video', constraints={
                'model_type': 'image-to-video', 'durations': ['5s', '10s'],
                'resolutions': ['720p'], 'aspect_ratios': ['16:9'],
            }), 'A moving landscape', {'duration': '10s'}, [{'mime': 'image/png', 'url': image}],
        )
        self.assertEqual(endpoint, '/video/queue')
        self.assertEqual(body['duration'], '10s')
        self.assertEqual(body['resolution'], '720p')
        self.assertEqual(body['reference_image_urls'], [image])
        self.assertNotIn('consents', body)

    def test_video_requires_uploaded_sources_before_a_billable_call(self):
        with self.assertRaisesRegex(ValueError, '图片'):
            build_media_payload(model('video', constraints={'model_type': 'image-to-video', 'durations': ['5s']}),
                                'Move it', {}, [])
        with self.assertRaisesRegex(ValueError, '视频'):
            build_media_payload(model('video', constraints={'model_type': 'video', 'durations': ['Auto']}),
                                'Improve it', {}, [])

    def test_music_lyrics_and_duration_are_model_specific(self):
        music = model('music', 'minimax-music-v2', supports_lyrics=True, lyrics_required=True)
        with self.assertRaisesRegex(ValueError, '歌词'):
            build_media_payload(music, 'A warm folk song', {}, [])
        endpoint, body = build_media_payload(music, 'A warm folk song', {'lyrics_prompt': 'Hello sunshine'}, [])
        self.assertEqual(endpoint, '/audio/queue')
        self.assertEqual(body['lyrics_prompt'], 'Hello sunshine')
        self.assertNotIn('duration_seconds', body)

    def test_transcription_and_voice_changer_use_their_own_file_endpoints(self):
        assets = [{'mime': 'audio/wav', 'name': 'source.wav', 'data': b'RIFFtest'}]
        endpoint, body = build_media_payload(model('asr', 'openai/whisper-large-v3'), '', {}, assets)
        self.assertEqual(endpoint, '/audio/transcriptions')
        self.assertEqual(body['file'], 'source.wav')
        endpoint, body = build_media_payload(model('music', 'elevenlabs-voice-changer', voice_changer=True,
                                                 voices=['Aria'], default_voice='Aria'), '', {}, assets)
        self.assertEqual(endpoint, '/audio/voice-changer/queue')
        self.assertEqual(body['voice'], 'Aria')
        self.assertNotIn('prompt', body)

    def test_embeddings_and_decisions_accept_text_and_structured_input(self):
        endpoint, body = build_media_payload(model('embedding'), '["one", "two"]', {}, [])
        self.assertEqual(endpoint, '/embeddings')
        self.assertEqual(body['input'], ['one', 'two'])
        endpoint, body = build_media_payload(model('decision', 'jev-latest'), 'My delivery is late',
                                            {'question': 'Is this urgent?'}, [])
        self.assertEqual(endpoint, '/decisions')
        self.assertEqual(body['state'], 'My delivery is late')
        self.assertEqual(body['questions']['answer']['type'], 'noul')

    def test_unknown_options_and_invalid_values_are_rejected_before_billing(self):
        for options in ({'endpoint': 'https://evil.test'}, {'speed': 100}, {'voice': 'not-a-voice'}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                build_media_payload(model('tts', 'tts-kokoro', voices=['af_sky']), 'Hi', options, [])
        with self.assertRaises(ValueError):
            build_media_payload(model('decision'), 'test', {}, [])


class SequenceSession:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.requests = []

    def post(self, url, **kwargs):
        self.requests.append((url, kwargs))
        return next(self.responses)


def json_response(value, status=200):
    return FakeResponse(json.dumps(value).encode(), status, 'application/json')


class MediaTransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_media_requests_use_the_configured_venice_proxy(self):
        session = SequenceSession([FakeResponse(b'ID3test', content_type='audio/mpeg')])
        with patch('open_webui.utils.venice_media.proxy_for_venice',
                   AsyncMock(return_value='http://127.0.0.1:12345')):
            await request_media(session, 'https://api.venice.ai/api/v1', 'test-key',
                                '/audio/speech', {'input': 'Hi', 'model': 'tts'})
        self.assertEqual(session.requests[0][1]['proxy'], 'http://127.0.0.1:12345')

    async def test_proxy_media_download_pins_public_ip_and_keeps_original_tls_hostname(self):
        class DownloadSession:
            def __init__(self):
                self.calls = []
            async def __aenter__(self):
                return self
            async def __aexit__(self, *args):
                pass
            def get(self, url, **kwargs):
                self.calls.append((url, kwargs))
                return FakeResponse(b'video', content_type='video/mp4')

        session = DownloadSession()
        manager = SimpleNamespace(get_proxy=AsyncMock(return_value='http://127.0.0.1:12345'))
        with patch('open_webui.utils.venice_media.get_proxy_manager', return_value=manager), \
             patch('open_webui.utils.venice_media.PublicResolver.resolve',
                   AsyncMock(return_value=[{'host': '93.184.216.34'}])), \
             patch('open_webui.utils.venice_media.aiohttp.ClientSession', return_value=session):
            mime, data = await download_media('https://cdn.example.com/video.mp4?signature=x')
        self.assertEqual((mime, data), ('video/mp4', b'video'))
        url, options = session.calls[0]
        self.assertEqual(url, 'https://93.184.216.34/video.mp4?signature=x')
        self.assertEqual(options['server_hostname'], 'cdn.example.com')
        self.assertEqual(options['headers']['Host'], 'cdn.example.com')
        self.assertEqual(options['proxy'], 'http://127.0.0.1:12345')

    async def test_proxy_media_download_rejects_private_resolution(self):
        from fastapi import HTTPException
        manager = SimpleNamespace(get_proxy=AsyncMock(return_value='http://127.0.0.1:12345'))
        with patch('open_webui.utils.venice_media.get_proxy_manager', return_value=manager), \
             patch('open_webui.utils.venice_media.PublicResolver.resolve',
                   AsyncMock(side_effect=OSError('private'))):
            with self.assertRaises(HTTPException) as error:
                await download_media('https://cdn.example.com/video.mp4')
        self.assertEqual(error.exception.status_code, 502)

    async def test_temporary_audio_stays_in_request_without_file_access(self):
        file_module = SimpleNamespace(get_file_by_id=AsyncMock(), get_file_content_by_id=AsyncMock())
        image_module = SimpleNamespace(get_image_base64_from_url=AsyncMock())
        url = 'data:audio/wav;base64,' + base64.b64encode(b'RIFFtest').decode()
        with patch.dict(sys.modules, {'open_webui.routers.files': file_module, 'open_webui.utils.files': image_module}):
            assets = await load_assets({'messages': [{'role': 'user', 'content': ''}]},
                {'files': [{'type': 'file', 'url': url, 'name': 'sample.wav'}]}, SimpleNamespace(id='owner'))
        self.assertEqual(assets[0]['data'], b'RIFFtest')
        file_module.get_file_by_id.assert_not_awaited()

    async def test_previous_generated_video_is_reused_through_owner_checked_resolver(self):
        from fastapi.responses import FileResponse
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'clip.mp4'
            path.write_bytes(b'video-data')
            user = SimpleNamespace(id='owner')
            file_module = SimpleNamespace(
                get_file_by_id=AsyncMock(return_value=SimpleNamespace(filename='clip.mp4', meta={'content_type': 'video/mp4'})),
                get_file_content_by_id=AsyncMock(return_value=FileResponse(path)),
            )
            with patch.dict(sys.modules, {'open_webui.routers.files': file_module,
                    'open_webui.utils.files': SimpleNamespace(get_image_base64_from_url=AsyncMock())}):
                assets = await load_assets({'messages': [
                    {'role': 'assistant', 'content': '<video>/api/v1/files/result-id/content</video>'},
                    {'role': 'user', 'content': 'Improve the colors'},
                ]}, {}, user, use_context=True)
            self.assertEqual(assets[0]['mime'], 'video/mp4')
            file_module.get_file_by_id.assert_awaited_once_with('result-id', user=user, db=None)

    async def test_binary_and_json_responses_use_exact_official_endpoints(self):
        session = SequenceSession([FakeResponse(b'ID3test', content_type='audio/mpeg'),
                                   json_response({'data': []})])
        mime, data = await request_media(session, 'https://api.venice.ai/api/v1', 'test-key',
                                         '/audio/speech', {'input': 'Hi', 'model': 'tts-kokoro'})
        self.assertEqual((mime, data), ('audio/mpeg', b'ID3test'))
        _, data = await request_media(session, 'https://api.venice.ai/api/v1', 'test-key',
                                     '/embeddings', {'input': 'Hi', 'model': 'embedding'})
        self.assertEqual(data, {'data': []})
        self.assertTrue(all(call[1]['allow_redirects'] is False for call in session.requests))

    async def test_queue_is_submitted_once_and_resume_only_polls_the_existing_job(self):
        with tempfile.TemporaryDirectory() as directory:
            store = JobStore(Path(directory), 'owner')
            session = SequenceSession([
                json_response({'queue_id': 'job-1', 'model': 'music'}),
                json_response({'status': 'PROCESSING'}),
                FakeResponse(b'ID3result', content_type='audio/mpeg'),
                FakeResponse(b'ID3result', content_type='audio/mpeg'),
            ])
            with patch('open_webui.utils.venice_media.asyncio.sleep'):
                job, mime, data = await run_queued_media(session, 'https://api.venice.ai/api/v1',
                    'test-key', '/audio/queue', {'model': 'music', 'prompt': 'A song'},
                    None, store, 'music', 'chat')
                resumed, _, _ = await run_queued_media(session, 'https://api.venice.ai/api/v1',
                    'test-key', '/audio/queue', {}, None, store, 'music', 'chat', resume=True)
            self.assertEqual(job['queue_id'], resumed['queue_id'])
            self.assertEqual(data, b'ID3result')
            self.assertEqual(sum(url.endswith('/queue') for url, _ in session.requests), 1)
            self.assertNotIn('test-key', ''.join(path.read_text() for path in Path(directory).rglob('*.json')))
            self.assertIsNone(JobStore(Path(directory), 'other-owner').latest('music', 'chat'))
            self.assertIsNone(store.latest('music', 'other-chat'))

    async def test_provider_errors_do_not_echo_credentials_or_private_text(self):
        session = SequenceSession([json_response({'error': 'test-key private words invalid parameter'}, 400)])
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as error:
            await request_media(session, 'https://api.venice.ai/api/v1', 'test-key',
                                '/audio/speech', {'input': 'private words'})
        self.assertNotIn('test-key', error.exception.detail)
        self.assertNotIn('private words', error.exception.detail)

    def test_downloads_block_local_network_addresses_and_non_https_urls(self):
        self.assertTrue(public_download_url('https://cdn.example.com/result.mp4?signature=abc'))
        for url in ('http://example.com/a', 'https://127.0.0.1/a', 'https://[::1]/a',
                    'https://169.254.169.254/a', 'https://user:secret@example.com/a',
                    'file:///private/data', 'https://example.com:8080/a'):
            self.assertFalse(public_download_url(url), url)


if __name__ == '__main__':
    unittest.main()
