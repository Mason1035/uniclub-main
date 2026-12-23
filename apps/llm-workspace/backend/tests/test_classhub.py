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

if __name__ == '__main__':
    unittest.main()
