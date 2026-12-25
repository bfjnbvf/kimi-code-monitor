# 插件通用管理

本文件是插件管理的通用规则；插件存在专属 reference（`components/<插件ID>/reference.md`，随技能包提供）时，优先按其流程执行。

## 状态与文件

- 远端 `releases/registry.json`：每个组件记录版本 `version`、仓库发行目录下载地址 `url`、SHA-256、内嵌 `changelog` 文本（最新 10 个版本）和可选的 `requires` 依赖。下载地址形如 `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/<id>/kcm-<id>-v<version>.zip`，不再依赖 GitHub Release，运行时直接从 `url` 下载并校验 SHA-256。
- 技能包只包含管理技能本身与 `components/<插件ID>/reference.md` 说明文档，不包含插件程序文件或适配器；插件只有在用户明确同意安装后才从注册表下载 ZIP，安装成功后本地管理文件保存到 `$KIMI_CODE_HOME/kcm/<插件ID>/adapter/`。
- 组件包内 `component.json`：组件适配器、运行依赖与特殊规则。
- 本机 `$KIMI_CODE_HOME/kcm/installed.json`：统一组件状态记录，每个组件保存 `{ version, status }`，状态为 `enabled`（已开启）、`disabled`（未开启）、`declined`（已拒绝）；没有记录的组件视为未安装。

`installed.json` 由执行器在操作成功后原子更新，不被远端注册表或客户端升级覆盖。实际文件、注入和服务状态由适配器另行检查；不一致时执行修复。

## 下载与校验

- 安装与更新先核对注册表、下载 ZIP 的 SHA-256 与包内 `component.json` 的 ID/版本，再执行适配器。
- 全量打包附带一份完整的 `SHA256SUMS`，覆盖统一命名的 4 个根资产（`kcm-web-v...zip`、`kcm-panel-v...zip`、`kcm-cli-v...zip`、`kimi-code-monitor-skill-v...zip` 桥接兼容包）与 5 个注册表组件包（`releases/<id>/kcm-<id>-v...zip`）。仓库入库清单 `releases/SHA256SUMS` 记录 `releases/` 下当前各目标 zip（含手动下载的 `releases/web/kcm-web-v...zip`、`releases/cli/kcm-cli-v...zip` 与两用的 `releases/panel/kcm-panel-v...zip`）。每行为 `<64 位小写 SHA-256><两个空格><仓库相对 POSIX 路径>` 并按路径排序；单项重打只原地更新对应行，不覆盖其他条目；注册表中的 `sha256` 必须与对应行一致。公告型 GitHub Release 由 `npm run announce` 发布，正文优先推荐用 Skill 更新并附提示词，附件只含技能、面板、Web、CLI 四个最新包（不含本表插件包）。

## 插件清单

当前注册表中的组件 ID：`skill`（管理技能，内置自管）、`panel`（用量监控面板）、`pet`（桌面宠物，依赖 `panel`，代码随面板）、`preview`（文件预览增强）、`search`（全文搜索）。未安装组件只在用户确认后按注册表地址下载安装。

## 常用操作

统一使用 run 壳，macOS / Linux 示例：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs status
bash <技能目录>/scripts/run.sh kcmctl.mjs list
bash <技能目录>/scripts/run.sh kcmctl.mjs install <插件ID>
bash <技能目录>/scripts/run.sh kcmctl.mjs disable <插件ID>
bash <技能目录>/scripts/run.sh kcmctl.mjs enable <插件ID>
bash <技能目录>/scripts/run.sh kcmctl.mjs repair <插件ID>
bash <技能目录>/scripts/run.sh kcmctl.mjs uninstall <插件ID>
bash <技能目录>/scripts/run.sh kcmctl.mjs decline <插件ID>
```

Windows 使用 `<技能目录>\scripts\run.cmd`。加 `--json` 供程序读取，加 `--app` 指定客户端位置。`install` 成功后插件直接启用；需要关闭时运行 `disable`。`pet` 要求 `panel` 已安装，安装前先满足依赖。用户拒绝安装某个未安装插件时运行 `decline`，将该插件状态记为 `declined`，后续不再重复询问当前版本。

## 操作规则

- 未安装插件只展示，不自动下载或安装；只在用户明确要求或同意后执行 `install`。拒绝安装时执行 `decline <插件ID>`，状态显示为“已拒绝”。
- 关闭组件时保留程序和用户数据；普通组件卸载移除程序、注入、服务和登记，**用户数据默认保留**。
- **明确例外（宠物素材删除）**：宠物代码随面板，不单独拆除。关闭宠物保留素材；`kcmctl uninstall pet` 会先关闭宠物功能，再删除 `$KIMI_CODE_HOME/kcm/pets/` 中的已下载素材与配置以及客户端 `desktop-dist/kcm/pet/` 运行副本，面板中的宠物代码保留。这是用户数据默认保留规则的明确例外，执行前必须明确告知用户素材将被删除。
- **面板联动清理**：`kcmctl uninstall panel` 会先对宠物执行同等的关闭与素材/运行副本清理，再卸载面板，并移除两者的登记。
- 直接运行补丁包 `install.sh --uninstall` / `install.cmd --uninstall` 只还原 `desktop-dist/index.html` 并删除 `desktop-dist/kcm/`（含运行副本），保留 `$KIMI_CODE_HOME/kcm/pets/` 长期素材库。

## 客户端升级后的恢复

客户端大版本更新可能删除注入文件，但不会删除 `installed.json` 和组件用户数据。运行 `kcmctl.mjs repair --all` 按依赖顺序（panel 优先）恢复所有登记组件，或按组件执行 `repair <组件ID>`：

- 已开启：恢复安装并保持开启；
- 已关闭：恢复程序但保持关闭；
- 未登记（`registered: false`，status 显示 not-installed）或已拒绝（declined）：不自动安装；
- status 中登记过但 `actual.status` 为 `wiped` 的组件（程序文件缺失或登记开启实际关闭）属于不一致状态，必须修复——这不代表用户没装过。
