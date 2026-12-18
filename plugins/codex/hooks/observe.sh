#!/bin/sh
# Codex 钩子轻量入口：递归防护 + 检测真实 python3（避免在未装 Xcode CLT 的 macOS 触发弹窗）

if [ "${YSK_OBSERVER:-}" = "1" ]; then
  printf '{}\n'
  exit 0
fi

MODE="${1:-}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"

# 查找真正可用的 python3；遇到 macOS /usr/bin/python3 占位程序时先用 xcode-select 确认
find_python3() {
  py="$(command -v python3 2>/dev/null || true)"
  if [ -z "$py" ]; then
    return 1
  fi
  if [ "$py" = "/usr/bin/python3" ]; then
    if ! xcode-select -p >/dev/null 2>&1; then
      return 1
    fi
  fi
  [ -x "$py" ] || return 1
  printf '%s' "$py"
}

PYTHON_BIN="$(find_python3 || true)"
if [ -z "$PYTHON_BIN" ]; then
  if [ "$MODE" = "user-prompt-submit" ]; then
    RAW="$(cat)"
    if printf '%s' "$RAW" | grep -Eq '"prompt"[[:space:]]*:[[:space:]]*"[[:space:]]*ysk([[:space:]]+(on|off|status|check|memory|forget|[0-6]|shortcuts)([^"\\])*)?[[:space:]]*"'; then
      printf '{"continue":false,"systemMessage":"You Should Know（Codex）缺少必需依赖 python3，请先安装 Python 3（例如 xcode-select --install 或 brew install python3）。普通对话不受影响。"}\n'
      exit 0
    fi
  fi
  printf '{}\n'
  exit 0
fi

exec "$PYTHON_BIN" "$SCRIPT_DIR/observe.py" "$@"
