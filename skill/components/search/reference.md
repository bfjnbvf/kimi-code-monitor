# 全文搜索（search 插件）

本文件是插件 `search` 的专属 reference，优先按本文件流程执行。

全文搜索为 Kimi Code 的 `⌘K` 原生搜索面板补充对话正文检索，支持按搜索范围、时间、会话状态和消息角色筛选，并用“加载更多”分页查看结果。插件在用户确认安装后直接启用（需要关闭时执行 `disable`）；程序运行文件位于 `$KIMI_CODE_HOME/kcm/search/runtime/`，前端注入位于客户端 `desktop-dist/kcm-search/`，索引与设置保存在 `$KIMI_CODE_HOME/kcm/search/data/`。

## 会话自愈（v0.2.0 起）

- 安装/开启时自动向 `$KIMI_CODE_HOME/config.toml` 注册一段带 `# kcm-search:begin/end` 标记的 `SessionStart` 钩子（`config.toml` 不存在时自动以 0600 权限创建，首次修改前备份为 `config.toml.bak-kcs`），调用运行目录中的 `ensure.py`；客户端升级、重启或系统关机后首次打开时，会话一恢复即自动拉起搜索服务，不再需要手动修复。
- 若 `config.toml` 根表已存在内联/点键 `hooks`（如 `hooks = [...]`）或 `[hooks]` 普通表，为避免生成非法 TOML，安装/开启会明确报错并在改动 `index.html` 前中止（已有标记块则幂等跳过）；此时请手动改为 `[[hooks]]` 表格式后再安装。
- 关闭/卸载时按标记自动摘除钩子并清理本实例残留守护与服务进程；关闭期间钩子不会把服务重新拉起。钩子写入或摘除失败会报告失败，不会静默当作成功。
- 钩子并发安全：多个会话同时触发时通过 `$KIMI_CODE_HOME/kcm/search/data/supervisor.lock` 串行启动（最多等锁 4 秒，拿不到锁本次静默放行、不多开进程），并核对守护进程的 `client_pid` 与当前客户端一致（不一致时重启守护进程，目标 `client_pid` 缺失时保守复用）。服务健康时复用现有进程并唤醒，无周期性开销；钩子自身任何失败静默放行，不阻塞会话。
- 钩子块由组件管理，不要手动编辑其中的标记行；重复安装/修复不会写出重复块。

## 运行前提

- 需要运行中的 Kimi Code 客户端，以及 Python 3.9+；Python SQLite 必须支持 FTS5 trigram。
- macOS / Linux 使用 `python3`；Windows 依次尝试 `python3`、`python`、`py -3`。可用 `KCM_PYTHON` 指定解释器。
- 安装前会验证运行时并启动本地服务；验证或启动失败会中止，不写入“已启用”状态。此时先修复客户端或 Python 环境，再重试安装。

## 操作流程

统一经 run 壳调用 `kcmctl.mjs`：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs status
bash <技能目录>/scripts/run.sh kcmctl.mjs install search
bash <技能目录>/scripts/run.sh kcmctl.mjs enable search
```

- **查看状态**：`kcmctl.mjs status`。
- **安装**：`kcmctl.mjs install search`；安装后直接启用。
- **开启 / 关闭**：`kcmctl.mjs enable search` / `disable search`；开启注册页面注入与会话自愈钩子，关闭移除页面注入和自愈钩子并停止本地搜索服务，保留运行文件、索引、令牌和筛选设置。
- **更新**：`kcmctl.mjs update search`；先检查更新并征得用户同意。
- **客户端更新后修复**：`kcmctl.mjs repair search`；按原开关恢复，已关闭的保持关闭。
- **卸载**：`kcmctl.mjs uninstall search`；移除运行文件、页面注入、注入备份 `index.html.bak-kcs` 与会话自愈钩子并停止本地服务，保留 `$KIMI_CODE_HOME/kcm/search/data/` 中的索引、令牌和筛选设置。

Windows 将入口换成 `<技能目录>\scripts\run.cmd`；需要程序读取结果时加 `--json`，客户端不在默认位置时加 `--app "<客户端目录>"`。

## 验证与注意

- 每次操作后运行 `kcmctl.mjs status` 检查实际状态；安装、开启、关闭、更新、修复或卸载后提醒用户重载客户端（macOS `Cmd+R`，Windows `Ctrl+R`），否则搜索卡片不会出现或不会消失。
- 开启后首次搜索可能等待本地索引建立；索引只读取本机会话文件，不修改源会话数据。
- 关闭与卸载保留 `$KIMI_CODE_HOME/kcm/search/data/` 中的索引、服务令牌和筛选设置，不要删除这些用户数据。
