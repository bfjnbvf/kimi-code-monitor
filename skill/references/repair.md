# 客户端更新后修复面板

客户端大版本更新可能清除注入文件，但不会删除 `$KIMI_CODE_HOME/kcm/installed.json`、统计数据、布局偏好和宠物素材。按以下顺序恢复。

## 1. 只读检查

```bash
bash <技能目录>/scripts/run.sh doctor.mjs
bash <技能目录>/scripts/run.sh kcmctl.mjs status
```

确认面板文件、注入和本地服务状态，以及 `installed.json` 中已安装的插件和期望开关。若技能本身也需要更新，先更新技能并重新读取新文档，再继续修复。

## 2. 修复面板

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs repair panel
```

修复使用当前技能包内的面板安装适配器与载荷（或对应版本缓存）。如果其中版本高于客户端里原来的面板版本，修复会顺带升级面板：

- 旧版文件已被客户端更新清除，修复不再二次征求用户同意；
- 修复完成后读取对应更新说明，向用户说明实际升级了哪些内容；
- 统计、布局偏好等用户数据保留。

## 3. 恢复已安装插件

对 `kcmctl.mjs status` 中已安装的插件逐个执行：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs repair <插件ID>
```

- 原先开启的插件继续开启，原先关闭的保持关闭；
- 未安装或已卸载的插件不自动安装；
- 宠物修复从长期素材库恢复，不重新下载素材；具体插件的恢复细节按其专属 reference 执行；
- 同时涉及技能、面板和插件时，顺序为：先技能、再面板、最后插件。

## 4. 验证与收尾

再次运行：

```bash
bash <技能目录>/scripts/run.sh doctor.mjs
bash <技能目录>/scripts/run.sh kcmctl.mjs status
```

确认面板和各插件状态正常、开关符合原状态，并提醒用户重载客户端（macOS `Cmd+R`，Windows `Ctrl+R`）。向用户说明客户端升级清除了注入文件，已有数据与素材仍然保留。若仍有异常，转问题诊断流程。
