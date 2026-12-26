# 安装与重装面板

管理技能独立读取 `releases/skill.json`。六个组件读取 `releases/components.json`。旧版 Skill 15.1 继续读取兼容目录 `releases/registry.json`。把 3.8.1 的 Skill 14.2 升至 15.1 后，先执行 `kcmctl.mjs migrate`，再执行 `kcmctl.mjs update --all`。保留原有组件开关与用户数据。

Web、CLI 的 `installMode` 为 `download-only`。使用 `kcmctl.mjs download web` 或 `kcmctl.mjs download cli` 获取校验后的 ZIP，由用户手动安装。下载不会写入安装记录。


## 环境预检

- 确认本机有 Kimi Code 客户端；若 Agent 运行在客户端外，先说明将为这台电脑上的客户端安装面板。
- 提醒用户：客户端大版本更新可能清除面板注入文件，历史统计、界面偏好和宠物素材不会丢失，重装或修复即可恢复。取得安装同意后再开始。

## 首次切换到组件管理

旧版技能先按原有更新流程升级一次；新版技能首次使用组件管理时运行：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs migrate
```

执行器读取本机已有的面板版本、开关，以及宠物长期库和开关状态，生成 `$KIMI_CODE_HOME/kcm/installed.json`；健康的现有组件不重新下载，本地配置、宠物素材和统计数据保持原样。新版新增的预览、搜索插件不参与迁移，按首次使用引导在用户确认后安装。

## 安装 / 重装面板

> 开发提示：正常技能目录安装在用户目录下；若 `update skill` 或 `install skill` 报「目标技能目录位于 git 工作区内」，说明目标路径在源码仓库里，默认拒绝覆盖以防误毁开发目录。确认要覆盖该测试安装目标时，可设置环境变量 `KCM_ALLOW_DEV_SKILL_REPLACE=1` 重试。

未登记的首装（`installed.json` 中没有 `panel` 记录）使用 `install`：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs install panel --app "<客户端目录>"
```

已登记面板的重装、缓存标签过期或客户端升级后恢复使用 `repair`（多组件一并恢复用 `repair --all`）：

```bash
bash <技能目录>/scripts/run.sh kcmctl.mjs repair panel --app "<客户端目录>"
```

执行器读取 `releases/components.json`，校验 ZIP 的 SHA-256 与包内 `component.json`，完成后更新 `installed.json`。重装与修复均保留用户数据、页面里的布局与统计偏好，以及登记的开关状态。

## 安装后验证

1. 运行 `doctor.mjs`：

```bash
bash <技能目录>/scripts/run.sh doctor.mjs
```

自检覆盖客户端在场、面板文件完整、注入标签与缓存参数一致、数据文件合法、本地服务在线、面板版本有效。全部通过后提醒用户重载客户端（macOS `Cmd+R`，Windows `Ctrl+R`）。
2. 若自检失败或面板未出现：客户端未运行则请用户打开客户端；已登记面板文件缺失或标签过期则运行 `bash <技能目录>/scripts/run.sh kcmctl.mjs repair panel`（未登记时重跑 `install panel`）；其他异常转问题诊断流程处理。
3. 面板出现后先用一两句话介绍额度条、token 消耗和布局编辑，用户追问时再展开。同时说明客户端大版本更新后面板可能消失，修复或重新安装即可恢复，已有数据不受影响。

## 安装后的外部账户探测

安装或重装完成后运行一次：

```bash
bash <技能目录>/scripts/run.sh client-providers.mjs
```

向用户说明结果：已接入的供应商会在面板里显示余额；暂不支持余额查询的只在模块设置里注明原因；客户端托管账号的额度显示在面板顶部。不要向用户索取 key，脚本只报告供应商名称与域名。
