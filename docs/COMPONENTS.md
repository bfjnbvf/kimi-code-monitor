# KCM 组件规范

管理技能独立读取 `releases/skill.json`。六个组件读取 `releases/components.json`。旧版 Skill 15.1 继续读取兼容目录 `releases/registry.json`。把 3.8.1 的 Skill 14.2 升至 15.1 后，先执行 `kcmctl.mjs migrate`，再执行 `kcmctl.mjs update --all`。保留原有组件开关与用户数据。

Web、CLI 的 `installMode` 为 `download-only`。使用 `kcmctl.mjs download web` 或 `kcmctl.mjs download cli` 获取校验后的 ZIP，由用户手动安装。下载不会写入安装记录。


## 文件职责

- `releases/components.json`：发布目录。每个组件记录 `version`、下载地址 `url`、ZIP 的 `sha256`、内嵌 `changelog`（最新 10 个版本）和可选的 `requires` 依赖。
- `components/<id>/component.json`：组件自身的 ID、版本、适配器与特殊生命周期规则；构建时原样进入 ZIP。
- `skill/components/<id>/reference.md`：插件专属说明文档，随技能包分发，不包含插件程序文件。
- `~/.kimi-code/kcm/installed.json`：本机组件状态记录，按组件保存 `{ version, status }`，`status` 取值为 `enabled`（已开启）、`disabled`（未开启）、`declined`（已拒绝）；没有记录的组件视为未安装。由 `kcmctl` 原子更新。

技能包只包含管理技能本体与插件说明文档，不内嵌面板、宠物、预览或搜索的程序文件与载荷；插件只在用户确认安装后才按注册表地址下载。

## 注册表与下载地址

```json
{
  "schemaVersion": 1,
  "repo": "https://github.com/bfjnbvf/kimi-code-monitor",
  "components": {
    "search": {
      "version": "0.1.0",
      "url": "https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/search/kcm-search-v0.1.0.zip",
      "sha256": "ZIP的64位SHA-256",
      "changelog": "# 全文搜索更新记录\n\n## v0.1.0（2026-12-18）\n\n- ..."
    }
  }
}
```

下载地址直接指向仓库 `releases/<id>/kcm-<id>-v<version>.zip` 的 raw 地址（`main` 分支，每次发版更新为新版本文件名），不依赖 GitHub Release。运行时读取注册表后严格按 `url` 下载并校验 SHA-256。

`changelog` 字段是构建时从各组件 `CHANGELOG.md` 内联到 JSON 的最新 10 个版本内容，完整历史仍保留在组件 `CHANGELOG.md` 中。技能与面板也按插件统一维护各自的 changelog。

## 组件清单与适配器

`component.json` 至少包含：

```json
{
  "id": "search",
  "name": "全文搜索",
  "version": "0.1.0",
  "adapter": { "runtime": "python", "entry": "adapter.py" },
  "requires": []
}
```

适配器支持 `status / snapshot / restore / install / enable / disable / uninstall`。`repair` 由执行器根据期望开关组合调用。运行时目前支持 `node` 和 `python`。适配器与 `component.json` 安装成功后保存在 `$KIMI_CODE_HOME/kcm/<id>/adapter/`，后续更新、开关、卸载和修复直接使用。

Python 适配器要求 Python 3.9+；全文搜索额外要求 Python SQLite 支持 FTS5 trigram。macOS / Linux 使用 `python3`，Windows 依次尝试 `python3`、`python`、`py -3`，也可用 `KCM_PYTHON` 指定解释器。全文搜索在安装前验证运行时和本地服务，验证失败会中止，不写入启用状态。

适配器输出 JSON，至少包含 `ok`。`status` 应返回 `installed / enabled / status / version` 中适用于该组件的字段。快照只包含回滚需要的程序与配置，正常更新不覆盖用户数据。

特殊规则通过清单声明，例如宠物使用 `requires: ["panel"]`、`bundledWith: panel` 和 `uninstall: assets-only`（卸载语义见下节「用户数据保留的明确例外」）。`requires` 会在安装前检查依赖组件已安装（`pet` 依赖 `panel`，`preview` 与 `search` 不依赖面板）。组件不再需要 `defaultEnabled` 字段：安装后直接启用，更新保留原开关状态。普通组件不得修改面板或其他组件的程序文件。

预览文档采用 10 MB 自动预览阈值和 50 MB 硬上限，10–50 MB 由用户确认后加载；无声明长度的下载按流式阈值中止。音频和视频通过本机下载端点流式播放，不创建完整文件 Blob。

## 生命周期与故障隔离

- 新组件不会自动下载或安装；只在用户确认后执行 `install`。安装后直接启用，`disable` 保留程序和数据。
- 首次安装后段失败会调用新适配器卸载载荷并清理缓存与登记；更新先由旧适配器创建快照，再安装新包，失败时恢复快照和旧记录。用户数据默认保留。
- 用户拒绝安装某个未安装插件时，`kcmctl decline <id>` 把该组件记录为 `{ version: 当前远端版本, status: "declined" }`，后续更新检查不再重复展示该版本；插件发布新版本或用户主动安装后，记录会更新为新的状态。
- 关闭保留程序与数据；普通卸载移除程序、注入、进程和登记，**用户数据默认保留**。
- **用户数据保留的明确例外——宠物删除与面板联动清理**：
  - `kcmctl.mjs uninstall pet`（清单声明 `uninstall: assets-only`）：先关闭宠物功能，再删除长期宠物库 `$KIMI_CODE_HOME/kcm/pets/`（含 `config.json`、`pets.json` 与已下载 `assets/`）和客户端 `desktop-dist/kcm/pet/` 运行副本；面板中的宠物代码保留。已下载素材不随卸载保留，执行前必须明确告知用户实际清理范围。
  - `kcmctl.mjs uninstall panel`：先对宠物执行同等的关闭与素材/运行副本清理，再卸载面板；宠物与面板在 `installed.json` 中的登记一并移除。
  - 边界：直接运行补丁包的 `install.sh --uninstall` / `install.cmd --uninstall` 只还原 `desktop-dist/index.html` 并删除 `desktop-dist/kcm/`（含宠物运行副本），不删除 `$KIMI_CODE_HOME/kcm/pets/` 长期素材库；日常更新与修复不覆盖宠物素材库、当前宠物、缩放和开关状态。
- 下载先校验注册表和 ZIP 哈希，解压拒绝路径穿越，包内清单再次核对。
- 客户端升级后按 `installed.json` 的期望开关修复，未安装组件不自动安装。
- 旧版（v3.8.x）升级时只一次性迁移已安装的面板与宠物状态；相关代码已标注“一次性兼容代码”，后续版本删除。

## 构建与发布

日常发布统一使用 `npm run release -- <id> --bump patch --note "..."`（`id` 为 `panel` / `web` / `cli` / `skill` / `pet` / `preview` / `search`）：所有目标统一读 `components/<id>/component.json` 版本源、写 `components/<id>/CHANGELOG.md`、产出统一命名的 `releases/<id>/kcm-<id>-v<版本>.zip`。其中 `panel` 只产一个两用包（手动补丁 `install.sh` 与注册表共用）；`web` 和 `cli` 为手动下载包，更新下载目录、文档直链与 `releases/SHA256SUMS`，**不改 `registry.json`**；其余注册表组件只更新注册表中目标一项，不改 `skill/MAINTENANCE.md` 过渡头字段，日常不需要 GitHub Release。详细参数与 `--install-local` 隔离实测说明见 `docs/RELEASE.md`。攒一批更新后统一发 GitHub 公告 Release 使用 `npm run announce`（以面板版本为编号，见 `docs/RELEASE.md`）。

全量构建入口 `node scripts/build-components.mjs` 根据各注册表组件清单生成全部组件 ZIP（写入 `releases/<id>/`）、计算哈希并全量重写 `releases/components.json`；运行时用 `releases/components.json` 的 `url` 和 `sha256` 直接从仓库 `releases/` 目录下载组件。

`npm run pack` 用于全量打包与 CI 可构建性校验，生成统一命名的 4 个根包（`kcm-web`、`kcm-panel`、`kcm-cli` 与桥接兼容用的根 `bridge.skillAsset`）加 5 个 `releases/<id>/` 组件包（共 9 个 zip）与根 `SHA256SUMS`。根 `SHA256SUMS` 不入库；入库清单是 `releases/SHA256SUMS`，只列 `releases/` 下当前 zip，可直接执行 `shasum -a 256 -c releases/SHA256SUMS` 校验。
