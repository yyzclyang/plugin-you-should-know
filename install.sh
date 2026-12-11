#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "当前版本仅支持 macOS（Darwin）。" >&2
  exit 1
fi

ARCH="$(uname -m)"
case "$ARCH" in
  arm64|aarch64) TARGET_ARCH="arm64" ;;
  x86_64) TARGET_ARCH="x64" ;;
  *)
    echo "暂不支持的架构：$ARCH" >&2
    exit 1
    ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$SCRIPT_DIR/build/plugins/darwin-$TARGET_ARCH"
YSK_BIN="$PKG_DIR/antigravity/runtime/ysk"

if [[ ! -x "$YSK_BIN" ]]; then
  echo "未找到已编译插件包（$PKG_DIR），请先运行：bun run build" >&2
  exit 1
fi

exec "$YSK_BIN" install "$PKG_DIR"
