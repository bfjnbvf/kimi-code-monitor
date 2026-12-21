# 文件预览增强（preview 插件）

本文件是插件 `preview` 的专属 reference，优先按本文件流程执行。

文件预览增强为 Kimi Code 客户端提供 DOCX、Excel、音频和视频的原生预览与划词引用。插件在用户确认安装后直接启用（需要关闭时执行 `disable`）；程序文件位于客户端 `desktop-dist/kfp/`，通过 `/kfp/kfp.js` 注入客户端 `index.html`。

## 操作流程

统一经 run 壳调用 `kcmctl.mjs`：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs status
bash <技能目录>/scripts/run.sh kcmctl.mjs install preview
bash <技能目录>/scripts/run.sh kcmctl.mjs enable preview
```

- **查看状态**：`kcmctl.mjs status`。
- **安装**：`kcmctl.mjs install preview`；安装后直接启用。
- **开启 / 关闭**：`kcmctl.mjs enable preview` / `disable preview`；关闭会移除页面注入标签，保留程序、预览历史与设置。
- **更新**：`kcmctl.mjs update preview`；先检查更新并征得用户同意。
- **客户端更新后修复**：`kcmctl.mjs repair preview`；按原开关恢复，已关闭的保持关闭。
- **卸载**：`kcmctl.mjs uninstall preview`；移除 `desktop-dist/kfp/`、注入标签和备份 `index.html.bak-kfp`，保留预览历史（`kfp-history` IndexedDB）与预览设置。

Windows 将入口换成 `<技能目录>\scripts\run.cmd`；需要程序读取结果时加 `--json`，客户端不在默认位置时加 `--app "<客户端目录>"`。

## 验证与注意

- 文档不超过 10 MB 时自动完整预览；10–50 MB 由用户点击“仍要预览”后加载；超过 50 MB 默认使用系统应用打开。未声明长度的下载在阈值处中止，不会先完整缓冲再检查。
- 音频和视频使用本机下载端点流式播放，不创建完整文件 Blob。
- 每次操作后运行 `kcmctl.mjs status` 检查实际状态；安装、开启、关闭、更新、修复或卸载后提醒用户重载客户端（macOS `Cmd+R`，Windows `Ctrl+R`）。
- 关闭与卸载保留 `kfp-history` IndexedDB 中的预览历史和预览设置，不要删除这些用户数据。
- 统一使用 `kcmctl` 适配器，不执行旧版独立安装脚本。
