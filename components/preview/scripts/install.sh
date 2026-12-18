#!/usr/bin/env bash
# 已隔离的旧版独立安装脚本：不再执行任何安装或页面改写。
# 旧实现依赖 macOS 固定路径、perl 正则原地改写，且不具备快照回滚能力。
# 请统一使用组件适配器（源码与打包目录均可直接运行）：
#   node components/preview/adapter.mjs install [--app <客户端目录>]
# 或通过组件执行器：
#   node skill/scripts/kcmctl.mjs install preview [--app <客户端目录>]
set -euo pipefail

echo "已停用：preview/scripts/install.sh 是旧版独立安装脚本，存在非原子写入与备份残留问题，已隔离禁用。" >&2
echo "请改用组件适配器：node components/preview/adapter.mjs install [--app <客户端目录>]" >&2
exit 1
