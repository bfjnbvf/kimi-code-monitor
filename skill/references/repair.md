# 客户端更新后修复面板

客户端大版本更新可能清除注入文件，但不会删除 `$KIMI_CODE_HOME/kcm/installed.json`、统计数据、布局偏好和宠物素材。按以下顺序恢复。

## 1. 只读检查

```bash
bash <技能目录>/scripts/run.sh doctor.mjs
bash <技能目录>/scripts/run.sh kcmctl.mjs status
```

确认面板文件、注入和本地服务状态，以及 `installed.json` 中已安装的插件和期望开关。若技能本身也需要更新，先更新技能并重新读取新文档，再继续修复。

## 2. 修复面板与所有已登记组件

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs repair --all
```

一条命令按依赖顺序（panel 优先，pet 等其余组件随后）恢复 `installed.json` 中登记的所有组件。修复使用当前技能包内的面板安装适配器与载荷（或对应版本缓存）。如果其中版本高于客户端里原来的面板版本，修复会顺带升级面板：

- 旧版文件已被客户端更新清除，修复不再二次征求用户同意；
- 修复完成后读取对应更新说明，向用户说明实际升级了哪些内容；
- 原先开启的组件继续开启，原先关闭的保持关闭；登记为 `declined`（用户拒绝安装）的组件不恢复；
- 统计、布局偏好等用户数据保留。

## 3. 状态判读：登记状态 vs 实际状态

`kcmctl.mjs status` 中每个组件有两层状态，修复范围一律以登记状态为准：

- 顶层 `status`（up-to-date / update / not-installed / declined）来自 `installed.json` 登记与远端版本比对，回答「装没装过、要不要更新」。其中 `not-installed` 仅表示**从未登记安装**，`declined` 表示用户明确拒绝过；
- `actual.status` 来自对客户端程序文件与注入标签的在场检查，回答「程序现在是否在场」。登记过（`registered: true`）但实际 `wiped` 表示**装过、但程序文件缺失（客户端更新清除）或登记开启实际关闭（注入缺失）——属于不一致状态，必须修复**；
- 客户端更新后所有被注入组件的 `actual` 都可能同时缺失，属预期现象，不代表用户没装过；
- 未登记（`registered: false`）或 `declined` 的组件不自动安装。

单个组件的修复仍用 `kcmctl.mjs repair <组件ID>`；宠物修复从长期素材库恢复，不重新下载素材；具体插件的恢复细节按其专属 reference 执行。同时涉及技能、面板和插件时，顺序为：先技能、再面板、最后插件。

## 4. 验证与收尾

再次运行：

```bash
bash <技能目录>/scripts/run.sh doctor.mjs
bash <技能目录>/scripts/run.sh kcmctl.mjs status
```

确认面板和各插件状态正常、开关符合原状态，并提醒用户重载客户端（macOS `Cmd+R`，Windows `Ctrl+R`）。向用户说明客户端升级清除了注入文件，已有数据与素材仍然保留。若仍有异常，转问题诊断流程。

## 5. 可选：开启自动补回守护（macOS，默认关闭）

上面第 1–4 节是手动修复。若用户希望「以后客户端更新把面板冲掉时自动补回来、不用每次来找 Agent」，可开启**自愈守护**（launchd 后台任务 `com.kimi.kcm.selfheal`）。**默认关闭，只在用户明确同意后开启；未开启时不写 plist、不跑后台进程。**

统一经 run 壳调用 `kcmctl.mjs`：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs selfheal enable            # 开启（默认 auto：前台自动重载，后台发通知）
bash <技能目录>/scripts/run.sh kcmctl.mjs selfheal enable --reload never  # 只自动补文件，不模拟按键也不发通知
bash <技能目录>/scripts/run.sh kcmctl.mjs selfheal status            # 只读状态（含最近一次巡检结果）
bash <技能目录>/scripts/run.sh kcmctl.mjs selfheal disable           # 关闭守护，已补好的面板与插件保留
```

### 行为边界

- **每 30 秒一轮纯离线检查**：读取 `installed.json` 与本地程序文件状态（`status --offline`），不发网络请求，有目录锁防止重叠执行。
- **只修「被冲掉」的组件**：只处理已登记（`registered: true`）且 `actual.status` 为 `wiped` 的组件（如面板、文件预览、全文搜索等），按 panel 优先顺序逐个调用官方 `repair`（使用本地缓存适配器），**已关闭的组件不会被开启，未安装或 `declined` 的组件不会被安装**。技能本体不在守护范围内。
- **不后台升级或下载**：组件适配器不在本地缓存时跳过该项并记入巡检记录（`last-tick.json` 的 `errors`），提示用户手动运行 `kcmctl.mjs repair <id>`，绝不擅自下载新版本。
- **补回后刷新页面**：默认 `auto`——仅在客户端位于前台时模拟一次 `Cmd+Shift+R`（强制刷新可绕过页面缓存，避免普通 `Cmd+R` 仍读到旧 `index.html`）；不在前台或无辅助功能权限时发送系统通知提醒按 `Cmd+Shift+R`。`--reload never` 则完全不模拟按键、不发通知。
- **跨技能更新存活**：后台任务调用当前技能目录中的 `run.sh` 与 `kcmctl.mjs`（固定路径），正常技能升级后路径不变；日志与最近巡检结果保存在 `$KIMI_CODE_HOME/kcm/selfheal/`。
- **适用边界**：当前仅支持 macOS；Windows 或其他平台开启会明确报不支持。它只负责程序文件与注入标签的补回，不处理「文件齐全但渲染异常」的问题（转问题诊断流程）。

