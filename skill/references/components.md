# 插件通用管理

管理技能独立读取 `releases/skill.json`。六个组件读取 `releases/components.json`。旧版 Skill 15.1 继续读取兼容目录 `releases/registry.json`。把 3.8.1 的 Skill 14.2 升至 15.1 后，先执行 `kcmctl.mjs migrate`，再执行 `kcmctl.mjs update --all`。保留原有组件开关与用户数据。

Web、CLI 的 `installMode` 为 `download-only`。使用 `kcmctl.mjs download web` 或 `kcmctl.mjs download cli` 获取校验后的 ZIP，由用户手动安装。下载不会写入安装记录。


本文件是插件管理的通用规则；插件存在专属 reference（`components/<插件ID>/reference.md`，随技能包提供）时，优先按其流程执行。

## 状态与文件

- 远端 `releases/components.json`：每个组件记录版本 `version`、仓库发行目录下载地址 `url`、SHA-256、内嵌 `changelog` 文本（最新 10 个版本）和可选的 `requires` 依赖。下载地址形如 `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/<id>/kcm-<id>-v<version>.zip`，不再依赖 GitHub Release，运行时直接从 `url` 下载并校验 SHA-256。
- 技能包只包含管理技能本身与 `components/<插件ID>/reference.md` 说明文档，不包含插件程序文件或适配器；插件只有在用户明确同意安装后才从注册表下载 ZIP，安装成功后本地管理文件保存到 `$KIMI_CODE_HOME/kcm/<插件ID>/adapter/`。
- 组件包内 `component.json`：组件适配器、运行依赖与特殊规则。
- 本机 `$KIMI_CODE_HOME/kcm/installed.json`：统一组件状态记录，每个组件保存 `{ version, status }`，状态为 `enabled`（已开启）、`disabled`（未开启）、`declined`（已拒绝）；没有记录的组件视为未安装。

`installed.json` 由执行器在操作成功后原子更新，不被远端注册表或客户端升级覆盖。实际文件、注入和服务状态由适配器另行检查；不一致时执行修复。

## 下载与校验

- 安装与更新先核对注册表、下载 ZIP 的 SHA-256 与包内 `component.json` 的 ID/版本，再执行适配器。
- 全量打包附带一份完整的 `SHA256SUMS`，覆盖统一命名的 4 个根资产（`kcm-web-v...zip`、`kcm-panel-v...zip`、`kcm-cli-v...zip`、`kimi-code-monitor-skill-v...zip` 桥接兼容包）与 5 个注册表组件包（`releases/<id>/kcm-<id>-v...zip`）。仓库入库清单 `releases/SHA256SUMS` 记录 `releases/` 下当前各目标 zip（含手动下载的 `releases/web/kcm-web-v...zip`、`releases/cli/kcm-cli-v...zip` 与两用的 `releases/panel/kcm-panel-v...zip`）。每行为 `<64 位小写 SHA-256><两个空格><仓库相对 POSIX 路径>` 并按路径排序；单项重打只原地更新对应行，不覆盖其他条目；注册表中的 `sha256` 必须与对应行一致。公告型 GitHub Release 由 `npm run announce` 发布，正文优先推荐用 Skill 更新并附提示词，附件只含技能、面板、Web、CLI 四个最新包（不含本表插件包）。

## 插件清单

可托管安装的组件包括`panel`（用量监控面板）、`pet`（桌面宠物，依赖 `panel`，代码随面板）、`preview`（文件预览增强）、`search`（全文搜索）。未安装组件只在用户确认后按注册表地址下载安装。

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

Windows 使用 `<技能目录>\scripts\run.cmd`。`kcmctl.mjs` 支持 `--json` 供程序读取（`status`/`list` 加 `--json` 才输出 JSON，生命周期动作本身即输出 JSON），`doctor.mjs`、`client-providers.mjs`、`refresh-stats.mjs` 输出文本报告（`client-providers` 仅错误信息走 stderr）。`kcmctl.mjs`、`doctor.mjs`、`refresh-stats.mjs` 加 `--app` 指定客户端位置；`client-providers.mjs` 不支持 `--app`，改用 `--port <端口>` 指定端口或用 `KIMI_CODE_HOME` 指定客户端数据目录。`install` 成功后插件直接启用；需要关闭时运行 `disable`。`pet` 要求 `panel` 已安装，安装前先满足依赖。用户拒绝安装某个未安装插件时运行 `decline`，将该插件状态记为 `declined`，后续不再重复询问当前版本。

返回约定：`kcmctl.mjs` 成功时退出码为 0，stdout 输出 JSON（含 `ok: true`，生命周期动作返回 `{ "ok": true, "id": ..., "enabled": ..., "uninstalled": ... }`，`status --json` 返回 `components` 状态表）；一般失败时 stdout 无结果 JSON，错误原因以 `FAIL  <原因>` 写入 stderr 且退出码非 0。`repair --all` 与 `update --all` 都做了单项失败隔离：部分失败时退出码为 1，stdout 仍输出 `{ "ok": false, "results": [...], "failed": [...] }`（`results` 为已成功项，`failed` 为 `{ id, error }` 列表）。

## 操作规则

- 未安装插件只展示，不自动下载或安装；只在用户明确要求或同意后执行 `install`。拒绝安装时执行 `decline <插件ID>`，状态显示为“已拒绝”。
- 关闭组件时保留程序和用户数据；普通组件卸载移除程序、注入、服务和登记，**用户数据默认保留**。
- **明确例外（宠物素材删除）**：宠物代码随面板，不单独拆除。关闭宠物保留素材；`kcmctl uninstall pet` 会先关闭宠物功能，再删除 `$KIMI_CODE_HOME/kcm/pets/` 中的已下载素材与配置，并清除 `desktop-dist/kcm/pet/` 运行素材、写入关闭配置，面板中的宠物代码保留。这是用户数据默认保留规则的明确例外，执行前必须明确告知用户素材将被删除。
- **面板联动清理**：`kcmctl uninstall panel` 会先对宠物拍快照与备份，再对宠物执行同等的关闭与素材/运行副本清理，随后卸载面板，全部成功后才移除两者的登记与缓存；若面板卸载或写账本失败，会回滚恢复宠物素材库、宠物运行副本、宠物适配器缓存与原账本记录。
- 直接运行补丁包 `install.sh --uninstall` / `install.cmd --uninstall` 只还原 `desktop-dist/index.html` 并删除 `desktop-dist/kcm/`（含运行副本），保留 `$KIMI_CODE_HOME/kcm/pets/` 长期素材库。

## 客户端升级后的恢复

客户端大版本更新可能删除注入文件，但不会删除 `installed.json` 和组件用户数据。运行 `kcmctl.mjs repair --all` 按依赖顺序（panel 优先）恢复已登记且未拒绝的插件组件（不含 `skill` 与 `declined`），或按组件执行 `repair <组件ID>`：

- 优先使用与登记版本匹配的本地缓存适配器与载荷；缓存缺失（如旧版迁移组件）时按注册表下载最新组件恢复（此兜底分支可能同时升级版本）；
- 已开启：恢复安装并保持开启；
- 已关闭：恢复程序但保持关闭（`repair` 会先快照，失败时回滚）；
- `repair --all` 对单组件失败隔离，部分失败时退出码非 0 但 stdout 输出逐项 JSON 结果；
- 未登记（`registered: false`，status 显示 not-installed）或已拒绝（declined）：不自动安装；
- status 中登记过但 `actual.status` 为 `wiped` 的组件（程序文件缺失或登记开启实际关闭）属于不一致状态，必须修复——这不代表用户没装过；
- `status` 中本地完全无缓存适配器文件的已登记组件（如刚执行 `migrate` 的健康迁移组件）返回 `ok: true`、`cacheMissing: true`、`actual.status: 'unverified'`，表示未做适配器深检而非异常；`doctor` 对此显示 INFO，不报组件 FAIL（已有缓存但版本与登记不匹配时仍按 `ok: false` 报异常）。
