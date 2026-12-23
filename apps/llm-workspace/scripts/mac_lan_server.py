"""Run the bundled application only after a local administrator exists."""
from __future__ import annotations

from contextlib import asynccontextmanager
import os
from pathlib import Path
import socket
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
sys.path.insert(0, str(ROOT / "scripts"))

from mac_lan_start import has_admin  # noqa: E402
from open_webui.main import app  # noqa: E402
import uvicorn  # noqa: E402

original_lifespan = app.router.lifespan_context


@asynccontextmanager
async def require_admin(application):
    async with original_lifespan(application):
        if not has_admin(ROOT / "data" / "webui.db"):
            raise RuntimeError("管理员账号未成功创建，网站未对局域网开放。请重新启动。")
        os.environ.pop("WEBUI_ADMIN_PASSWORD", None)
        yield


app.router.lifespan_context = require_admin


def main() -> None:
    addresses = os.environ["LLM_WORKSPACE_BIND_ADDRESSES"].split(",")
    port = int(os.environ["LLM_WORKSPACE_PORT"])
    sockets = []
    try:
        for address in addresses:
            listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                listener.bind((address, port))
                listener.listen(128)
                listener.setblocking(False)
            except OSError:
                listener.close()
                raise
            sockets.append(listener)
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", proxy_headers=False))
        server.run(sockets=sockets)
    finally:
        for listener in sockets:
            listener.close()


if __name__ == "__main__":
    main()
