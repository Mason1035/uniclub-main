#!/bin/bash
cd "$(dirname "$0")" || exit 1
if [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" != "1" ]; then
    echo "此安装包适用于 Apple 芯片的 Mac（M1/M2/M3/M4 等）。"
    exit 1
fi
exec ./runtime/bin/python3.12 -I ./scripts/mac_lan_start.py
