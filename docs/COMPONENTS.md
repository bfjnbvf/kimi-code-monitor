# KCM 组件规范

## 文件职责

- `releases/registry.json`：发布目录，记录组件最新版本、完整 commit、ZIP 路径、SHA-256 和 changelog 路径。
- `components/<id>/component.json`：组件自身的 ID、版本、适配器与特殊生命周期规则；构建时原样进入 ZIP。
- `~/.kimi-code/kcm/installed.json`：本机期望状态，由 `kcmctl` 在操作成功后原子更新。

## 注册表

```json
{
  "schemaVersion": 1,
  "repo": "https://github.com/bfjnbvf/kimi-code-monitor",
  "components": {
    "search": {
      "version": "0.1.0",
      "ref": "40位commit SHA",
      "payload": "releases/search/kcm-search-v0.1.0.zip",
      "tag": "v3.9.0",
      "asset": "kcm-search-v0.1.0.zip",
      "sha256": "ZIP的64位SHA-256",
      "changelog": "components/search/CHANGELOG.md"
    }
  }
}
```

ZIP 下载地址由 `repo`、`tag` 和 `asset` 推导为**不可变的版本化 GitHub Release 资产地址**：`https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>`（例如 `https://github.com/bfjnbvf/kimi-code-monitor/releases/download/v3.9.0/kcm-search-v0.1.0.zip`）。所有组件随主仓库同一个版本化 Release 发布，标签默认为 `v<manifest.version>`（构建时可用 `--tag` 或 `KCM_RELEASE_TAG` 指定）；组件自身版本独立，宠物 `1.0.0`、预览 `0.4.2` 等也挂在同一个主版本标签下，资产名仍带组件自身版本。不使用分支名或父提交的 raw 地址下载 ZIP——构建产物尚未进入父提交，分支地址则会随提交移动。`ref` 记录打标签源码的完整 40 位 commit SHA，仅用于溯源和读取对应版本的更新说明（`raw.githubusercontent.com/<owner>/<repo>/<ref>/<changelog>`）。包内 `component.json` 的 ID 与版本必须与注册表一致。changelog 使用 `## vX.Y.Z` 标题，更新工具只提取本地版本到目标版本之间的条目。

## 组件清单与适配器

`component.json` 至少包含：

```json
{
  "id": "search",
  "name": "全文搜索",
  "version": "0.1.0",
  "adapter": { "runtime": "python", "entry": "install.py" },
  "defaultEnabled": false
}
```

适配器支持 `status / snapshot / restore / install / enable / disable / uninstall`。`repair` 由执行器根据期望开关组合调用。运行时目前支持 `node` 和 `python`。

适配器输出 JSON，至少包含 `ok`。`status` 应返回 `installed / enabled / status / version` 中适用于该组件的字段。快照只包含回滚需要的程序与配置，正常更新不覆盖用户数据。

特殊规则通过清单声明，例如宠物使用 `bundledWith: panel` 和 `uninstall: assets-only`（卸载语义见下节「用户数据保留的明确例外」）。普通组件不得修改面板或其他组件的程序文件。

## 生命周期与故障隔离

- 新组件默认不自动安装或开启。
- 关闭保留程序与数据；普通卸载移除程序、注入、进程和登记，**用户数据默认保留**。
- **用户数据保留的明确例外——宠物删除与面板联动清理**：
  - `kcmctl.mjs uninstall pet`（清单声明 `uninstall: assets-only`）：先关闭宠物功能，再删除长期宠物库 `$KIMI_CODE_HOME/kcm/pets/`（含 `config.json`、`pets.json` 与已下载 `assets/`）和客户端 `desktop-dist/kcm/pet/` 运行副本；面板中的宠物代码保留。已下载素材不随卸载保留，执行前必须明确告知用户实际清理范围。
  - `kcmctl.mjs uninstall panel`：先对宠物执行同等的关闭与素材/运行副本清理，再卸载面板；宠物与面板在 `installed.json` 中的登记一并移除。
  - 边界：直接运行补丁包的 `install.sh --uninstall` / `install.cmd --uninstall` 只还原 `desktop-dist/index.html` 并删除 `desktop-dist/kcm/`（含宠物运行副本），不删除 `$KIMI_CODE_HOME/kcm/pets/` 长期素材库；日常更新与修复不覆盖宠物素材库、当前宠物、缩放和开关状态。
- 下载先校验注册表和 ZIP 哈希，解压拒绝路径穿越，包内清单再次核对。
- 更新先执行到临时目录，成功后更新 `installed.json`；失败时恢复快照与旧记录。
- 客户端升级后按 `installed.json` 的期望开关修复，未安装组件不自动安装。

## 构建与发布

`node scripts/build-components.mjs` 根据组件清单生成独立 ZIP、计算哈希并更新注册表。组件资产随主仓库同一个 Release 发布，不要求每个组件单独创建 Release。发布前必须运行完整测试并确认注册表、包内清单和 SHA-256 一致。

完整发布必须生成**一份完整的 `SHA256SUMS`**，规则如下：

- 同时覆盖全部 8 个 ZIP：4 个主资产（`kimi-code-monitor-web-vX.Y.Z.zip`、`kimi-code-monitor-desktop-vX.Y.Z.zip`、`kimi-code-monitor-cli-vX.Y.Z.zip`、`kimi-code-monitor-skill-vX.Y.Z.zip`）和 4 个组件包（`releases/skill/kcm-skill-vX.Y.Z.zip`、`releases/panel/kcm-panel-vX.Y.Z.zip`、`releases/pet/kcm-pet-vX.Y.Z.zip`、`releases/preview/kcm-preview-vX.Y.Z.zip`）。
- 每行格式为 `<64 位小写 SHA-256><两个空格><仓库相对 POSIX 路径>`，按路径排序，兼容在仓库根目录执行 `shasum -a 256 -c SHA256SUMS` / `sha256sum -c SHA256SUMS`。
- 完整打包结束时统一生成最终清单；单独重打某个资产时只能原地更新该文件对应行，不得清空或覆盖其他资产与组件条目。
- 发布前核对 `registry.json` 中每个组件的 `sha256` 与 `SHA256SUMS` 对应行一致；用户只下载单个资产时，比对清单中该文件的一行即可，载荷 URL 里的短哈希只用于缓存失效，不能替代 SHA-256 校验。
