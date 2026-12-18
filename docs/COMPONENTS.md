# KCM 组件规范

## 文件职责

- `releases/registry.json`：发布目录，记录组件最新版本、完整 commit、ZIP 路径、SHA-256 和 changelog 路径。
- `components/<id>/component.json`：组件自身的 ID、版本、适配器与特殊生命周期规则；构建时原样进入 ZIP。
- `~/.kimi-code/kcm/installed.json`：本机期望状态，由 `kcmctl` 在操作成功后原子更新。

## 注册表

```json
{
  "schemaVersion": 1,
  "repo": "https://github.com/bfjnbvf/kimi-code-monitor",
  "components": {
    "search": {
      "version": "0.1.0",
      "ref": "40位commit SHA",
      "payload": "releases/search/kcm-search-v0.1.0.zip",
      "sha256": "ZIP的64位SHA-256",
      "changelog": "components/search/CHANGELOG.md"
    }
  }
}
```

下载地址由仓库、`ref` 和 `payload` 推导。包内 ID 与版本必须与注册表一致。changelog 使用 `## vX.Y.Z` 标题，更新工具只提取本地版本到目标版本之间的条目。

## 组件清单与适配器

`component.json` 至少包含：

```json
{
  "id": "search",
  "name": "全文搜索",
  "version": "0.1.0",
  "adapter": { "runtime": "python", "entry": "install.py" },
  "defaultEnabled": false
}
```

适配器支持 `status / snapshot / restore / install / enable / disable / uninstall`。`repair` 由执行器根据期望开关组合调用。运行时目前支持 `node` 和 `python`。

适配器输出 JSON，至少包含 `ok`。`status` 应返回 `installed / enabled / status / version` 中适用于该组件的字段。快照只包含回滚需要的程序与配置，正常更新不覆盖用户数据。

特殊规则通过清单声明，例如宠物使用 `bundledWith: panel` 和 `uninstall: assets-only`。普通组件不得修改面板或其他组件的程序文件。

## 生命周期与故障隔离

- 新组件默认不自动安装或开启。
- 关闭保留程序与数据；普通卸载移除程序、注入、进程和登记，用户数据默认保留。
- 面板卸载前必须清理宠物及其已下载素材和运行副本。
- 下载先校验注册表和 ZIP 哈希，解压拒绝路径穿越，包内清单再次核对。
- 更新先执行到临时目录，成功后更新 `installed.json`；失败时恢复快照与旧记录。
- 客户端升级后按 `installed.json` 的期望开关修复，未安装组件不自动安装。

## 构建与发布

`node scripts/build-components.mjs` 根据组件清单生成独立 ZIP、计算哈希并更新注册表。组件资产随主仓库同一个 Release 发布，不要求每个组件单独创建 Release。发布前必须运行完整测试并确认注册表、包内清单和 SHA-256 一致。
