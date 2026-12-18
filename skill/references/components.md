# 组件管理

## 状态与文件

- 远端 `releases/registry.json`：最新版本、完整 commit、ZIP 路径、SHA-256 和更新说明路径。
- 组件包内 `component.json`：组件适配器、运行依赖与特殊规则。
- 本机 `$KIMI_CODE_HOME/kcm/installed.json`：用户选择安装的版本及期望开关状态。

`installed.json` 由执行器在操作成功后原子更新，不被远端注册表或客户端升级覆盖。实际文件、注入和服务状态由适配器另行检查；不一致时执行修复。

## 常用操作

统一使用 run 壳，macOS / Linux 示例：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs status
bash <技能目录>/scripts/run.sh kcmctl.mjs install search
bash <技能目录>/scripts/run.sh kcmctl.mjs disable search
bash <技能目录>/scripts/run.sh kcmctl.mjs enable search
bash <技能目录>/scripts/run.sh kcmctl.mjs update panel
bash <技能目录>/scripts/run.sh kcmctl.mjs repair panel
bash <技能目录>/scripts/run.sh kcmctl.mjs uninstall search
```

Windows 使用 `<技能目录>\scripts\run.cmd`。加 `--json` 供程序读取，加 `--app` 指定客户端位置。

## 操作规则

- 新组件只展示，不自动安装或开启。
- `update --all` 只处理已安装且可更新的组件。
- 安装或更新时先验证注册表、ZIP 哈希和包内清单，再执行适配器。
- 更新前快照用于失败回滚；正常更新不覆盖用户设置。
- 普通组件关闭时保留程序和数据，卸载时移除程序、注入、服务和登记，用户数据默认保留。
- 宠物代码随面板，不单独拆除。关闭宠物保留素材；卸载宠物关闭功能并删除已下载素材。
- 卸载面板前先卸载宠物及其已下载素材和运行副本，再卸载面板。

## 客户端升级后的恢复

客户端大版本更新可能删除注入文件，但不会删除 `installed.json` 和组件用户数据。面板修复后，按本机记录恢复组件：

- 已开启：恢复安装并保持开启；
- 已关闭：恢复程序但保持关闭；
- 未安装或已卸载：不自动安装。
