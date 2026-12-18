#!/bin/bash
# Web 扩展发行包（独立资产）：跨平台实现见 scripts/pack-web.mjs。
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/pack-web.mjs "$@"
