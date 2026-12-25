#!/bin/bash
# CLI HUD 独立发行包兼容入口：统一委托纯 Node 打包脚本（版本读 components/cli/component.json）。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/pack-cli-hud.mjs" "$@"
