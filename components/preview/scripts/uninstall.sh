#!/usr/bin/env bash
# 已隔离的旧版独立卸载脚本：不再执行任何删除或页面改写。
# 旧实现不会清理 index.html.bak-kfp，也无法区分其他组件注入与客户端升级后的新页面。
# 请统一使用组件适配器（源码与打包目录均可直接运行）：
#   node components/preview/adapter.mjs uninstall [--app <客户端目录>]
# 或通过组件执行器：
#   node skill/scripts/kcmctl.mjs uninstall preview [--app <客户端目录>]
set -euo pipefail

echo "已停用：preview/scripts/uninstall.sh 是旧版独立卸载脚本，会残留 index.html.bak-kfp，已隔离禁用。" >&2
echo "请改用组件适配器：node components/preview/adapter.mjs uninstall [--app <客户端目录>]" >&2
exit 1
