#!/bin/bash
# 打包全部发行资产（Web / 桌面补丁 / CLI HUD / 技能 + 组件 + 完整 SHA256SUMS）。
# 跨平台实现见 scripts/lib/pack-release.mjs。
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/lib/pack-release.mjs "$@"
