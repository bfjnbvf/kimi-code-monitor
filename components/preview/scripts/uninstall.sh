#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/Applications/Kimi Code.app"
if [[ "${1:-}" == "--app" && -n "${2:-}" ]]; then
  APP_DIR="$2"
elif [[ ! -d "$APP_DIR" && -d "$HOME/Applications/Kimi Code.app" ]]; then
  APP_DIR="$HOME/Applications/Kimi Code.app"
fi

DESKTOP_DIST="$APP_DIR/Contents/Resources/desktop-dist"
INDEX_HTML="$DESKTOP_DIST/index.html"
TARGET_DIR="$DESKTOP_DIST/kfp"

if [[ -f "$INDEX_HTML" ]]; then
  perl -0pi -e 's#\s*<script src="/kfp/kfp\.js[^"]*"></script>##g' "$INDEX_HTML"
  echo "已移除预览脚本引用"
fi

if [[ -d "$TARGET_DIR" ]]; then
  rm -rf "$TARGET_DIR"
  echo "已删除补丁目录：$TARGET_DIR"
fi

echo "还原完成，请重载客户端。"
