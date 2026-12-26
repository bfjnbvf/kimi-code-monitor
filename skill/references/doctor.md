# 自检与诊断（面板或插件异常 / 显示不对）

`doctor.mjs` 先检查面板文件、注入、版本和本地服务，再通过 `kcmctl.mjs status --offline` 汇总组件实际状态。未登记安装的可选组件只显示信息；已关闭组件不要求注入（`installed.json` 登记 panel 为 `disabled`、或账本不可读但面板实际处于关闭状态时，`index.html` 无注入标签视为符合关闭预期，不报 FAIL）；本地无缓存适配器文件的已登记组件（`cacheMissing: true` / `actual.status: unverified`）只显示 INFO，不报组件 FAIL（缓存版本与登记不匹配除外）；登记过但程序文件缺失或登记开启实际关闭（`wiped`，常见于客户端更新后）会报 FAIL 并提示 `repair`，不能误报为最新。

诊断分两层：先外部（你能直接查的），再页面内（隔着墙，靠三层保险拿信息）。除首次生成状态记录外，只读诊断，任何修复动作先向用户说明再做。

## 第一层：外部检查（你直接跑）

```bash
# macOS / Linux（无系统 Node 也行——壳会借客户端自带的 Node）
bash <技能目录>/scripts/run.sh doctor.mjs
# Windows（cmd / PowerShell 均可）：
<技能目录>\scripts\run.cmd doctor.mjs
```

逐项 PASS/FAIL/WARN，每条 FAIL 自带建议动作。覆盖：客户端在场、补丁文件完整、注入标签与缓存参数一致、数据文件合法、本地服务在线且能伺服补丁文件、补丁版本。

常见结论 → 处置：

| doctor 结论 | 处置 |
|---|---|
| 补丁目录不存在 / 文件缺失 | 客户端更新清掉了（正常现象）→ 修复面板 |
| 组件登记开启但实际状态 wiped（程序文件缺失或注入缺失） | 客户端更新清掉了（正常现象）→ `kcmctl.mjs repair --all` 或 `repair <组件ID>` |
| 缓存参数过期 | 已登记面板运行 `bash <技能目录>/scripts/run.sh kcmctl.mjs repair panel` 刷新标签（未登记时用 `install panel`），用户重载客户端 |
| 本地服务不可达 | 客户端没在运行 → 请用户打开客户端再看 |
| 无历史数据文件 | 全新机器正常；否则对已登记面板运行 `repair panel` 补填 |
| 宠物长期库已开启但运行素材缺失 | 经 run 壳执行 `kcmctl.mjs repair pet`；不要重新下载素材 |
| 全部 PASS 但用户仍说显示不对 | 进入第二层 |

## 第二层：页面内状态（三层保险，逐层回退）

**保险一（最轻）：请用户复述面板的状态。** 消耗量模块若数据显示不出来，其位置会有一句状态（如「本地服务连接中，正在重试…」）和一行以「诊断：」开头的小字。请用户把那两行**复制给你**，按状态句与诊断串含义解读，通常一步定位。

**保险二：你直接看页面。** 用你能用的界面读取能力（如 Computer Use 一类的屏幕读取/操控技能），按需选择：
- 截图/读取侧栏底部面板区域，直接看状态句与诊断行；
- 打开开发者工具（macOS Cmd+Option+I，Windows F12 或 Ctrl+Shift+I）读 Console 的报错（红色条目，含 `panel-app.js` 字样的最有价值）。
能力不可用或读不到就立刻回退，不要反复尝试。

**保险三：请用户手动。** 引导用户打开开发者工具（macOS Cmd+Option+I，Windows F12 或 Ctrl+Shift+I）→ Console 标签 → 把红色报错复制给你。Rive 的 `wasm streaming compile failed … falling back` 是**无害警告**（有自动降级），不要当成故障。

## 定位后的修复

- 文件/标签/数据文件问题 → 已登记组件用 `bash <技能目录>/scripts/run.sh kcmctl.mjs repair panel`（或多组件 `repair --all`）修复；未登记面板走首装。
- 数据不涨或偏少 → 刷新本地统计。
- 页面内报错、本地无法修复的渲染层问题 → 收集信息并按下面的 GitHub issue 流程处理。

## GitHub issue 反馈

判断为面板或页面渲染缺陷且本地无法修复时，按 `.github/ISSUE_TEMPLATE/bug_report.yml` 的字段整理内容：客户端版本、面板版本、问题模块、现象与复现步骤、状态句与诊断串、Console 报错、运行环境。先征求用户同意，再打开 GitHub 新建 issue 页面或把整理好的内容提供给用户；由用户自行确认并提交，不代提交。
