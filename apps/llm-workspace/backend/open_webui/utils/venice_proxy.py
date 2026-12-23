"""A private, application-only Mihomo instance for Venice API requests."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shutil
import socket
import uuid
from urllib.parse import urlsplit

import yaml


CLASH_HOME = Path.home() / 'Library/Application Support/io.github.clash-verge-rev.clash-verge-rev'
CLASH_PROFILE = CLASH_HOME / 'clash-verge.yaml'
CLASH_BINARY = Path('/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo')
GROUP_NAME = '__LLM_Workspace_Proxy__'


class ProxyUnavailable(RuntimeError):
    pass


def is_venice_request(url):
    try:
        parsed = urlsplit(url)
        return (
            parsed.scheme == 'https' and parsed.hostname == 'api.venice.ai'
            and parsed.port in (None, 443) and not parsed.username and not parsed.password
            and (parsed.path == '/api/v1' or parsed.path.startswith('/api/v1/'))
            and not parsed.fragment
        )
    except (TypeError, ValueError):
        return False


class ProxyManager:
    def __init__(self, root, source_profile=CLASH_PROFILE, source_binary=CLASH_BINARY):
        self.root = Path(root)
        self.source_profile = Path(source_profile)
        self.source_binary = Path(source_binary)
        self.process = None
        self.port = None
        self.runtime_path = None
        self.lock = asyncio.Lock()

    def _prepare_dir(self):
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.root, 0o700)

    def _write_private(self, path, data):
        self._prepare_dir()
        temporary = self.root / ('.' + uuid.uuid4().hex + '.tmp')
        try:
            with os.fdopen(os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as stream:
                stream.write(data)
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)

    def _settings(self):
        try:
            value = json.loads((self.root / 'settings.json').read_text(encoding='utf-8'))
            if not isinstance(value, dict) or type(value.get('enabled')) is not bool:
                raise ValueError
            return {'enabled': value['enabled'], 'selected': value.get('selected', '')}
        except FileNotFoundError:
            return {'enabled': False, 'selected': ''}
        except (ValueError, OSError):
            # A damaged configuration must never silently bypass an enabled proxy.
            raise ProxyUnavailable('代理配置无法读取，请重新导入节点。')

    def _nodes(self):
        try:
            path = self.root / 'nodes.yaml'
            if path.stat().st_size > 10_000_000:
                raise ValueError
            nodes = yaml.safe_load(path.read_text(encoding='utf-8'))
            if not isinstance(nodes, list) or len(nodes) > 5000:
                raise ValueError
            return nodes
        except FileNotFoundError:
            return []
        except (OSError, yaml.YAMLError, ValueError):
            raise ProxyUnavailable('节点配置无法读取，请重新导入节点。')

    def _status(self):
        settings = self._settings()
        nodes = self._nodes()
        return {
            **settings,
            'running': bool(self.process and self.process.returncode is None),
            'nodes': [node['name'] for node in nodes],
            'imported': bool(nodes),
        }

    async def status(self):
        async with self.lock:
            return self._status()

    async def import_clash(self):
        async with self.lock:
            if self._settings()['enabled']:
                raise ValueError('请先关闭网站代理，再重新导入节点。')
            try:
                if self.source_profile.stat().st_size > 10_000_000:
                    raise ValueError('Clash 配置文件过大。')
                profile = yaml.safe_load(self.source_profile.read_text(encoding='utf-8'))
                nodes = profile.get('proxies') if isinstance(profile, dict) else None
                if not isinstance(nodes, list) or not 1 <= len(nodes) <= 5000:
                    raise ValueError('没有在 Clash 当前配置中找到可用节点。')
                names = set()
                for node in nodes:
                    if not isinstance(node, dict):
                        raise ValueError('Clash 节点格式无效。')
                    name = node.get('name')
                    if (not isinstance(name, str) or not name.strip() or len(name) > 256
                            or any(c in name for c in '\r\n') or name in names
                            or name in (GROUP_NAME, 'DIRECT', 'REJECT', 'PASS')):
                        raise ValueError('Clash 节点名称无效或重复。')
                    names.add(name)
                if not self.source_binary.is_file() or not os.access(self.source_binary, os.X_OK):
                    raise ValueError('未找到 Clash 的代理内核。')
                self._prepare_dir()
                temporary = self.root / ('.' + uuid.uuid4().hex + '.tmp')
                try:
                    shutil.copyfile(self.source_binary, temporary)
                    os.chmod(temporary, 0o700)
                    os.replace(temporary, self.root / 'mihomo')
                finally:
                    temporary.unlink(missing_ok=True)
                self._write_private(self.root / 'nodes.yaml', yaml.safe_dump(
                    nodes, allow_unicode=True, sort_keys=False,
                ).encode('utf-8'))
                previous = self._settings().get('selected')
                selected = previous if previous in names else nodes[0]['name']
                self._write_settings(False, selected)
                return self._status()
            except FileNotFoundError as error:
                raise ValueError('未找到本机 Clash 配置，请先在 Clash 中添加节点。') from error
            except yaml.YAMLError as error:
                raise ValueError('Clash 配置格式无效。') from error

    def _write_settings(self, enabled, selected):
        self._write_private(
            self.root / 'settings.json',
            json.dumps({'enabled': enabled, 'selected': selected}, ensure_ascii=False).encode('utf-8'),
        )

    async def _start(self, selected, nodes):
        binary = self.root / 'mihomo'
        if not binary.is_file() or not os.access(binary, os.X_OK):
            raise ProxyUnavailable('代理内核不可用，请重新导入 Clash 配置。')
        if selected not in {node['name'] for node in nodes}:
            raise ProxyUnavailable('所选节点不存在，请重新选择。')
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        runtime = self.root / ('runtime-' + uuid.uuid4().hex + '.yaml')
        config = {
            'mixed-port': port, 'bind-address': '127.0.0.1', 'allow-lan': False,
            'mode': 'rule', 'log-level': 'silent', 'ipv6': True,
            'tun': {'enable': False}, 'dns': {'enable': False},
            'profile': {'store-selected': False}, 'proxies': nodes,
            'proxy-groups': [{'name': GROUP_NAME, 'type': 'select', 'proxies': [selected]}],
            'rules': ['MATCH,' + GROUP_NAME],
        }
        self._write_private(runtime, yaml.safe_dump(config, allow_unicode=True, sort_keys=False).encode('utf-8'))
        process = None
        try:
            process = await asyncio.create_subprocess_exec(
                str(binary), '-d', str(self.root), '-f', str(runtime),
                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            for _ in range(80):
                if process.returncode is not None:
                    break
                try:
                    _, writer = await asyncio.open_connection('127.0.0.1', port)
                    writer.close()
                    await writer.wait_closed()
                    return process, port, runtime
                except OSError:
                    await asyncio.sleep(0.1)
            raise ProxyUnavailable('代理内核启动失败，请检查 Clash 节点配置。')
        except (OSError, ProxyUnavailable) as error:
            if process is not None:
                await self._stop(process, runtime)
            else:
                runtime.unlink(missing_ok=True)
            raise ProxyUnavailable('代理内核启动失败，请检查 Clash 节点配置。') from error

    @staticmethod
    async def _stop(process, runtime):
        if process and process.returncode is None:
            try:
                process.terminate()
                await asyncio.wait_for(process.wait(), timeout=3)
            except ProcessLookupError:
                pass
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()
        if runtime:
            runtime.unlink(missing_ok=True)

    async def configure(self, enabled, selected):
        async with self.lock:
            if not enabled:
                previous = self._settings().get('selected', '')
                self._write_settings(False, previous)
                await self._stop(self.process, self.runtime_path)
                self.process, self.port, self.runtime_path = None, None, None
                return self._status()
            nodes = self._nodes()
            if selected not in {node['name'] for node in nodes}:
                raise ValueError('请选择已导入的代理节点。')
            process, port, runtime = await self._start(selected, nodes)
            try:
                self._write_settings(True, selected)
            except Exception:
                await self._stop(process, runtime)
                raise
            old_process, old_runtime = self.process, self.runtime_path
            self.process, self.port, self.runtime_path = process, port, runtime
            await self._stop(old_process, old_runtime)
            return self._status()

    async def get_proxy(self):
        async with self.lock:
            settings = self._settings()
            if not settings['enabled']:
                return None
            if self.process is None or self.process.returncode is not None:
                self.process, self.port, self.runtime_path = await self._start(settings['selected'], self._nodes())
            return f'http://127.0.0.1:{self.port}'

    async def close(self):
        async with self.lock:
            await self._stop(self.process, self.runtime_path)
            self.process, self.port, self.runtime_path = None, None, None


_manager = None


def get_proxy_manager():
    global _manager
    if _manager is None:
        from open_webui.env import DATA_DIR
        _manager = ProxyManager(Path(DATA_DIR) / 'venice-proxy')
    return _manager


async def proxy_for_venice(url):
    return await get_proxy_manager().get_proxy() if is_venice_request(url) else None


async def proxy_for_openai_or_venice(url):
    """Route official OpenAI through the existing proxy only when explicitly enabled."""
    try:
        parsed = urlsplit(url)
        is_openai = (parsed.scheme == 'https' and parsed.hostname == 'api.openai.com'
                     and parsed.port in (None, 443) and not parsed.username and not parsed.password
                     and (parsed.path == '/v1' or parsed.path.startswith('/v1/'))
                     and not parsed.fragment)
    except (TypeError, ValueError):
        is_openai = False
    if is_openai and os.getenv('LLM_WORKSPACE_OPENAI_USE_VENICE_PROXY', '').lower() == 'true':
        return await get_proxy_manager().get_proxy()
    return await proxy_for_venice(url)
