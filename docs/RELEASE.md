# Release 资产与发布流程

仓库每次发行产出 **8 个 ZIP 资产 + 1 份完整 `SHA256SUMS`**。Release 页面按资产分开上传，不要合并成一个 zip，也不要覆盖同一标签下已上传的同名资产。

设主版本为 `<version>`（取自 `manifest.json`），Release 标签默认为 `v<version>`：

| 类别 | 资产文件名 | 版本来源 | 构建命令 | 内容 |
|---|---|---|---|---|
| Web 扩展 | `kimi-code-monitor-web-v<version>.zip` | `manifest.json` | `npm run pack:web` | 显式允许清单：`manifest.json`、`dist/{background,content,popup}.js`、`content.css`、`popup.css`、`popup.html`、`icons/`、`rive/`、`rules/`、`README.md`、`LICENSE` |
| 桌面客户端补丁 | `kimi-code-monitor-desktop-v<version>.zip` | `manifest.json` | `npm run pack:desktop`（等价 `pack:patch`） | `install.mjs` / `install.sh` / `install.cmd`、`client-app.mjs`、`scan.mjs`、`fetch-wallet.mjs`、`html.js`、`payload.js`、`kcm/`（loader、panel-app、样式、Rive、默认关闭的宠物配置、`VERSION`） |
| CLI HUD | `kimi-code-monitor-cli-v<version>.zip` | `manifest.json` | `npm run pack:cli` | `dist/hud.cjs`、`dist/quota-worker.cjs`、`scripts/install-cli-hud.mjs`、`scripts/verify-cli-hud.mjs`、`docs/CLI-HUD.md`、`README.md`、`LICENSE` |
| 运维技能（主资产） | `kimi-code-monitor-skill-v<version>.zip` | 文件名用 `manifest.json`；组件版本见 `skill/MAINTENANCE.md` | `npm run pack:skill` 或 `npm run pack` | 顶层 `kimi-code-monitor/` 目录，解压到 `~/.kimi-code/skills/` 即就位，内嵌 panel / pet / preview 引导适配器 |
| 技能组件包 | `releases/skill/kcm-skill-v<version>.zip` | `components/skill/component.json` | `npm run pack:components` | 与主资产技能包逐字节相同 |
| 面板组件包 | `releases/panel/kcm-panel-v<version>.zip` | `components/panel/component.json` | `npm run pack:components` | 面板补丁载荷 + `component.json`、`adapter.mjs`、`client-app.mjs` |
| 宠物组件包 | `releases/pet/kcm-pet-v<petVersion>.zip` | `components/pet/component.json` | `npm run pack:components` | `component.json`、`adapter.mjs`、`client-app.mjs`、打包后的 `pet-manager.mjs` |
| 预览组件包 | `releases/preview/kcm-preview-v<previewVersion>.zip` | `components/preview/component.json` | `npm run pack:components` | `component.json`、`adapter.mjs`、`client-app.mjs`、`kfp.js`、`wasm/` |

自 3.7.3 起只生成版本化资产，不再提供 `kcm-desktop-patch.zip` 与 `kimi-code-monitor-skill.zip` 旧固定别名。所有组件 ZIP 都随主仓库同一个 Release（`v<version>`）发布，不要求每个组件单独建 Release；即使宠物（如 `1.0.0`）或预览（如 `0.4.2`）自身版本号不同，也上传至主版本标签下。

## 构建命令

```bash
npm ci
npm run pack
```

`npm run pack`（等价 `bash scripts/build.sh`，入口为 `scripts/lib/pack-release.mjs`）依次执行：

1. `scripts/pack-web.mjs` —— 先跑 `scripts/build.mjs`，再按显式允许清单打 Web ZIP。
2. `scripts/build-patch.mjs` —— 构建 `dist-patch/` 并打桌面补丁 ZIP。
3. `scripts/pack-cli-hud.mjs` —— 先跑 `scripts/build-cli-hud.mjs` 产出 `dist/hud.cjs` 与 `dist/quota-worker.cjs`，再打 CLI HUD ZIP。
4. `scripts/build-components.mjs` —— 先构建 preview，再统一产出技能包与全部组件 ZIP，并更新 `releases/registry.json`。
5. `scripts/update-sha256sums.mjs --all` —— 确认 8 个资产齐全后，一次性重写完整 `SHA256SUMS` 并逐项校验。

可单独执行的命令：

- `npm run pack:web` / `npm run pack:desktop` / `npm run pack:cli` / `npm run pack:skill` / `npm run pack:components`
- `npm run release:checksums`：要求 8 个当前版本资产全部存在，重新生成完整 `SHA256SUMS`
- `npm run release:verify`：校验 `SHA256SUMS` 完整覆盖当前 8 个资产且每个文件哈希一致

### 打包约束

- **Web 允许清单**：只允许 `WEB_TOP_LEVEL_FILES`、`WEB_DIST_FILES`（`background.js` / `content.js` / `popup.js`）与 `WEB_STATIC_DIRS`（`icons` / `rive` / `rules`）。即使本地先跑过 `hud:build` 或 `build`，`dist/hud.cjs`、`dist/quota-worker.cjs`、`dist/panel-app.js`、sourcemap 及其他非 Web 文件也绝不会进入 Web ZIP。
- **preview 与技能同源**：`scripts/lib/preview.mjs` 的 `ensurePreviewBuilt` 在复制 `kfp.js` 之前先构建 preview（`components/preview/node_modules` 缺失时自动执行 `npm ci`）。技能包内嵌的 `adapters/preview/kfp.js` 与 `kcm-preview` 组件包里的 `kfp.js` 来自同一次构建产物，打包时会断言两者字节完全一致。
- **`pack:components` 独立可用**：`scripts/lib/skill-package.mjs` 是唯一技能打包函数，`npm run pack:components` 会直接调用它生成技能 ZIP，无需预存 `kimi-code-monitor-skill-*.zip`；缺少 `dist-patch/` 时会直接从源码暂存面板适配器载荷。
- **跨平台 Node ZIP**：`scripts/lib/zip.mjs` 用纯 Node（`node:zlib` + CRC32）生成确定性 ZIP，保留 Unix 可执行权限（如桌面补丁与技能包中的 `install.sh` / `run.sh` 保持 `0755`），并校验 EOCD、中央目录、本地文件头、解压尺寸、CRC32 与路径安全（拒绝 `..`、绝对路径、反斜杠、重复条目，以及符号链接、FIFO、设备、socket 等非普通文件/目录类型）。四个主资产（桌面补丁、Web、CLI、技能）与全部组件打包及测试均不依赖系统 `zip` / `unzip`。
- **`SHA256SUMS` 不被后续步骤覆盖**：完整打包最后统一生成 8 行清单（`<64位小写hex><两个空格><仓库相对POSIX路径>`，按路径排序）。之后单独重打某个资产时，`scripts/update-sha256sums.mjs` 只刷新当前版本资产并清理旧版本残留，不会把清单截断成单个或部分资产。

## 注册表下载地址与 commit 溯源

`releases/registry.json` 中每个组件记录：

```json
{
  "version": "1.0.0",
  "ref": "40位源码commit SHA",
  "tag": "v3.9.0",
  "asset": "kcm-pet-v1.0.0.zip",
  "payload": "releases/pet/kcm-pet-v1.0.0.zip",
  "sha256": "64位ZIP SHA-256",
  "changelog": "components/pet/CHANGELOG.md"
}
```

- **下载地址**：固定为不可变版本化 GitHub Release 资产地址  
  `https://github.com/bfjnbvf/kimi-code-monitor/releases/download/<tag>/<asset>`  
  由 `registry.repo` + `tag` + `asset` 推导。不要用 `raw.githubusercontent.com/<ref>/<payload>` 下载 ZIP：构建时新 ZIP 尚未提交，`git rev-parse HEAD` 指向的是父提交，父提交树中并不存在这些 ZIP，raw 地址必然 404 或哈希不符。
- **`ref` 仅作溯源**：记录构建时源码的完整 40 位 commit SHA，用于审计来源，以及 `changelogUrl` 读取该提交上的 `components/<id>/CHANGELOG.md`。
- **`payload` 用于本地路径**：供 `KCM_PACKAGE_ROOT` 离线安装与仓库内归档定位，不是远端下载 URL。
- 默认标签为 `v<manifest.version>`；特殊场景可通过 `node scripts/build-components.mjs --tag <tag>` 或环境变量 `KCM_RELEASE_TAG` 指定，标签与资产名都会做路径安全校验。

## 标准发布流程（commit → tag → build/upload → registry update）

严格按以下四步执行，避免注册表指向尚未存在的提交或资产：

1. **commit（提交源码）**
   - 对齐版本号：`manifest.json`、`package.json`、`package-lock.json`、`CHANGELOG.md` 顶部、`skill/MAINTENANCE.md`（`patch-version` 与顶部条目的 `skill-version` / 配套补丁版本）。
   - 运行 `npm run lint` 与 `npm test`，提交全部源码改动。
   - 记录源码提交：`SOURCE_REF=$(git rev-parse HEAD)`。
2. **tag（创建不可变标签）**
   - 在该源码提交上打标签：`git tag v<version> "$SOURCE_REF"`，并推送标签 `git push origin v<version>`。
   - 标签一旦发布不得移动或复用；若资产有问题，修复后发布新的补丁版本。
3. **build/upload（构建并上传 Release 资产）**
   - 在干净的标签检出上执行 `npm ci && npm run pack`，再执行 `npm run release:verify`（或 `shasum -a 256 -c SHA256SUMS` / `sha256sum -c SHA256SUMS`）。
   - 在 GitHub 为 `v<version>` 创建 Release，上传全部 8 个 ZIP 与 `SHA256SUMS`（可使用 `gh release create v<version> <8个zip> SHA256SUMS` 或 Release 网页上传；本步骤由维护者执行，自动化测试不会发布任何内容）。
4. **registry update（更新组件注册表）**
   - 确认远端 Release 的 8 个资产均可下载，且下载后的 SHA-256 与 `SHA256SUMS`、`releases/registry.json` 中记录的一致。
   - 将 `releases/registry.json`（以及随仓库归档的 `releases/<id>/kcm-*.zip`）作为单独的注册表更新提交推送到 `main`，让 `kcmctl` 从 `main` 读取到的注册表始终指向已上传的不可变 Release 资产。

## 发布检查清单

- `tests/release-sync.test.js` 版本一致性守卫通过；`tests/release-chain.test.js` 发行链回归（含模拟 HTTP/HTTPS 下载与哈希校验）通过。
- `SHA256SUMS` 恰好覆盖当前 4 个主资产与 4 个组件 ZIP，`npm run release:verify` 通过；单独重打任一资产后清单仍保持完整。
- Web ZIP 只含允许清单文件，不含 `hud.cjs`、`quota-worker.cjs`、`panel-app.js`；CLI ZIP 含 `dist/hud.cjs` 与 `dist/quota-worker.cjs`。
- 技能包与 preview 组件包中的 `kfp.js` 字节一致。
- `releases/registry.json` 不含 `raw.githubusercontent.com` 下载地址，`tag` / `asset` 与 Release 实际上传文件名一致，`ref` 为完整 40 位 commit。
- 用户下载校验方式：下载目标 ZIP 与同 Release 的 `SHA256SUMS`，macOS 执行 `shasum -a 256 <file>`、Windows 执行 `Get-FileHash .\<file> -Algorithm SHA256`、Linux 执行 `sha256sum <file>`，与清单对应行比较即可；载荷里的短哈希只用于缓存失效，不替代 SHA-256 校验。
- CLI HUD 的安装、布局自定义与卸载说明见 `docs/CLI-HUD.md`；组件清单与生命周期规范见 `docs/COMPONENTS.md`；不要把源码包（Code → Download ZIP）当成发行包。
