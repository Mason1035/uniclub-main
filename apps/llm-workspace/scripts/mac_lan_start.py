"""Start the portable Mac mini bundle on localhost and active LAN interfaces."""
from __future__ import annotations

import getpass
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MODEL = "deepseek-v4-1-flash-1017-uncensored"
PRIVATE_NETWORKS = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def lan_addresses() -> list[str]:
    """Use active Ethernet/Wi-Fi interfaces, never VPN or wildcard interfaces."""
    interfaces = subprocess.run(
        ["/sbin/ifconfig", "-l"], capture_output=True, text=True, check=True
    ).stdout.split()
    addresses = []
    for interface in interfaces:
        if not re.fullmatch(r"en\d+", interface):
            continue
        result = subprocess.run(
            ["/sbin/ifconfig", interface], capture_output=True, text=True, check=False
        )
        if result.returncode or not re.search(r"^\s*status: active\s*$", result.stdout, re.M):
            continue
        for address in re.findall(r"^\s*inet (\d+\.\d+\.\d+\.\d+)", result.stdout, re.M):
            if any(ipaddress.ip_address(address) in network for network in PRIVATE_NETWORKS):
                if address not in addresses:
                    addresses.append(address)
    return addresses


def has_admin(database: Path) -> bool:
    if not database.exists():
        return False
    try:
        connection = sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True)
        try:
            return bool(connection.execute('SELECT 1 FROM "user" WHERE role = ? LIMIT 1', ("admin",)).fetchone())
        finally:
            connection.close()
    except sqlite3.OperationalError as error:
        if "no such table" in str(error):
            return False
        raise RuntimeError("无法读取网站账户数据库，请检查 data 目录。") from error


def initial_admin() -> tuple[str, str]:
    print("首次启动：请为这个网站创建管理员账号。")
    print("账号只需设置一次，其他设备使用该账号登录。")
    while True:
        email = input("管理员邮箱（用于登录，不发送邮件）: ").strip()
        if re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
            break
        print("请输入有效的邮箱格式。")
    while True:
        password = getpass.getpass("设置登录密码（至少 8 位，输入时不显示）: ")
        if len(password) < 8 or len(password.encode("utf-8")) > 72:
            print("密码至少 8 位，UTF-8 编码不能超过 72 字节。")
        elif password != getpass.getpass("再次输入密码: "):
            print("两次密码不一致，请重新输入。")
        else:
            return email, password


def main() -> int:
    os.umask(0o077)
    data = ROOT / "data"
    data.mkdir(mode=0o700, exist_ok=True)
    key = (data / "venice-api-key.txt").read_text(encoding="utf-8").strip()
    if not key or len(key) > 2048 or "\n" in key or "\r" in key:
        raise RuntimeError("Venice API Key 无效，请检查 data/venice-api-key.txt。")
    secret_file = data / "session-secret"
    try:
        with os.fdopen(os.open(secret_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as stream:
            stream.write(secrets.token_urlsafe(48))
    except FileExistsError:
        pass

    admin = None if has_admin(data / "webui.db") else initial_admin()
    addresses = lan_addresses()
    port = int(os.environ.get("LLM_WORKSPACE_PORT", "8080"))
    hosts = ["127.0.0.1", *addresses]
    origin_hosts = [*hosts, "localhost"]
    env = dict(os.environ)
    env.update({
        "ENV": "prod", "USE_SLIM_DOCKER": "true",
        "DATA_DIR": str(data), "FRONTEND_BUILD_DIR": str(ROOT / "build"),
        "WEBUI_SECRET_KEY": secret_file.read_text(encoding="utf-8").strip(),
        "WEBUI_AUTH": "true", "WEBUI_NAME": "LLM Workspace", "ENABLE_SIGNUP": "false",
        "ENABLE_OLLAMA_API": "false", "ENABLE_OPENAI_API": "true",
        "OPENAI_API_BASE_URL": "https://api.venice.ai/api/v1",
        "OPENAI_API_BASE_URLS": "https://api.venice.ai/api/v1",
        "OPENAI_API_KEY": key, "OPENAI_API_KEYS": key,
        "OPENAI_API_CONFIGS": '{"0":{"enable":true,"tags":["Venice"],"provider":"venice"}}',
        "DEFAULT_MODELS": DEFAULT_MODEL, "TASK_MODEL_EXTERNAL": DEFAULT_MODEL,
        "MODELS_CACHE_TTL": "300", "DEFAULT_LOCALE": "zh-CN",
        "ENABLE_PERSISTENT_CONFIG": "false", "OFFLINE_MODE": "true",
        "RAG_EMBEDDING_ENGINE": "openai", "RAG_EMBEDDING_MODEL_AUTO_UPDATE": "false",
        "RAG_RERANKING_MODEL_AUTO_UPDATE": "false", "WHISPER_MODEL_AUTO_UPDATE": "false",
        "SCARF_NO_ANALYTICS": "true", "DO_NOT_TRACK": "true", "ANONYMIZED_TELEMETRY": "false",
        "GLOBAL_LOG_LEVEL": "WARNING",
        "WEBUI_URL": f"http://{addresses[0] if addresses else '127.0.0.1'}:{port}",
        "CORS_ALLOW_ORIGIN": ";".join(f"http://{host}:{port}" for host in origin_hosts),
        "AIOHTTP_CLIENT_ASYNC_DNS_RESOLVER": "false",
        "LLM_WORKSPACE_BIND_ADDRESSES": ",".join(hosts), "LLM_WORKSPACE_PORT": str(port),
    })
    # OpenAI is optional; Venice remains available if no OpenAI key is configured.
    openai_key_file = data / "openai-api-key.txt"
    if openai_key_file.exists():
        openai_key = openai_key_file.read_text(encoding="utf-8").strip()
        if not openai_key or len(openai_key) > 2048 or "\n" in openai_key or "\r" in openai_key or ";" in openai_key:
            raise RuntimeError("OpenAI API Key 无效，请重新运行 OpenAI 密钥设置。")
        env.update({
            "OPENAI_API_BASE_URLS": "https://api.venice.ai/api/v1;https://api.openai.com/v1",
            "OPENAI_API_KEYS": f"{key};{openai_key}",
            "OPENAI_API_CONFIGS": json.dumps({
                "0": {"enable": True, "tags": ["Venice"], "provider": "venice"},
                "1": {"enable": True, "tags": ["OpenAI"], "provider": "openai", "api_type": "responses",
                      "model_ids": ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna",
                                    "gpt-image-2.6-sunburst (OpenAI)"]},
            }),
            "ENABLE_IMAGE_GENERATION": "true", "IMAGE_GENERATION_ENGINE": "openai",
            "IMAGE_GENERATION_MODEL": "gpt-image-2.6-sunburst", "IMAGE_SIZE": "1024x1024",
            "IMAGES_OPENAI_API_BASE_URL": "https://api.openai.com/v1", "IMAGES_OPENAI_API_KEY": openai_key,
            "ENABLE_IMAGE_PROMPT_GENERATION": "false",
            "LLM_WORKSPACE_OPENAI_USE_VENICE_PROXY": "true",
        })
    # Do not inherit an unrelated Python environment or initial-admin override.
    for name in ("PYTHONPATH", "PYTHONHOME", "VENICE_API_KEY", "WEBUI_ADMIN_EMAIL", "WEBUI_ADMIN_PASSWORD"):
        env.pop(name, None)
    if admin:
        env.update({"WEBUI_ADMIN_EMAIL": admin[0], "WEBUI_ADMIN_PASSWORD": admin[1], "WEBUI_ADMIN_NAME": "管理员"})

    print("\n正在启动 LLM Workspace，请保持此终端窗口打开。", flush=True)
    print(f"Mac mini 本机访问：http://127.0.0.1:{port}", flush=True)
    for address in addresses:
        print(f"局域网其他设备访问：http://{address}:{port}", flush=True)
    if not addresses:
        print("未检测到 Wi-Fi 或有线局域网地址；连接网络后请重新启动。", flush=True)
    print("按 Control+C 停止服务。\n", flush=True)

    process = subprocess.Popen(
        [str(ROOT / "runtime" / "bin" / "python3.12"), "-I", str(ROOT / "scripts" / "mac_lan_server.py")],
        cwd=str(ROOT / "backend"), env=env,
    )
    # Avoid keeping the initial password in the launcher environment after it has been passed on.
    env.pop("WEBUI_ADMIN_PASSWORD", None)
    try:
        for _ in range(180):
            if process.poll() is not None:
                return process.returncode or 0
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as response:
                    if response.status == 200:
                        print("\n网站已就绪。", flush=True)
                        for address in addresses:
                            print(f"局域网其他设备访问：http://{address}:{port}", flush=True)
                        print("请保持终端窗口打开。", flush=True)
                        webbrowser.open(f"http://127.0.0.1:{port}")
                        break
            except (OSError, urllib.error.URLError):
                time.sleep(1)
        return process.wait()
    except KeyboardInterrupt:
        process.terminate()
        try:
            process.wait(timeout=12)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        print(f"启动失败：{error}", file=sys.stderr)
        raise SystemExit(1)
