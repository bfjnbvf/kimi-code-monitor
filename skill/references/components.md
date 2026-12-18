# 组件管理

## 状态与文件

- 远端 `releases/registry.json`：组件最新版本、完整 commit `ref`（仅用于溯源与读取对应版本更新说明）、ZIP 路径 `payload`、`tag` 与 `asset`（共同推导不可变下载地址 `https://github.com/bfjnbvf/kimi-code-monitor/releases/download/<tag>/<asset>`）、SHA-256 和更新说明路径。所有组件随主仓库同一个版本化 Release（默认 `v<主版本>`）发布，组件版本独立；不使用分支名或父提交的 raw 地址下载 ZIP。
- 组件包内 `component.json`：组件适配器、运行依赖与特殊规则。
- 本机 `$KIMI_CODE_HOME/kcm/installed.json`：用户选择安装的版本及期望开关状态。

`installed.json` 由执行器在操作成功后原子更新，不被远端注册表或客户端升级覆盖。实际文件、注入和服务状态由适配器另行检查；不一致时执行修复。

## 下载与校验

- 安装与更新先核对注册表、下载 ZIP 的 SHA-256 与包内 `component.json` 的 ID/版本，再执行适配器。
- Release 附带一份完整的 `SHA256SUMS`，覆盖全部 8 个 ZIP：4 个主资产（`kimi-code-monitor-web-vX.Y.Z.zip`、`kimi-code-monitor-desktop-vX.Y.Z.zip`、`kimi-code-monitor-cli-vX.Y.Z.zip`、`kimi-code-monitor-skill-vX.Y.Z.zip`）与 4 个组件包（`releases/skill/kcm-skill-vX.Y.Z.zip`、`releases/panel/kcm-panel-vX.Y.Z.zip`、`releases/pet/kcm-pet-vX.Y.Z.zip`、`releases/preview/kcm-preview-vX.Y.Z.zip`）。每行为 `<64 位小写 SHA-256><两个空格><仓库相对 POSIX 路径>` 并按路径排序；单项重打只原地更新对应行，不覆盖其他条目；注册表中的 `sha256` 必须与对应行一致。

## 常用操作

统一使用 run 壳，macOS / Linux 示例：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs status
bash <技能目录>/scripts/run.sh kcmctl.mjs install search
bash <技能目录>/scripts/run.sh kcmctl.mjs disable search
bash <技能目录>/scripts/run.sh kcmctl.mjs enable search
bash <技能目录>/scripts/run.sh kcmctl.mjs update panel
bash <技能目录>/scripts/run.sh kcmctl.mjs repair panel
bash <技能目录>/scripts/run.sh kcmctl.mjs uninstall search
```

Windows 使用 `<技能目录>\scripts\run.cmd`。加 `--json` 供程序读取，加 `--app` 指定客户端位置。

## 操作规则

- 新组件只展示，不自动安装或开启。
- `update --all` 只处理已安装且可更新的组件。
- 安装或更新时先验证注册表、ZIP 哈希和包内清单，再执行适配器。
- 更新前快照用于失败回滚；正常更新不覆盖用户设置。
- 普通组件关闭时保留程序和数据，卸载时移除程序、注入、服务和登记，**用户数据默认保留**。
- **明确例外（宠物素材删除）**：宠物代码随面板，不单独拆除。关闭宠物保留素材；`kcmctl uninstall pet` 会先关闭宠物功能，再删除 `$KIMI_CODE_HOME/kcm/pets/` 中的已下载素材与配置以及客户端 `desktop-dist/kcm/pet/` 运行副本，面板中的宠物代码保留。这是用户数据默认保留规则的明确例外，执行前必须明确告知用户素材将被删除。
- **面板联动清理**：`kcmctl uninstall panel` 会先对宠物执行同等的关闭与素材/运行副本清理，再卸载面板，并移除两者的登记。
- 直接运行补丁包 `install.sh --uninstall` / `install.cmd --uninstall` 只还原 `desktop-dist/index.html` 并删除 `desktop-dist/kcm/`（含运行副本），保留 `$KIMI_CODE_HOME/kcm/pets/` 长期素材库。

## 客户端升级后的恢复

客户端大版本更新可能删除注入文件，但不会删除 `installed.json` 和组件用户数据。面板修复后，按本机记录恢复组件：

- 已开启：恢复安装并保持开启；
- 已关闭：恢复程序但保持关闭；
- 未安装或已卸载：不自动安装。
