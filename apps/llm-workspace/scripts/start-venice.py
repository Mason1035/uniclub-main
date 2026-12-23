"""Start this local Open WebUI checkout using a Venice API key."""
from __future__ import annotations

import base64
import getpass
import os
from pathlib import Path
import secrets
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MODEL = "deepseek-v4-1-flash-1017-uncensored"


def load_key() -> str:
    key = os.environ.get("VENICE_API_KEY", "").strip()
    helper = ROOT.parent / "venice-chat" / "keychain-helper"
    if not key and sys.platform == "darwin" and helper.is_file():
        result = subprocess.run(
            [str(helper), "get"], capture_output=True, timeout=30, check=False
        )
        if result.returncode == 0:
            key = base64.b64decode(result.stdout.strip(), validate=True).decode().strip()
    if not key:
        if not sys.stdin.isatty():
            raise RuntimeError("请在终端启动并输入 Venice API Key，或设置 VENICE_API_KEY。")
        key = getpass.getpass("Venice API Key（输入不显示）: ").strip()
    if not key or len(key) > 2048 or "\r" in key or "\n" in key:
        raise RuntimeError("API Key 格式无效。")
    return key


def main() -> None:
    python = ROOT / ".venv" / "bin" / "python"
    if not python.is_file():
        raise RuntimeError("请先安装项目的 Python 依赖。")
    if not (ROOT / "build" / "index.html").is_file():
        raise RuntimeError("前端尚未构建，请先运行 npm run build。")
    key = load_key()
    data = ROOT / ".venice-data"
    data.mkdir(mode=0o700, exist_ok=True)
    secret_file = data / "session-secret"
    try:
        with open(secret_file, "x", opener=lambda name, flags: os.open(name, flags, 0o600)) as stream:
            stream.write(secrets.token_urlsafe(48))
    except FileExistsError:
        pass

    env = dict(os.environ)
    env.update({
        "ENV": "prod",
        "USE_SLIM_DOCKER": "true",
        "DATA_DIR": str(data),
        "FRONTEND_BUILD_DIR": str(ROOT / "build"),
        "PYTHONPATH": str(ROOT / "backend"),
        "WEBUI_SECRET_KEY": secret_file.read_text().strip(),
        "WEBUI_AUTH": "true",
        "WEBUI_NAME": "LLM Workspace",
        "ENABLE_OLLAMA_API": "false",
        "ENABLE_OPENAI_API": "true",
        "OPENAI_API_BASE_URL": "https://api.venice.ai/api/v1",
        "OPENAI_API_BASE_URLS": "https://api.venice.ai/api/v1",
        "OPENAI_API_KEY": key,
        "OPENAI_API_KEYS": key,
        "OPENAI_API_CONFIGS": '{"0":{"enable":true,"tags":["Venice"],"provider":"venice"}}',
        "DEFAULT_MODELS": DEFAULT_MODEL,
        # Native title/follow-up tasks must never trigger a second image generation.
        "TASK_MODEL_EXTERNAL": DEFAULT_MODEL,
        "MODELS_CACHE_TTL": "300",
        "DEFAULT_LOCALE": "zh-CN",
        # Global settings stay in memory; user accounts and conversations remain persistent.
        "ENABLE_PERSISTENT_CONFIG": "false",
        "OFFLINE_MODE": "true",
        "RAG_EMBEDDING_ENGINE": "openai",
        "RAG_EMBEDDING_MODEL_AUTO_UPDATE": "false",
        "RAG_RERANKING_MODEL_AUTO_UPDATE": "false",
        "WHISPER_MODEL_AUTO_UPDATE": "false",
        "SCARF_NO_ANALYTICS": "true",
        "DO_NOT_TRACK": "true",
        "ANONYMIZED_TELEMETRY": "false",
        "WEBUI_URL": "http://127.0.0.1:8080",
        "CORS_ALLOW_ORIGIN": "http://127.0.0.1:8080;http://localhost:8080",
        "AIOHTTP_CLIENT_ASYNC_DNS_RESOLVER": "false",
    })
    env.pop("VENICE_API_KEY", None)
    os.chdir(ROOT / "backend")
    print("LLM Workspace · Venice: http://127.0.0.1:8080", flush=True)
    print("首次打开请创建本机管理员账户，Venice 连接已配置。", flush=True)
    os.execve(str(python), [str(python), "-m", "uvicorn", "open_webui.main:app",
                           "--host", "127.0.0.1", "--port", "8080"], env)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
