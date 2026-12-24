import asyncio
import time
import unittest
from types import SimpleNamespace
import jwt
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.testclient import TestClient
from open_webui.utils.classhub import ClassHubMiddleware, MODEL_IDS, decode_identity

SECRET = 'isolated-gateway-test-secret-longer-than-32-characters'


def assertion(role='user', sub='111111111111111111111111', **extra):
    return jwt.encode({'sub': sub, 'role': role, 'iat': int(time.time()), 'exp': int(time.time()) + 30, 'aud': 'classhub-llm', 'iss': 'classhub', **extra}, SECRET, algorithm='HS256')


class ClassHubTests(unittest.TestCase):
    def setUp(self):
        async def resolve(data):
            return SimpleNamespace(id=data['sub'], role=data['role'])
        async def endpoint(request):
            user = request.state.classhub_user
            return JSONResponse({'id': user.id, 'role': user.role})
        app = Starlette(routes=[Route('/{path:path}', endpoint, methods=['GET', 'POST', 'DELETE'])])
        self.client = TestClient(ClassHubMiddleware(app, SECRET, resolve))

    def call(self, path, role='user', method='GET', sub='111111111111111111111111'):
        return self.client.request(method, path, headers={'X-ClassHub-Identity': assertion(role, sub)})

    def test_rejects_missing_forged_expired_and_wrong_audience_assertions(self):
        for value in ['', 'admin', assertion(exp=1), assertion(aud='elsewhere')]:
            self.assertEqual(self.client.get('/api/config', headers={'X-ClassHub-Identity': value}).status_code, 401)

    def test_members_can_chat_but_configuration_requires_admin(self):
        for path in ['/openai/config', '/openai/config/update', '/api/v1/configs', '/api/v1/models/create', '/api/v1/users/default/permissions', '/api/v1/images/config/update', '/api/v1/audio/config/update']:
            self.assertEqual(self.call(path, method='POST').status_code, 403, path)
        for path in ['/openai/config', '/api/v1/configs']:
            self.assertEqual(self.call(path, role='admin', method='POST').status_code, 200, path)
        self.assertEqual(self.call('/api/chat/completions', method='POST').status_code, 200)

    def test_unmetered_provider_aliases_are_not_member_routes(self):
        from open_webui.utils.classhub import configuration_path

        for path in ['/api/embeddings', '/api/v1/embeddings', '/api/message', '/api/v1/messages', '/api/message/count_tokens', '/api/v1/messages/count_tokens', '/api/models/unload', '/api/v1/audio/transcriptions', '/api/v1/images/edit']:
            self.assertTrue(configuration_path(path, 'POST'), path)
        for path in ['/api/chat/completions', '/openai/chat/completions', '/openai/responses', '/api/v1/images/generations']:
            self.assertFalse(configuration_path(path, 'POST'), path)

    def test_no_first_member_promotion_and_account_isolation(self):
        a = self.call('/api/v1/chats/').json()
        b = self.call('/api/v1/chats/', sub='222222222222222222222222').json()
        self.assertNotEqual(a['id'], b['id'])
        self.assertEqual(a['role'], 'user')
        self.assertEqual(self.call('/api/config', role='admin').json()['role'], 'admin')
        self.assertEqual(self.call('/api/config').json()['role'], 'user')

    def test_native_identity_edit_is_disabled_even_for_admin(self):
        for path in ['/api/v1/auths/signup', '/api/v1/users/111111111111111111111111/update', '/api/v1/users/111111111111111111111111']:
            self.assertEqual(self.call(path, role='admin', method='DELETE' if path.endswith('111111111111111111111111') else 'POST').status_code, 403)

    def test_default_catalog_includes_both_openai_gpt_62_models(self):
        self.assertIn('gpt-6.2-astra', MODEL_IDS)
        self.assertIn('gpt-6.2-sol', MODEL_IDS)
        self.assertIn('gpt-image-2.6-sunburst (OpenAI)', MODEL_IDS)
        self.assertIn('gpt-6-luna', MODEL_IDS)

    def test_upgrades_existing_default_openai_models_once(self):
        from types import ModuleType
        from unittest.mock import AsyncMock, patch
        from open_webui.utils.classhub import upgrade_default_openai_models

        config_module = ModuleType('open_webui.models.config')
        existing = {
            'enable': True,
            'provider': 'openai',
            'api_type': 'responses',
            'model_ids': ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-image-2.6-sunburst (OpenAI)'],
        }
        settings = {
            'classhub.migrations.openai_sol_62': True,
            'openai.api_base_urls': ['https://api.venice.ai/api/v1', 'https://api.openai.com/v1'],
            'openai.api_configs': {'0': {'provider': 'venice'}, '1': existing},
        }
        config_module.Config = SimpleNamespace(
            get_many=AsyncMock(side_effect=lambda *keys: {key: settings[key] for key in keys if key in settings}),
            upsert=AsyncMock(side_effect=settings.update),
        )
        with patch.dict('sys.modules', {'open_webui.models.config': config_module}):
            asyncio.run(upgrade_default_openai_models())
            updated = settings['openai.api_configs']
            self.assertEqual(updated['0'], {'provider': 'venice'})
            self.assertEqual(updated['1'], {**existing, 'model_ids': ['gpt-6.2-astra', *existing['model_ids']]})

            # Restoring the old list after upgrade is an administrator choice.
            updated['1'] = existing
            asyncio.run(upgrade_default_openai_models())
            self.assertEqual(updated['1'], existing)
            self.assertEqual(config_module.Config.upsert.await_count, 1)

    def test_gpt_62_display_names_match_their_provider_model_ids(self):
        from open_webui.utils.classhub import classhub_model_name

        self.assertEqual(classhub_model_name('gpt-6.2-sol', 'Default name', 'https://api.openai.com/v1'), 'Sol6.2')
        self.assertEqual(classhub_model_name('gpt-6.2-astra', 'Default name', 'https://api.openai.com/v1'), 'Astra6.2')
        self.assertEqual(classhub_model_name('gpt-6.2-sol', 'Custom', 'https://example.org/v1'), 'Custom')

    def test_gpt_62_routes_fail_closed_on_substitution_or_wrong_provider(self):
        import os
        from unittest.mock import patch
        from fastapi import HTTPException
        from open_webui.utils.classhub import check_gpt_62_route

        official = 'https://api.openai.com/v1'
        config = {'provider': 'openai', 'api_type': 'responses', 'prefix_id': 'openai'}
        with patch.dict(os.environ, {'CLASSHUB_MODE': 'true'}):
            check_gpt_62_route('openai.gpt-6.2-astra', 'gpt-6.2-astra', official, config)
            check_gpt_62_route('gpt-6.2-sol', 'gpt-6.2-sol', official, config)
            for selected, outgoing, url, connection in (
                ('gpt-6.2-astra', 'gpt-6.2-sol', official, config),
                ('gpt-6.2-sol', 'gpt-6.2-sol', 'https://example.org/v1', config),
                ('gpt-6.2-astra', 'gpt-6.2-astra', official, {**config, 'enable': False}),
                ('gpt-6.2-astra', 'gpt-6.2-astra', official, {**config, 'azure': True}),
            ):
                with self.subTest(selected=selected, outgoing=outgoing, url=url, connection=connection):
                    with self.assertRaises(HTTPException):
                        check_gpt_62_route(selected, outgoing, url, connection)

    def test_only_explicit_models_from_enabled_admin_connections_are_allowed(self):
        from types import ModuleType
        from unittest.mock import AsyncMock, patch
        from open_webui.utils.classhub import allowed_model_ids
        config_module = ModuleType('open_webui.models.config')
        config_module.Config = SimpleNamespace(get=AsyncMock(return_value={
            '0': {'enable': True, 'model_ids': ['one', 'two']},
            '1': {'enable': False, 'model_ids': ['disabled']},
            '2': {'enable': True, 'prefix_id': 'provider', 'model_ids': ['three']},
            '3': {'enable': True, 'model_ids': []},
            '4': {'enable': True, 'model_ids': 'not-a-list'},
        }))
        with patch.dict('sys.modules', {'open_webui.models.config': config_module}):
            self.assertEqual(asyncio.run(allowed_model_ids()), {'one', 'two', 'provider.three'})


    def test_check_model_allows_only_configured_models(self):
        import os
        from unittest.mock import AsyncMock, patch
        from open_webui.utils.classhub import check_model, MODEL_IDS
        from fastapi import HTTPException
        async def verify():
            for model in MODEL_IDS:
                await check_model(model)
            with self.assertRaises(HTTPException):
                await check_model('gpt-4o')
            allowed.return_value = set(MODEL_IDS) | {'new-admin-model'}
            await check_model('new-admin-model')
            allowed.return_value = set()
            with self.assertRaises(HTTPException):
                await check_model('new-admin-model')
        with patch.dict(os.environ, {'CLASSHUB_MODE': 'true'}), patch('open_webui.utils.classhub.allowed_model_ids', new_callable=AsyncMock) as allowed:
            allowed.return_value = set(MODEL_IDS)
            asyncio.run(verify())

    def test_provider_reservation_rejects_unbounded_output_and_reserves_safe_payloads(self):
        import os
        from unittest.mock import AsyncMock, patch
        from fastapi import HTTPException
        from open_webui.utils.classhub import reserve_classhub_completion

        user = SimpleNamespace(id='111111111111111111111111')
        async def verify():
            payload = {'model': 'deepseek-v4-1-flash-1017-uncensored', 'messages': [{'role': 'user', 'content': 'hello'}]}
            reservation = await reserve_classhub_completion(user, payload)
            self.assertEqual(payload['max_tokens'], 4096)
            self.assertEqual(reservation.call_id, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
            self.assertGreaterEqual(quota.await_args.args[2]['amount'], 4096)
            with self.assertRaises(HTTPException):
                await reserve_classhub_completion(user, {**payload, 'max_tokens': 4097})
            with self.assertRaises(HTTPException):
                await reserve_classhub_completion(user, {'model': 'gpt-6.2-sol', 'input': 'hello', 'previous_response_id': 'unmetered-history'})
        with patch.dict(os.environ, {'CLASSHUB_MODE': 'true'}), patch('open_webui.utils.classhub._quota_call', new_callable=AsyncMock) as quota:
            quota.return_value = {'callId': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'reservedTokens': 6000}
            asyncio.run(verify())

    def test_image_reservation_and_generated_storage_are_bounded(self):
        import os
        from unittest.mock import AsyncMock, patch
        from fastapi import HTTPException
        from open_webui.utils.classhub import (
            CLASSHUB_GENERATED_FILE_BYTE_LIMIT,
            classhub_generated_metadata,
            reserve_classhub_image,
        )

        user = SimpleNamespace(id='111111111111111111111111')
        async def verify():
            reservation = await reserve_classhub_image(user, 'draw a safe diagram', 1, '1024x1024')
            self.assertEqual(reservation.reserved_tokens, 10000)
            self.assertEqual((await classhub_generated_metadata(user, b'image', {'chat_id': 'one'}))['classhub_generated'], True)
            with self.assertRaises(HTTPException):
                await reserve_classhub_image(user, 'too many', 2, '1024x1024')
            with self.assertRaises(HTTPException):
                await classhub_generated_metadata(user, b'x' * (CLASSHUB_GENERATED_FILE_BYTE_LIMIT + 1), {})
            stored.return_value = [SimpleNamespace(filename='generated-image.png', meta={'size': 1024})] * 20
            with self.assertRaises(HTTPException):
                await classhub_generated_metadata(user, b'image', {})
        with (
            patch.dict(os.environ, {'CLASSHUB_MODE': 'true'}),
            patch('open_webui.utils.classhub._quota_call', new_callable=AsyncMock) as quota,
            patch('open_webui.models.files.Files.get_files_by_user_id', new_callable=AsyncMock, return_value=[]) as stored,
        ):
            quota.return_value = {'callId': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'reservedTokens': 10000}
            asyncio.run(verify())

    def test_stream_usage_split_chunks_and_unmeterable_options(self):
        from unittest.mock import AsyncMock, patch
        from fastapi import HTTPException
        from open_webui.utils.classhub import ClassHubReservation, reserve_classhub_completion
        import os
        async def verify():
            meter = ClassHubReservation('1' * 24, 'call', 4500)
            meter.observe(b'data: {"response":{"usage":{"input')
            meter.observe(b'_tokens":32,"output_tokens":15}}}\r\ndata: [DONE]\n')
            await meter.settle()
            await meter.settle()
            quota.assert_awaited_once_with('settle', '1' * 24, {
                'callId': 'call', 'usedTokens': 47, 'promptTokens': 32, 'completionTokens': 15,
            })
            for extra in [{'tools': [{'type': 'image_generation'}]}, {'n': 2}, {'background': True},
                          {'conversation': 'external'}, {'input': [{'type': 'item_reference'}]},
                          {'venice_parameters': {'enable_web_search': 'on'}}]:
                with self.assertRaises(HTTPException):
                    await reserve_classhub_completion(SimpleNamespace(id=meter.user_id), {'input': 'ok', **extra})
            self.assertEqual(quota.await_count, 1)
        with patch.dict(os.environ, {'CLASSHUB_MODE': 'true'}), patch('open_webui.utils.classhub._quota_call', new_callable=AsyncMock) as quota:
            asyncio.run(verify())

if __name__ == '__main__':
    unittest.main()
