"""Let the owner enter their OpenAI key locally without displaying it."""
from __future__ import annotations

import getpass
import os
from pathlib import Path
import sys


def main() -> int:
    root = Path(__file__).resolve().parents[1]
    key_file = root / "data" / "openai-api-key.txt"
    if key_file.exists():
        print("已经配置过 OpenAI 密钥。为避免覆盖现有密钥，未进行修改。")
        return 1
    print("请粘贴 OpenAI API Key 并按回车；输入时不会显示。")
    print("密钥将以仅当前 macOS 用户可读取的文件保存在本机工作台的 data 文件夹。")
    key = getpass.getpass("OpenAI API Key: ").strip()
    if not key.startswith("sk-") or len(key) > 2048 or any(c in key for c in "\r\n;"):
        print("密钥格式无效，未保存。")
        return 1
    os.umask(0o077)
    key_file.parent.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(key + "\n")
    except BaseException:
        key_file.unlink(missing_ok=True)
        raise
    print("已保存。请关闭当前工作台的启动窗口，再重新启动 LLM Workspace。")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, EOFError, KeyboardInterrupt):
        print("\n设置未完成。")
        sys.exit(1)
