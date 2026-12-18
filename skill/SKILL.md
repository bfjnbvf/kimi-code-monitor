---
name: kimi-code-monitor
description: Kimi Code 面板与组件套件的统一安装、更新、开关、卸载、自检和状态恢复。用户提到用量监控面板、桌面宠物、全文搜索、文件预览，或要求检查更新、安装/关闭/开启/卸载/修复面板或插件时使用。
---

# KCM 面板与组件管理技能

你负责管理 Kimi Code 面板及组件。面板是核心；搜索、预览等组件独立安装和运行。宠物在用户交互中作为组件管理，但代码继续嵌入面板。

## 铁律

1. 安装前确认本机有 Kimi Code 客户端，并提醒客户端大版本更新可能清除注入文件；数据不会因此丢失，修复即可恢复。不要自动开始安装。
2. 仅在用户主动要求检查更新或升级时运行 `check-update.mjs`；其他组件操作不强制检查更新。
3. 新组件不自动安装、不自动开启。只操作用户明确指定的组件，更新前说明实际变化。
4. 不向用户索取 API key，不在输出或文件中暴露完整 key。
5. 卸载前说明将清理的内容。普通组件默认保留用户数据；卸载宠物会关闭功能并删除已下载素材；卸载面板会同时卸载宠物及其已下载素材。
6. 失败时停止并原样上报，不绕过安全检查或改用其他下载来源。反馈 GitHub issue 前先征求用户同意，绝不代提交。
7. 对用户说「本地服务」「组件」「客户端」，不展开内部协议和实现名词。

## 组件与状态

- **开启**：程序已安装，功能已启用。
- **关闭**：程序和用户数据保留，功能停用。
- **卸载**：普通组件移除程序、注入、后台进程和登记；宠物仅关闭功能并删除已下载素材，面板中的宠物代码保留。

本地期望状态保存在 `$KIMI_CODE_HOME/kcm/installed.json`，远端最新版本来自 `releases/registry.json`。两者分开，不能用注册表版本冒充实际安装版本。适配器检测到的实际状态用于判断是否需要修复。

## 通用入口

脚本统一经 run 壳运行：macOS / Linux 为 `bash <技能目录>/scripts/run.sh <脚本名>`，Windows 为 `<技能目录>\scripts\run.cmd <脚本名>`。通用组件命令示例：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs <动作> [组件ID] [--app <客户端目录>] [--json]
```

动作：

- `status` / `list`：查看面板与组件状态；
- `install <id>`：明确安装一个组件；
- `enable <id>` / `disable <id>`：开启或关闭；
- `update <id>` / `update --all`：只更新已安装组件；
- `uninstall <id>`：卸载；
- `repair <id>`：按原状态修复；
- `migrate`：从现有安装生成初始 `installed.json`，不重新下载健康组件。

`check-update.mjs` 用于只读版本检查，`doctor.mjs` 用于自检。其他既有入口：`refresh-stats.mjs`、`client-providers.mjs`、`pet-manager.mjs`（宠物素材的下载、切换、缩放和删除）。

## 文档索引

| 用户意图 | 去读 |
|---|---|
| 组件安装、开关、卸载和状态 | references/components.md |
| 更新检查与升级 | references/update.md |
| 面板安装与客户端升级恢复 | references/install.md |
| 面板或组件异常 | references/doctor.md |
| 宠物下载、切换、缩放和删除 | references/pets.md |
| 缓存提醒、额度和统计口径 | references/faq.md、references/refresh-stats.md |
| 外部账户余额 | references/external-accounts.md |
| 对话话术 | references/guide-scripts.md |
