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
