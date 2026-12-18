#!/bin/bash
# 打包四个发行资产：Web 扩展 / 桌面客户端补丁 / CLI HUD / 运维技能
set -euo pipefail
# 脚本在 scripts/，工作目录回到仓库根：下面所有路径与产物都相对仓库根
cd "$(dirname "$0")/.."

# 三个主资产 + 技能包：各自独立脚本，互不依赖
bash scripts/pack-web.sh
node scripts/build-patch.mjs
bash scripts/pack-cli-hud.sh

# 技能包使用统一版本化文件名；版本号见包内 MAINTENANCE.md。
# 顶层带 kimi-code-monitor/ 目录：解压到 ~/.kimi-code/skills/ 即就位。
VERSION=$(node -e "console.log(JSON.parse(require('fs').readFileSync('manifest.json','utf8')).version)")
SKILL_OUT="kimi-code-monitor-skill-v${VERSION}.zip"
SKILL_STAGE="$(mktemp -d)"
cp -R skill "$SKILL_STAGE/kimi-code-monitor"
# 根目录与 scripts/ 的 run.cmd 都强制 CRLF：批处理在 LF 下解析有坑，不信任工作区行尾状态
node -e "const fs=require('fs');const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace(/\\r?\\n/g,'\\r\\n'))" "$SKILL_STAGE/kimi-code-monitor/scripts/run.cmd"
node -e "const fs=require('fs');const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace(/\\r?\\n/g,'\\r\\n'))" "$SKILL_STAGE/kimi-code-monitor/run.cmd"
# 技能脚本打成零依赖单文件：技能包不含 src/，脚本里对 ../../src/* 的导入
# 装到 ~/.kimi-code/skills/ 后会解析失败（曾导致「刷新余额」报模块不存在）
# 从仓库源码打包（不能打包暂存目录里的副本：脚本里的 ../../src/* 是相对
# 仓库根的，复制到暂存目录后解析不到），产物直接覆盖暂存目录里的同名文件
for script in skill/scripts/*.mjs; do
  name="$(basename "$script")"
  ./node_modules/.bin/esbuild "$script" \
    --bundle --platform=node --format=esm --target=node16 --log-level=warning \
    --outfile="$SKILL_STAGE/kimi-code-monitor/scripts/$name"
done
# 首次 JSON 迁移所需的适配器随技能附带；后续更新也可从组件包单独取得。
cp components/skill/component.json "$SKILL_STAGE/kimi-code-monitor/component.json"
mkdir -p "$SKILL_STAGE/kimi-code-monitor/adapters/panel" "$SKILL_STAGE/kimi-code-monitor/adapters/pet"
cp -R dist-patch/. "$SKILL_STAGE/kimi-code-monitor/adapters/panel/"
cp components/panel/component.json components/panel/adapter.mjs "$SKILL_STAGE/kimi-code-monitor/adapters/panel/"
cp src/client-app.mjs "$SKILL_STAGE/kimi-code-monitor/adapters/panel/client-app.mjs"
cp components/pet/component.json components/pet/adapter.mjs "$SKILL_STAGE/kimi-code-monitor/adapters/pet/"
cp src/client-app.mjs "$SKILL_STAGE/kimi-code-monitor/adapters/pet/client-app.mjs"
./node_modules/.bin/esbuild skill/scripts/pet-manager.mjs --bundle --platform=node --format=esm --target=node18 --log-level=warning --outfile="$SKILL_STAGE/kimi-code-monitor/adapters/pet/pet-manager.mjs"
mkdir -p "$SKILL_STAGE/kimi-code-monitor/adapters/preview"
cp components/preview/component.json components/preview/adapter.mjs "$SKILL_STAGE/kimi-code-monitor/adapters/preview/"
cp src/client-app.mjs "$SKILL_STAGE/kimi-code-monitor/adapters/preview/client-app.mjs"
cp components/preview/dist/kfp.js "$SKILL_STAGE/kimi-code-monitor/adapters/preview/kfp.js"
cp -R components/preview/node_modules/docxodus/dist/wasm "$SKILL_STAGE/kimi-code-monitor/adapters/preview/wasm"
# 发行包必须自包含：任何仓库相对 src 引用都说明有脚本漏打包，直接中止
node -e "const fs=require('fs'),path=require('path');const walk=(dir)=>fs.readdirSync(dir,{withFileTypes:true}).flatMap((entry)=>entry.isDirectory()?walk(path.join(dir,entry.name)):[path.join(dir,entry.name)]);for(const file of walk(process.argv[1])){if(!file.endsWith('.mjs'))continue;const text=fs.readFileSync(file,'utf8');if(text.includes('../../src/'))throw new Error('技能脚本仍含开发仓库相对引用：'+file)}" "$SKILL_STAGE/kimi-code-monitor/scripts"
rm -f "$SKILL_OUT"
(cd "$SKILL_STAGE" && zip -rq "$OLDPWD/$SKILL_OUT" kimi-code-monitor -x "*.DS_Store")
rm -rf "$SKILL_STAGE"
unzip -t "$SKILL_OUT" >/dev/null
node scripts/build-components.mjs

shasum -a 256 \
  "kimi-code-monitor-web-v${VERSION}.zip" \
  "kimi-code-monitor-desktop-v${VERSION}.zip" \
  "kimi-code-monitor-cli-v${VERSION}.zip" \
  "$SKILL_OUT" > SHA256SUMS

echo "已生成 $SKILL_OUT"
unzip -l "$SKILL_OUT"
echo "已生成 SHA256SUMS"
