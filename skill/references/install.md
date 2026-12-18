# 安装、卸载与客户端升级恢复

## 0. 环境预检

安装前确认当前运行环境和本机 Kimi Code 客户端。若 Agent 运行在客户端外，先说明将为这台电脑上的客户端安装组件。客户端大版本更新可能清除注入文件，用户数据不会因此丢失，修复即可恢复。征得用户同意后再安装。

## 1. 首次切换到组件管理

旧版技能先按原有 `MAINTENANCE.md + Release` 流程正常更新。新版技能运行：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs migrate
```

执行器读取实际面板与宠物状态，生成 `$KIMI_CODE_HOME/kcm/installed.json`。健康的现有组件不重新下载或安装，本地配置、宠物素材和统计数据保持原样。

## 2. 安装组件

新组件默认不自动安装或开启。用户明确选择后运行：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs install <组件ID> --app "<客户端目录>"
```

执行器读取 `registry.json`、验证 ZIP 哈希和包内清单，完成安装与状态检查后更新 `installed.json`。宠物组件不会自动下载默认宠物，素材仍由用户从画廊选择。

## 3. 关闭与卸载

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs disable <组件ID>
bash <技能目录>/scripts/run.sh kcmctl.mjs uninstall <组件ID>
```

- 关闭：保留程序和用户数据。
- 普通组件卸载：移除程序、注入、后台进程和登记，用户数据默认保留。
- 宠物卸载：关闭功能，删除已下载素材和运行副本，面板代码保留。
- 面板卸载：先卸载宠物及其素材，再卸载面板。

卸载前必须向用户说明实际清理范围。

## 4. 客户端升级后的修复

面板修复或重装后，根据 `installed.json` 恢复组件：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs repair <组件ID>
```

已开启组件恢复安装并开启，已关闭组件恢复程序但保持关闭，未安装或已卸载组件不自动安装。完成后运行 `doctor.mjs`，并提醒用户重载客户端（macOS `Cmd+R`，Windows `Ctrl+R`）。
