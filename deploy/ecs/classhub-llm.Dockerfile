FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim
COPY requirements.txt /tmp/classhub-requirements.txt
RUN UV_NO_CACHE=1 uv pip install --system --no-cache -r /tmp/classhub-requirements.txt
WORKDIR /srv/classhub/apps/llm-workspace
CMD ["python", "scripts/classhub_start.py"]
