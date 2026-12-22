# 发行与发布流程

自 v4.0.0 起，新版技能和插件直接使用仓库 `releases/` 目录分发：`releases/registry.json` 为每个组件记录版本、raw 下载地址 `url`、SHA-256 与内嵌 `changelog`，运行时不再依赖 GitHub Release。

> **过渡 Release**：旧版技能 14.x 的更新脚本只识别 `github.com/.../releases/download/...` 地址，因此 v4.0.0 仍保留一次 GitHub Release（含 9 个 ZIP 与 `SHA256SUMS`），供旧版技能和补丁安装自动升级。旧用户升级到新版技能后，后续版本不再需要创建 Release。

## 资产清单

设主版本为 `<version>`（取自 `manifest.json`）：

| 类别 | 资产文件名 | 版本来源 | 构建命令 | 内容 |
|---|---|---|---|---|
| Web 扩展 | `kimi-code-monitor-web-v<version>.zip` | `manifest.json` | `npm run pack:web` | 显式允许清单：`manifest.json`、`dist/{background,content,popup}.js`、`content.css`、`popup.css`、`popup.html`、`icons/`、`rive/`、`rules/`、`README.md`、`LICENSE` |
| 桌面客户端补丁 | `kimi-code-monitor-desktop-v<version>.zip` | `manifest.json` | `npm run pack:desktop`（等价 `pack:patch`） | `install.mjs` / `install.sh` / `install.cmd`、`client-app.mjs`、`scan.mjs`、`fetch-wallet.mjs`、`html.js`、`payload.js`、`kcm/`（loader、panel-app、样式、Rive、宠物配置、`VERSION`） |
| CLI HUD | `kimi-code-monitor-cli-v<version>.zip` | `manifest.json` | `npm run pack:cli` | `dist/hud.cjs`、`dist/quota-worker.cjs`、`scripts/install-cli-hud.mjs`、`scripts/verify-cli-hud.mjs`、`docs/CLI-HUD.md`、`README.md`、`LICENSE` |
| 运维技能（主资产） | `kimi-code-monitor-skill-v<version>.zip` | 文件名用 `manifest.json`；组件版本见 `components/skill/component.json` | `npm run pack:skill` 或 `npm run pack` | 只包含管理技能本体：`SKILL.md`、`references/`、`components/<id>/reference.md` 说明文档、`scripts/`、`MAINTENANCE.md`、`component.json`、run 壳；不内嵌插件程序 |
| 技能组件包 | `releases/skill/kcm-skill-v<version>.zip` | `components/skill/component.json` | `npm run pack:components` | 与主资产技能包逐字节相同 |
| 面板组件包 | `releases/panel/kcm-panel-v<version>.zip` | `components/panel/component.json` | `npm run pack:components` | 面板补丁载荷 + `component.json`、`adapter.mjs`、`client-app.mjs` |
| 宠物组件包 | `releases/pet/kcm-pet-v<petVersion>.zip` | `components/pet/component.json` | `npm run pack:components` | `component.json`、`adapter.mjs`、`client-app.mjs`、打包后的 `pet-manager.mjs` |
| 预览组件包 | `releases/preview/kcm-preview-v<previewVersion>.zip` | `components/preview/component.json` | `npm run pack:components` | `component.json`、`adapter.mjs`、`client-app.mjs`、`kfp.js`、`wasm/` |
| 全文搜索组件包 | `releases/search/kcm-search-v<searchVersion>.zip` | `components/search/component.json` | `npm run pack:components` | `component.json`、`adapter.py`、`install.py`、`service.py`、`supervisor.py`、`search_sessions_probe.py`、`frontend/loader.js` |

## 构建命令

```bash
npm ci
npm run pack
```

`npm run pack`（入口 `scripts/lib/pack-release.mjs`）依次执行：

1. `scripts/pack-web.mjs` —— 构建并打 Web ZIP。
2. `scripts/build-patch.mjs` —— 构建 `dist-patch/` 并打桌面补丁 ZIP。
3. `scripts/pack-cli-hud.mjs` —— 构建 CLI HUD 并打 ZIP。
4. `scripts/build-components.mjs` —— 构建 preview，产出技能包与全部组件 ZIP，同时生成带仓库直链与内嵌 changelog 的 `releases/registry.json`。
5. `scripts/update-sha256sums.mjs --all` —— 确认 9 个资产齐全后生成并校验 `SHA256SUMS`（供过渡 Release 与手动安装校验）。

可单独执行：`npm run pack:web` / `pack:desktop` / `pack:cli` / `pack:skill` / `pack:components` / `release:checksums` / `release:verify`。

### 打包约束

- **Web 允许清单**：只包含 Web 运行所需文件，不含 `hud.cjs`、`quota-worker.cjs`、`panel-app.js` 等。
- **技能包与插件分离**：技能包只包含 `skill/` 管理技能本体与 `components/<id>/reference.md` 说明文档，打包时断言不含其他插件程序文件。`components/preview` 的 `kfp.js` 只进入 `kcm-preview` 组件包。
- **`pack:components` 独立可用**：唯一技能打包函数是 `scripts/lib/skill-package.mjs`；缺少 preview 依赖时自动安装后构建 preview 组件包。
- **跨平台 Node ZIP**：使用纯 Node 生成确定性 ZIP，不依赖系统 `zip` / `unzip`。
- **注册表内嵌 changelog**：构建时从各 `components/<id>/CHANGELOG.md` 截取最新 10 个版本写入 `releases/registry.json`，完整历史保留在仓库原文件。

## 注册表结构

```json
{
  "schemaVersion": 1,
  "repo": "https://github.com/bfjnbvf/kimi-code-monitor",
  "components": {
    "pet": {
      "version": "1.0.0",
      "url": "https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/pet/kcm-pet-v1.0.0.zip",
      "sha256": "64位ZIP SHA-256",
      "requires": ["panel"],
      "changelog": "# 桌面宠物更新记录\n\n## v1.0.0（2026-12-18）..."
    }
  }
}
```

- `url`：直接指向仓库 `releases/<id>/` 下对应版本的 ZIP 的 raw 地址；每次发版更新为该版本的文件地址。
- `sha256`：ZIP 的 SHA-256，运行时下载后必须核对。
- `changelog`：内嵌的最新 10 个版本更新记录，技能更新时按本地版本到远端版本区间提取并概括介绍。
- `requires`：可选依赖，例如 `pet` 依赖 `panel`。
- 不再使用 GitHub Release 的 `tag`、`asset` 或按 commit 读取 changelog 的路径。

## 标准发布流程

1. **版本与构建**：对齐 `manifest.json`、`package.json`、`package-lock.json`、`CHANGELOG.md`、`components/*/component.json`、`components/*/CHANGELOG.md`、`skill/MAINTENANCE.md` 等版本，运行 `npm run lint`、`npm test`。
2. **生成发行目录与注册表**：运行 `npm run pack`，更新 `releases/<id>/` 下的 ZIP、`releases/registry.json`（含最新 URL、哈希与内嵌 changelog）和 `SHA256SUMS`。
3. **提交到 main**：把源码、`releases/` 产物与 `releases/registry.json` 一并提交并推送到 `main`；新版技能与插件立即通过 raw 地址生效。
4. **过渡 Release（仅旧版技能过渡需要）**：为 v4.0.0 创建 GitHub Release 并上传 9 个 ZIP 与 `SHA256SUMS`，让仍在技能 14.x 的用户可以通过 `skill/MAINTENANCE.md` 中的下载地址自动升级；之后版本无需再创建 Release。不创建新过渡 Release 的组件单发版本，`MAINTENANCE.md` 里的 `skill-download` / `patch-download` 必须保持指向真实存在的 `v4.0.0` 过渡地址，不要改成未上传的新版本 Release URL（旧版技能会按它下载并出现 404）。

## 发布检查清单

- `tests/release-sync.test.js` 版本一致性守卫通过；`tests/release-chain.test.js` 发行链回归通过。
- `SHA256SUMS` 覆盖 4 个主资产与 5 个组件 ZIP，`npm run release:verify` 通过；单独重打任一资产后清单仍保持完整。
- Web ZIP 只含允许清单文件；CLI ZIP 含 `dist/hud.cjs` 与 `dist/quota-worker.cjs`。
- 技能包仅含技能本体与插件 reference 文档，不含任何插件程序文件。
- `releases/registry.json` 的 `url` 均指向仓库 `releases/` 目录的 raw 地址，`sha256` 与实际 ZIP 一致，`changelog` 为最新 10 个版本的完整内容。
- CLI HUD 安装与卸载见 `docs/CLI-HUD.md`；组件规范见 `docs/COMPONENTS.md`；不要把源码包当成发行包。

## 下一版清理备忘（去旧兼容与单组件升版简化）

- **下一版本目标**：确认旧用户迁移完成后，直接移除旧时代兼容，不再维护过渡逻辑：
  - 删除 `skill/MAINTENANCE.md` 的 `skill-download` / `patch-download`（及仅为旧过渡保留的 `patch-version` 强绑定），清理 `skill/scripts/check-update.mjs` 中已无运行时调用的 `parseMaintenance` / `decideUpdate` 遗留函数与 `tests/update-check.test.js` 对应旧用例；
  - 组件版本唯一真源改为 `components/<id>/component.json`，`kcm/VERSION`、注册表 `version`、组件 zip 文件名（含 `skill` 组件 zip 名，不再用根 `manifest.version`）全部由它派生，去掉根版本与各组件版本的强制一致测试；
  - 提供单组件升版脚本：只重打目标组件 zip、只更新 `releases/registry.json` 中对应一项（避免全量重打导致未升版的 `skill` 等组件哈希漂移），并支持一键本机安装测试（固定配对 `KCM_REGISTRY_FILE` 与 `KCM_PACKAGE_ROOT`，避免误取远端注册表或旧 zip）。
- **清理完成前的铁律**：不新建 GitHub Release 的组件单发只改 `releases/` 下对应文件；`MAINTENANCE.md` 的 `skill-download` / `patch-download` 与手动下载文档中的 Release 链接必须保持指向真实存在的过渡地址（当前 `v4.0.0`），绝不能改成尚未上传的新版本 Release 链接，否则 v14 老用户会因远端 `skill-version` 更高而优先走旧下载流程并遭遇 404。
