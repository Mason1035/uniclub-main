"""Start the adapted workspace on loopback; never import the archive's data/keys."""
import json
import os
from pathlib import Path
import sys

from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))

from open_webui.utils.classhub import OPENAI_BASE_URL, OPENAI_MODEL_IDS

SITE = ROOT.parents[1]
settings = dotenv_values(SITE / 'uniclub-backend' / '.env')
settings.update(os.environ)
secret = settings.get('LLM_GATEWAY_SECRET', '')
if len(secret) < 32:
    raise SystemExit('请先在班级网站后端配置 LLM_GATEWAY_SECRET（至少32字符）。')
data = Path(settings.get('LLM_DATA_DIR') or ROOT / 'data').resolve()
data.mkdir(mode=0o700, parents=True, exist_ok=True)
static_dir = data / 'static'
static_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
os.environ.update({
    'CLASSHUB_MODE': 'true', 'LLM_GATEWAY_SECRET': secret,
    'CLASSHUB_QUOTA_URL': settings.get('LLM_QUOTA_URL') or f"http://127.0.0.1:{settings.get('PORT', '5050')}/api/llm/quota",
    'WEBUI_SECRET_KEY': settings.get('LLM_SESSION_SECRET') or secret,
    'DATA_DIR': str(data), 'STATIC_DIR': str(static_dir), 'FRONTEND_BUILD_DIR': str(ROOT / 'build'),
    'ENV': 'prod', 'USE_SLIM_DOCKER': 'true', 'OFFLINE_MODE': 'true',
    'WEBUI_AUTH': 'true', 'ENABLE_SIGNUP': 'false', 'ENABLE_LOGIN_FORM': 'false',
    'WEBUI_URL': settings.get('LLM_PUBLIC_URL', 'http://localhost:8081/LLM'),
    'ENABLE_OLLAMA_API': 'false', 'ENABLE_OPENAI_API': 'true',
    'ENABLE_DIRECT_CONNECTIONS': 'false', 'ENABLE_DIRECT_INTEGRATIONS': 'false',
    'BYPASS_MODEL_ACCESS_CONTROL': 'true',
    'ENABLE_API_KEYS': 'false', 'ENABLE_TOOL_SERVERS': 'false',
    'ENABLE_FUNCTIONS': 'false', 'ENABLE_PLUGINS': 'false',
    'ENABLE_ADMIN_CHAT_ACCESS': 'false', 'ENABLE_ADMIN_EXPORT': 'false',
    'ENABLE_WEBSOCKET_SUPPORT': 'false', 'ENABLE_VERSION_UPDATE_CHECK': 'false',
    'DEFAULT_LOCALE': 'zh-CN', 'DEFAULT_MODELS': 'deepseek-v4-1-flash-1017-uncensored',
    'TASK_MODEL_EXTERNAL': 'deepseek-v4-1-flash-1017-uncensored',
    'OPENAI_API_BASE_URLS': f'https://api.venice.ai/api/v1;{OPENAI_BASE_URL}',
    'OPENAI_API_KEYS': f"{settings.get('LLM_VENICE_API_KEY', '')};{settings.get('LLM_OPENAI_API_KEY', '')}",
    'OPENAI_API_CONFIGS': json.dumps({
        '0': {'enable': True, 'provider': 'venice', 'model_ids': ['deepseek-v4-1-flash-1017-uncensored']},
        '1': {'enable': True, 'provider': 'openai', 'api_type': 'responses', 'model_ids': OPENAI_MODEL_IDS},
    }),
    'ENABLE_IMAGE_GENERATION': 'true', 'IMAGE_GENERATION_ENGINE': 'openai',
    'IMAGE_GENERATION_MODEL': 'gpt-image-2.6-sunburst', 'IMAGE_SIZE': '1024x1024',
    'IMAGES_OPENAI_API_BASE_URL': 'https://api.openai.com/v1',
    'IMAGES_OPENAI_API_KEY': settings.get('LLM_OPENAI_API_KEY', ''),
    'ENABLE_IMAGE_PROMPT_GENERATION': 'false',
    'ENABLE_PERSISTENT_CONFIG': 'true', 'SCARF_NO_ANALYTICS': 'true',
    'LLM_WORKSPACE_OPENAI_USE_VENICE_PROXY': 'true',
    'DO_NOT_TRACK': 'true', 'ANONYMIZED_TELEMETRY': 'false',
    'RAG_EMBEDDING_MODEL_AUTO_UPDATE': 'false', 'RAG_RERANKING_MODEL_AUTO_UPDATE': 'false',
    'WHISPER_MODEL_AUTO_UPDATE': 'false', 'RAG_EMBEDDING_ENGINE': 'openai',
    'AIOHTTP_CLIENT_ASYNC_DNS_RESOLVER': 'false', 'GLOBAL_LOG_LEVEL': 'WARNING',
    'CORS_ALLOW_ORIGIN': settings.get('LLM_ORIGIN', 'http://localhost:8081'),
})
for name in ('WEBUI_ADMIN_EMAIL', 'WEBUI_ADMIN_PASSWORD', 'WEBUI_AUTH_TRUSTED_EMAIL_HEADER', 'WEBUI_AUTH_TRUSTED_ROLE_HEADER'):
    os.environ.pop(name, None)
if __name__ == '__main__':
    import uvicorn
    uvicorn.run('open_webui.main:app', host='127.0.0.1', port=int(settings.get('LLM_PORT', 8090)), proxy_headers=False, log_level='warning')
