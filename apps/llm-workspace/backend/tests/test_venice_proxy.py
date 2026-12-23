import asyncio
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import yaml

from open_webui.utils.venice_proxy import ProxyManager, ProxyUnavailable, is_venice_request, proxy_for_openai_or_venice


class VeniceProxyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        root = Path(self.temporary.name)
        self.profile = root / 'clash.yaml'
        self.binary = root / 'mihomo'
        self.data = root / 'data'
        self.profile.write_text(yaml.safe_dump({'proxies': [
            {'name': '线路 A', 'type': 'ss', 'server': 'a.example', 'port': 443, 'password': 'private-secret'},
            {'name': '线路 B', 'type': 'vmess', 'server': 'b.example', 'port': 443, 'uuid': 'private-id'},
        ]}, allow_unicode=True), encoding='utf-8')
        self.binary.write_text('''#!/usr/bin/env python3
import re, socket, sys
from pathlib import Path
config = Path(sys.argv[sys.argv.index('-f') + 1]).read_text()
port = int(re.search(r'^mixed-port: (\\d+)$', config, re.M).group(1))
listener = socket.socket()
listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
listener.bind(('127.0.0.1', port))
listener.listen()
while True:
    connection, _ = listener.accept()
    connection.close()
''', encoding='utf-8')
        self.binary.chmod(0o700)
        self.manager = ProxyManager(self.data, self.profile, self.binary)

    async def asyncTearDown(self):
        await self.manager.close()
        self.temporary.cleanup()

    async def test_import_keeps_credentials_private_and_preserves_nodes(self):
        result = await self.manager.import_clash()
        self.assertEqual(result['nodes'], ['线路 A', '线路 B'])
        self.assertNotIn('private-secret', repr(result))
        self.assertNotIn('private-id', repr(result))
        self.assertEqual(stat.S_IMODE((self.data / 'nodes.yaml').stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.data.stat().st_mode), 0o700)

    async def test_selection_starts_and_restarts_proxy_without_direct_fallback(self):
        await self.manager.import_clash()
        self.profile.unlink()
        self.binary.unlink()
        status = await self.manager.configure(True, '线路 A')
        self.assertTrue(status['enabled'])
        self.assertTrue(status['running'])
        self.assertTrue((await self.manager.get_proxy()).startswith('http://127.0.0.1:'))
        old_process = self.manager.process
        await self.manager.configure(True, '线路 B')
        self.assertEqual((await self.manager.status())['selected'], '线路 B')
        self.assertIsNot(self.manager.process, old_process)
        await self.manager.close()
        self.assertTrue((await self.manager.get_proxy()).startswith('http://127.0.0.1:'))
        await self.manager.configure(False, '')
        self.assertIsNone(await self.manager.get_proxy())

    async def test_invalid_node_does_not_change_existing_configuration(self):
        await self.manager.import_clash()
        await self.manager.configure(True, '线路 A')
        old_process = self.manager.process
        with self.assertRaises(ValueError):
            await self.manager.configure(True, '不存在')
        self.assertIs(self.manager.process, old_process)
        self.assertEqual((await self.manager.status())['selected'], '线路 A')

    async def test_enabled_proxy_failure_does_not_return_direct_connection(self):
        await self.manager.import_clash()
        await self.manager.configure(True, '线路 A')
        await self.manager.close()
        (self.data / 'mihomo').unlink()
        with self.assertRaises(ProxyUnavailable):
            await self.manager.get_proxy()

    def test_only_exact_https_venice_api_origin_is_routed(self):
        self.assertTrue(is_venice_request('https://api.venice.ai/api/v1/models?type=all'))
        self.assertTrue(is_venice_request('https://api.venice.ai/api/v1/chat/completions'))
        for url in ('http://api.venice.ai/api/v1', 'https://api.venice.ai.evil.test/api/v1',
                    'https://api.venice.ai@evil.test/api/v1', 'https://api.venice.ai/other'):
            self.assertFalse(is_venice_request(url))

    async def test_openai_uses_enabled_proxy_and_honors_disabled_setting(self):
        manager = AsyncMock()
        with patch.dict(os.environ, {'LLM_WORKSPACE_OPENAI_USE_VENICE_PROXY': 'true'}), patch('open_webui.utils.venice_proxy.get_proxy_manager', return_value=manager):
            manager.get_proxy.return_value = 'http://127.0.0.1:12345'
            self.assertEqual(await proxy_for_openai_or_venice('https://api.openai.com/v1/responses'), 'http://127.0.0.1:12345')
            manager.get_proxy.return_value = None
            self.assertIsNone(await proxy_for_openai_or_venice('https://api.openai.com/v1/responses'))
            manager.get_proxy.side_effect = ProxyUnavailable('unavailable')
            with self.assertRaises(ProxyUnavailable):
                await proxy_for_openai_or_venice('https://api.openai.com/v1/responses')


if __name__ == '__main__':
    unittest.main()
