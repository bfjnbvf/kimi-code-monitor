# 卸载面板

## 清理范围

`kcmctl.mjs uninstall panel` 会先对宠物执行同等的关闭、素材与运行副本清理，再卸载面板，并移除宠物与面板登记：

- 面板程序文件、注入标签和运行配置被移除，客户端页面还原；
- 宠物从长期素材库 `$KIMI_CODE_HOME/kcm/pets/` 删除已下载素材与配置，客户端 `desktop-dist/kcm/pet/` 运行副本一并删除；面板中的宠物代码保留；
- 其他用户数据默认保留：页面里攒的统计数据和布局偏好留在客户端存储里，重新安装后可继续使用。

直接运行补丁包 `install.sh --uninstall` / `install.cmd --uninstall` 只还原 `desktop-dist/index.html` 并删除 `desktop-dist/kcm/`（含宠物运行副本），不会删除 `$KIMI_CODE_HOME/kcm/pets/` 长期宠物素材库。

## 执行

先向用户说明上述清理范围并取得确认，再运行：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs uninstall panel
```

完成后确认状态：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs status --offline
bash <技能目录>/scripts/run.sh doctor.mjs
```

告知用户页面已还原；若日后需要恢复，可按安装流程重新安装。留在客户端里的显示偏好可在客户端设置中清除页面数据。
