# Kimi Code 桌面端 · 用量面板补丁（Light 版）

> 状态：首版完成，本机实测中。补丁包与 Chrome 扩展同仓库同源码（`src/panel-app/`），一次改动两侧同时生效。
>
> **推荐的完整流程是技能**：把 README 头部的提示词发给桌面客户端里的 Kimi——它会按 [docs/SKILL-INSTALL.md](SKILL-INSTALL.md) 装好 `kimi-code-monitor` 运维技能（Release 技能包，固定名），再按技能引导完成面板安装、自检、答疑与外部账户配置（技能文档见 `skill/SKILL.md`）。本文的下述提示词是"不带技能"的裸安装方式，功能等价、体验朴素。

## 这是什么

把 Kimi Code Monitor 的侧栏面板以**补丁**形式装进 Kim Code 桌面客户端：会话侧栏底部显示额度、token、缓存命中、速度、按天消耗图表与吉祥物。不改客户端代码逻辑，只往 `Contents/Resources/desktop-dist/` 放一个 `kcm/` 目录并在 `index.html` 注入一行 `<script>` 标签；原始 `index.html` 自动备份，`--uninstall` 可完整还原。

**分发方式：提示词。** 把下面的安装提示词发给桌面客户端里的 Kimi Code，它自己下载、解压、执行安装脚本。客户端自动更新会整体替换 `desktop-dist`（补丁随之消失，属预期），把同一段提示词再发一遍即可重装。

## 数据来源（三层）

1. **实时**：面板直连客户端内嵌的本地服务（kap-server），WS 事件流 + REST 轮询，与客户端页面同机回环。另有两类明确的外发请求：安装时使用本机 access token 请求 `https://api.kimi.com/coding/v1/usages` 获取加油包余额；外部账户模块开启时，每 60 秒读取客户端已配置的供应商 key 并请求对应厂商的官方余额端点。凭据只进请求头，不写进快照或日志；收起外部账户模块可停止厂商余额轮询；
2. **页内增量磁盘扫描（30 天 / 24h 主数据源）**：面板页面内复用与扩展相同的增量扫描函数（`cli-usage.js` 的 `scanFile` 等），经 kap 官方 `/api/v1/fs:browse` 与 `/api/v1/fs:content`（HEAD + Range，Bearer token 从页面 localStorage `kimi-web.server-credential` 读取，仅放请求头）读取 `~/.kimi-code/sessions` 各 `wire.jsonl` 的新增字节，覆盖所有会话与子代理。索引（每文件 offset 与分天/分时桶）存 IndexedDB，重开页面从书签续扫；每分钟与额度同拍的心跳做一次增量扫描（只查活跃集合、冷会话小批轮转），主代理轮结束 2 秒去抖补扫一次，`daily` 与 `hourly` 直接以磁盘汇总结果覆盖刷新，不启动任何外部扫描进程；
3. **历史快照与页内积累（兜底）**：安装时 `install.mjs` 全量扫描生成 `usage-daily.js` 预填历史，扫描器首次出结果前作为初始底数；页内 localStorage 按天积累与快照取 `max` 的合并只在增量扫描未就绪时启用，扫描接管后静态快照不再覆盖图表。

## 安装提示词

正式版（v3.5.0 起可直接复制）：

```text
请帮我安装 Kimi Code 桌面客户端的用量监控面板补丁：

1. 下载补丁包（仓库发行目录版本化直链，无需 GitHub Release）：
   https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/panel/kcm-panel-v4.0.1.zip
2. 下载发行清单 SHA256SUMS：https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/SHA256SUMS 。macOS 执行 shasum -a 256 kcm-panel-v4.0.1.zip（或把 zip 放到本地 releases/panel/ 目录结构下后执行 shasum -a 256 -c SHA256SUMS --ignore-missing），Windows 执行 Get-FileHash .\kcm-panel-v4.0.1.zip -Algorithm SHA256，将结果与清单中 releases/panel/kcm-panel-v4.0.1.zip 对应行比较；再确认 zip 能列出 install.mjs、install.sh、install.cmd、client-app.mjs、scan.mjs、fetch-wallet.mjs、kcm/。页面 URL 里的短哈希只用于缓存失效，不能替代 SHA-256 校验
3. 解压到一个临时目录
4. 在该目录执行：bash install.sh（Windows：install.cmd；客户端不在默认位置时追加 --app "<客户端目录>"）。不需要安装 Node——壳会优先借客户端自带的 Node，系统有 Node 也可用
5. 完成后把这些告诉我：
   - 安装器的完整输出
   - 客户端版本（macOS：/Applications/Kimi Code.app/Contents/Info.plist 的 CFBundleShortVersionString；Windows：安装目录里 Kimi Code.exe 的文件版本）
   - 若弹出了系统权限确认框，弹的是什么、你怎么处理的
6. 提醒我重载客户端（macOS Cmd+R，Windows Ctrl+R），面板会出现在会话侧栏底部

要求：只运行补丁包里的安装入口（macOS `bash install.sh` / Windows `install.cmd`，它们只改 desktop-dist 并自动备份）；任何一步失败都不要尝试其他修改，把报错原样告诉我。
```

本机测试版（未发布前，把第一二步换成本地路径）：

```text
请帮我安装 Kimi Code 桌面客户端的用量监控面板补丁：

1. 补丁包在本地：<本机仓库绝对路径>/releases/panel/kcm-panel-v4.0.1.zip（把尖括号占位替换为仓库在本机的实际路径）
2. 解压到一个临时目录，在其中执行：bash install.sh（Windows：install.cmd）。不需要系统 Node（安装入口会借客户端自带的 Node）
3. 完成后把这些告诉我：安装器的完整输出、客户端版本（macOS 读 Info.plist 的 CFBundleShortVersionString；Windows 读 Kimi Code.exe 的文件版本）、是否弹出权限确认
4. 提醒我重载客户端（macOS Cmd+R，Windows Ctrl+R）

要求：只运行补丁包里的安装入口（macOS `bash install.sh` / Windows `install.cmd`）；任何一步失败都不要尝试其他修改，把报错原样告诉我。
```

## 卸载提示词

```text
请卸载 Kimi Code 桌面客户端的用量面板补丁：在之前解压的补丁目录执行 bash install.sh --uninstall（Windows：install.cmd --uninstall），把输出告诉我，并提醒我重载客户端（macOS Cmd+R，Windows Ctrl+R）。如果找不到原目录，重新下载/解压同一个补丁包后执行同样命令即可。
```

## 卸载与数据保留

- 直接执行补丁包 `install.sh --uninstall` / `install.cmd --uninstall`：从 `index.html.bak-kcm` 还原 `desktop-dist/index.html`（无备份时仅移除注入行），并删除整个 `desktop-dist/kcm/` 补丁目录（含其中的宠物运行副本）。
- 面板写在页面 localStorage 中的布局配置与按天积累数据保留在客户端用户数据目录，裸补丁卸载不会清除，重装后继续按新语义合并使用。
- 裸补丁卸载**不会**删除长期宠物库 `$KIMI_CODE_HOME/kcm/pets/`（默认 `~/.kimi-code/kcm/pets/`）。若通过运维技能执行 `kcmctl.mjs uninstall pet` 或 `kcmctl.mjs uninstall panel`，则会先关闭宠物并删除已下载素材与运行副本——这是组件管理「用户数据默认保留」的明确例外，执行前技能会说明实际清理范围（见 [docs/COMPONENTS.md](COMPONENTS.md)）。

## 明确不做 / 边界

- 不修改客户端程序逻辑（app.asar 不动），只放静态资源 + 一行 script 标签；
- 注入面板的配置存页面 localStorage，与 Chrome 扩展的配置互不相通；
- 安装零前提：只需要装了客户端（安装入口优先借客户端自带的 Node）。没有 sessions 目录的机器跳过预填，面板从安装时刻开始积累（面板锁位会如实显示「统计积累中」与状态行）；
- 客户端大版本更新若改动侧栏 DOM 或本地服务接口，面板可能挂载失败（表现为不显示，无残缺 UI）——把安装提示词再发一遍，智能体会报告客户端版本，等待适配。
