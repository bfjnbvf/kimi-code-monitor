#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/Applications/Kimi Code.app"
if [[ "${1:-}" == "--app" && -n "${2:-}" ]]; then
  APP_DIR="$2"
elif [[ ! -d "$APP_DIR" && -d "$HOME/Applications/Kimi Code.app" ]]; then
  APP_DIR="$HOME/Applications/Kimi Code.app"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$SCRIPT_DIR/dist/kfp.js" || -f "$SCRIPT_DIR/kfp.js" ]]; then
  ROOT_DIR="$SCRIPT_DIR"
else
  ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
fi
if [[ -f "$ROOT_DIR/dist/kfp.js" ]]; then
  DIST_JS="$ROOT_DIR/dist/kfp.js"
  WASM_SRC="$ROOT_DIR/node_modules/docxodus/dist/wasm"
else
  DIST_JS="$ROOT_DIR/kfp.js"
  WASM_SRC="$ROOT_DIR/wasm"
fi
DESKTOP_DIST="$APP_DIR/Contents/Resources/desktop-dist"
INDEX_HTML="$DESKTOP_DIST/index.html"
BACKUP_HTML="$DESKTOP_DIST/index.html.bak-kfp"
TARGET_DIR="$DESKTOP_DIST/kfp"

if [[ ! -f "$DIST_JS" ]]; then
  echo "未找到 kfp.js，请先运行 npm run build" >&2
  exit 1
fi
if [[ ! -f "$INDEX_HTML" ]]; then
  echo "未找到客户端页面文件：$INDEX_HTML" >&2
  exit 1
fi
if [[ ! -w "$INDEX_HTML" ]]; then
  echo "客户端目录不可写，请检查权限：$INDEX_HTML" >&2
  exit 1
fi

if [[ ! -f "$BACKUP_HTML" ]]; then
  cp "$INDEX_HTML" "$BACKUP_HTML"
  echo "已备份原始页面：$BACKUP_HTML"
fi

mkdir -p "$TARGET_DIR"
cp "$DIST_JS" "$TARGET_DIR/kfp.js"
if [[ -d "$WASM_SRC" ]]; then
  rm -rf "$TARGET_DIR/wasm"
  cp -R "$WASM_SRC" "$TARGET_DIR/wasm"
  echo "已部署 Docxodus WASM 资源"
fi
printf '0.4.2\n' > "$TARGET_DIR/VERSION"

HASH="$(shasum -a 256 "$DIST_JS" | cut -c1-8)"
perl -0pi -e 's#\s*<script src="/kfp/kfp\.js[^"]*"></script>##g' "$INDEX_HTML"
perl -0pi -e "s#</head>#    <script src=\"/kfp/kfp.js?v=$HASH\"></script></head>#" "$INDEX_HTML"
echo "已注入预览脚本引用（v=${HASH}）"

echo "安装完成：$TARGET_DIR/kfp.js"
echo "请在 Kimi Code 客户端按 Cmd+R（macOS）或 Ctrl+R（Windows）重载后查看。"
