---
name: kimi-code-monitor
description: 管理 Kimi Code Monitor 的用量监控面板、桌面宠物、文件预览增强与全文搜索插件，提供 Web 扩展和 CLI HUD 下载，负责按需下载安装、配置、开关、更新、卸载与修复。面板展示 Kimi Code 客户端中的额度、token 消耗和本地统计，插件默认不安装且在用户确认后下载；当用户提到 Kimi Code Monitor、用量监控面板、桌面宠物、文件预览增强、全文搜索，或需要安装、配置、维护这些组件时使用。
---

# Kimi Code Monitor

本技能管理 Kimi Code 桌面客户端里的 Kimi Code Monitor 用量监控面板、桌面宠物及其他插件，覆盖安装、开启、关闭、卸载、更新、修复与问题诊断。

## 浏览器扩展与 CLI HUD

用户要求获取或更新 Web / CLI 时，运行下方统一入口加 `kcmctl.mjs download web --json` 或 `kcmctl.mjs download cli --json`。报告已校验的 ZIP 路径。Web 由用户解压后在浏览器扩展管理页加载，CLI 由用户解压并运行 `node scripts/install-cli-hud.mjs --width 120`。请勿代装、代卸、修改浏览器或终端配置，也不要把下载成功描述成安装完成。

## 执行约定

脚本统一通过 run 壳运行：macOS / Linux 为 `bash <技能目录>/scripts/run.sh <脚本名>`，Windows 为 `<技能目录>\scripts\run.cmd <脚本名>`。客户端在非默认位置时加 `--app <客户端目录>`（`client-providers.mjs` 不支持 `--app`，改用 `--port <端口>` 或 `KIMI_CODE_HOME` 环境变量指定数据目录）；`kcmctl.mjs`、`check-update.mjs` 与 `pet-manager.mjs` 支持 `--json` 供程序读取结果，`doctor.mjs`、`client-providers.mjs`、`refresh-stats.mjs` 输出文本报告（`client-providers` 仅错误信息走 stderr）。

组件期望版本与开关记录在 `$KIMI_CODE_HOME/kcm/installed.json`；实际状态用 `kcmctl.mjs status` 或 `doctor.mjs` 检查，不一致时用 `repair`。开启表示程序已安装且功能启用；关闭保留程序和数据；卸载移除程序、注入、后台进程和登记，普通插件默认保留用户数据。执行失败时停止当前操作并原样反馈错误信息，不绕过安全检查或更换下载来源。

## 与用户沟通

你面对的是 Kimi Code 桌面客户端的使用者。用户关心功能是否可用、数据是否安全以及操作会影响什么，不需要了解脚本、适配器、注入或本地服务实现。沟通时使用自然、礼貌、简洁的日常语言，先说明结论和用户能感知到的结果，再按需补充原因或下一步；遇到异常时先说清影响和用户需要做什么。

介绍功能时只讲与当前任务相关的部分，用户明确询问能力范围时再完整说明。涉及安装、更新、卸载或修复时，清楚说明将执行的操作和影响范围，例如卸载面板会同时清理宠物素材；对尚未支持的外部账户或功能，如实说明现状，不承诺未实现的计划或时间。语气保持平实，不夸大效果，也不使用绝对化的保证性表述。

## 一、面板安装与卸载

### 安装 / 重装 Kimi Code Monitor 面板

- **步骤**：
  1. 确认本机有 Kimi Code 客户端（若你运行在客户端外，先说明将为这台电脑上的客户端安装）；向用户说明客户端大版本更新可能清除面板注入文件，历史统计、界面偏好和宠物素材不会丢失，重装或修复即可恢复，并征得安装同意。环境预检与安装细节见 `references/install.md`。
  2. 区分首装与已登记恢复：未登记（`installed.json` 中无 `panel` 记录）时运行 `kcmctl.mjs install panel --app <客户端目录>`；已登记面板的重装、缓存标签过期或客户端升级后恢复运行 `kcmctl.mjs repair panel`（多个已登记组件需一并恢复时用 `kcmctl.mjs repair --all`）。旧版技能首次切换到组件管理时，先按 `references/install.md` 的迁移步骤运行 `kcmctl.mjs migrate`。
  3. 运行 `doctor.mjs` 验证安装或修复结果（检查项与异常处置见 `references/install.md`），提醒用户重载客户端（macOS `Cmd+R`，Windows `Ctrl+R`）。
  4. 引导用户查看面板：确认面板出现后，先用一两句话说明额度条、token 消耗和布局编辑等常用操作，用户追问时再展开；显示与使用细节见 `references/install.md`。
  5. 运行一次 `client-providers.mjs` 探测客户端已配置的供应商，并按 `references/install.md` 的三类结果向用户说明；用户没有配置外部供应商时可简短带过。

### 开启 / 关闭用量监控面板

- **步骤**：运行 `kcmctl.mjs disable panel` 或 `kcmctl.mjs enable panel`，再用 `kcmctl.mjs status` 确认实际状态。关闭保留程序与用户数据，重新开启后恢复显示。
- **注意**：用户要求关闭或隐藏面板时使用 `disable`；只有用户明确要求移除时才执行卸载。

### 卸载用量监控面板

- **步骤**：
  1. 向用户说明清理范围：面板程序会被移除，同时宠物及其已下载素材和客户端运行副本会一并清理，其他用户数据默认保留。清理规则见 `references/uninstall.md`。
  2. 用户确认后运行 `kcmctl.mjs uninstall panel`，再用 `kcmctl.mjs status` 或 `doctor.mjs` 确认结果。
  3. 卸载完成后简短告知用户页面已还原以及日后如何重新安装（见 `references/uninstall.md`）。
- **注意**：直接运行补丁包 `install.sh --uninstall` / `install.cmd --uninstall` 只还原页面并删除 `desktop-dist/kcm/`，不会删除 `$KIMI_CODE_HOME/kcm/pets/` 长期宠物素材库。

## 二、更新与修复

### 检查更新并升级面板

- **步骤**：
  1. 仅在用户主动要求检查更新或升级时运行 `check-update.mjs`；其他操作不需要检查更新。
  2. 向用户说明可更新的组件，以及对应更新说明中的实际变化（更新检查与 changelog 读取见 `references/update.md`）。
  3. 用户确认后按注意事项中的顺序更新检测到的技能、面板和插件（升级命令与顺序见 `references/update.md`）。
  4. 完成后再次运行检查，确认版本与实际开关状态，向用户汇报版本变化和本次实际更新内容。对检查结果中尚未安装且未被拒绝的插件，结合注册表中的 changelog 介绍用途并询问用户是否安装；用户同意后再执行安装，拒绝时运行 `kcmctl.mjs decline <插件ID>`。安装后直接启用，需要关闭时再询问用户。若更新包含新增功能，说明用途并询问用户是否开启。
- **注意**：
  - 同时需要更新技能、面板和插件时，顺序为：先更新技能并重新读取新文档，再更新面板，最后更新插件。
  - 更新前先说明变化并取得用户同意；已关闭的组件更新后保持关闭，不自动开启新功能。
  - 跨多个版本更新时，根据 changelog 汇总介绍主要更新，简洁说明，不要逐条罗列全部文字。
  - 本版新增插件不自动下载或安装，只在用户明确同意后安装；用户拒绝后将插件状态记为 `declined`，后续不再重复展示当前版本。

### 客户端更新后修复面板

- **步骤**：
  1. 运行 `doctor.mjs` 检查面板状态（恢复检查与处理见 `references/repair.md`），并运行 `kcmctl.mjs status` 查看已安装插件及期望开关。若技能也需要更新，先按「检查更新并升级面板」更新技能并重新读取新文档，再继续修复。
  2. 运行 `kcmctl.mjs repair --all`：按依赖顺序（panel 优先）恢复 `installed.json` 中已登记且未拒绝的插件组件（不含 `skill` 与 `declined`）；修复范围与恢复规则见 `references/repair.md`。
  3. 修复范围的判读以登记状态为准：`status` 中登记过（`registered: true`）但 `actual.status` 为 `wiped` 的组件表示装过、程序被客户端更新清除或注入缺失，必须修复；`not-installed`（未登记）或 `declined`（用户拒绝过）的组件不自动安装。原先开启的继续开启，原先关闭的保持关闭。
  4. `repair --all` 对单组件失败做隔离，其余组件继续执行；部分失败时退出码非 0，但 stdout 仍输出含逐项结果与 `failed` 的 JSON，据此汇报失败组件并处理。
  5. 再次运行 `doctor.mjs` 和 `kcmctl.mjs status` 确认状态；仅在缓存缺失的兜底下载分支可能导致修复后面板或插件版本高于修复前，此时向用户说明本次实际更新内容（见 `references/repair.md` 的版本升级说明）。最后提醒用户重载客户端，并向用户说明客户端升级清除了注入文件，已有数据和素材仍然保留。
- **注意**：
  - 涉及技能、面板和插件时，沿用更新流程的顺序：先技能、再面板、最后插件。
  - 缺缓存兜底分支顺带完成版本升级时，无需再次征求用户同意；原插件开关状态保持不变。

## 三、插件管理

### 插件安装、开关、更新与卸载

- **步骤**：
  1. 运行 `kcmctl.mjs status` 或 `kcmctl.mjs list` 查看插件与实际状态。
  2. 按用户请求运行 `kcmctl.mjs` 对应动作：`install <插件ID>`、`update <插件ID>`、`uninstall <插件ID>`、`enable <插件ID>`、`disable <插件ID>` 或 `repair <插件ID>`。通用规则与清理范围见 `references/components.md`，更新检查与确认流程见 `references/update.md`。
  3. 若 `components/<插件ID>/reference.md` 存在（插件专属 reference），同时按该文档执行插件特有的操作；插件专属的安装、切换、缩放、删除与恢复流程均以该文档为准。
  4. 操作后运行 `kcmctl.mjs status` 或 `doctor.mjs` 验证实际状态。
- **注意**：
  - 技能包只包含管理技能本身与插件说明文档，不包含插件程序文件；插件在用户明确确认后才通过 `install` 从注册表中的地址下载安装。
  - 若插件存在专属 reference（`components/<插件ID>/reference.md`），优先以专属 reference 的流程为准；`references/components.md` 与 `references/update.md` 作为通用规则补充。
  - `pet` 依赖 `panel`：面板尚未安装时，先说明依赖并询问是否先安装面板；`preview` 与 `search` 不依赖面板。
  - 只操作用户明确指定的插件；安装后直接启用，需要关闭时再执行 `disable`。用户拒绝安装某个未安装插件时，运行 `kcmctl.mjs decline <插件ID>` 记录到本地，避免后续更新重复询问。
  - 关闭插件保留程序和用户数据；卸载前向用户说明清理范围，普通插件默认保留用户数据，特殊清理规则见 `references/components.md`。
  - 更新前先说明版本变化并征得用户同意；`update --all` 只处理已安装且可更新的组件（部分失败时退出码为 1，stdout 输出 `{ "ok": false, "results": [...], "failed": [...] }`）；单个 `update <组件ID>` 在本地版本高于远端时不降级、不改动账本。

## 四、问题诊断

### 面板异常与数据问题诊断

- **步骤**：
  1. 运行 `doctor.mjs` 做只读自检（检查项、常见结论与页面内排查见 `references/doctor.md`）。
  2. 状态句与诊断串按 `references/status-dictionary.md` 判读；本地统计缺失或数字不涨时，按 `references/refresh-stats.md` 运行 `refresh-stats.mjs`。
  3. 本地无法修复的面板或页面缺陷，按 `references/doctor.md` 的反馈流程收集信息，征得用户同意后由用户提交 GitHub issue。
- **注意**：先只读诊断再修复；需要修复面板或插件时转对应功能域。

### 外部账户与使用答疑

- **步骤**：外部账户或余额异常时运行 `client-providers.mjs`，按 `references/external-accounts.md` 说明结果；统计口径、显示问题、缓存提醒、布局语言和隐私等使用问题按 `references/faq.md` 回答，涉及状态句时结合 `references/status-dictionary.md` 解释。
- **注意**：供应商 key 由客户端配置提供，不向用户索取，不在输出或文件中显示完整 key。
