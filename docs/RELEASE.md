# 发行与发布流程

每个交付物拥有独立的版本号和唯一的版本真源。日常更新某个组件、Web 扩展或 CLI HUD 时，**不需要创建 GitHub Release**，也不依赖任何统一主版本号；通过一条命令更新 `releases/` 下的对应产物与索引后推送 `main`，即可经仓库 raw 直链生效（raw 地址前缀为 `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/`）。需要发 GitHub Release 时也可以发，但它不是日常分发的前提；只为帮助旧版技能过渡而发的 Release 称为「过渡 Release」。

## 版本真源（解耦，各自独立）

| 交付物 / target | 版本唯一真源 | 版本派生产物 | 更新日志文件 |
|---|---|---|---|
| Chrome Web 扩展（`web`） | `manifest.json` `version` | 根 `kimi-code-monitor-web-v<version>.zip`、`releases/web/kimi-code-monitor-web-v<version>.zip`；脚本同步 `package.json` 与 `package-lock.json` 两处版本 | 根 `CHANGELOG.md` |
| CLI HUD（`cli`） | `src/cli-hud/version.json` | 根 `kimi-code-monitor-cli-v<version>.zip`、`releases/cli/kimi-code-monitor-cli-v<version>.zip` | `src/cli-hud/CHANGELOG.md` |
| 面板（`panel`） | `components/panel/component.json` `version` | `releases/panel/kcm-panel-v<version>.zip`、面板 `kcm/VERSION`、注册表 `panel.version` | `components/panel/CHANGELOG.md` |
| 桌面手动补丁（随 `panel` 产出） | 共用 `panel` 版本（同一份 `stagePanelPayload` 载荷） | `releases/desktop/kimi-code-monitor-desktop-v<version>.zip` 与根 `kimi-code-monitor-desktop-v<version>.zip` 内的 `kcm/VERSION` | `components/panel/CHANGELOG.md` |
| 技能（`skill`） | `components/skill/component.json` `version` | `releases/skill/kcm-skill-v<version>.zip`、注册表 `skill.version`、包内 `component.json.version` | `components/skill/CHANGELOG.md` |
| 宠物 / 预览 / 搜索 | 各自 `components/<id>/component.json` `version` | `releases/<id>/kcm-<id>-v<version>.zip` 与注册表对应项 | `components/<id>/CHANGELOG.md` |

注意两条硬规则：
1. **注册表 `version` 必须与包内 `component.json.version` 一致**：`kcmctl.mjs` 下载后强制校验两者相等；面板的 `kcm/VERSION` 也必须等于 `panel` 组件版本（客户端本地版本由 `readPanelVersion` 读它）。
2. **Web 与 CLI 不放进 `registry.components`**：`registry` 只管理 `kcmctl` 组件。`web` / `cli`（以及随面板产出的 `desktop` 手动补丁）通过 `releases/web/`、`releases/cli/`、`releases/desktop/` 下的版本化 zip 和 README / 安装文档里的 raw 直链分发。文档中只写 zip 文件名、下载 URL 和清单名 `SHA256SUMS`，**绝不写 zip 的哈希值**（Web zip 内嵌 `README.md`、CLI zip 内嵌 `docs/CLI-HUD.md`，写入哈希会造成循环依赖）。

## 单目标独立发版（日常默认方式，不发 GitHub Release）

使用统一脚本 `scripts/release.mjs`：

```bash
npm run release -- <target> [--bump patch|minor|major | --version x.y.z] [--note 文本]... [--allow-same] [--install-local] [--dry-run]
```

`target` 支持：`web`、`cli`、`panel`、`pet`、`preview`、`search`、`skill`（`panel` 会同时重打对应版本的手动桌面补丁 zip 并更新 `DESKTOP-PATCH.md` 链接，无需单独 `desktop` 目标）。

示例：

```bash
# 只发 Web 扩展补丁版本（例如只改扩展后台代码）
npm run release -- web --bump patch --note "修复 OAuth 授权页域名白名单"

# 只发某个插件组件
npm run release -- pet --bump patch --note "修复素材列表刷新"

# 只发技能组件（不动 MAINTENANCE.md）
npm run release -- skill --bump patch --note "改进更新说明汇总" --install-local
```

### 脚本自动完成的事
1. 计算新版本（默认 `--bump patch`；显式 `--version` 或递增后的版本默认必须严格大于当前版本，重发未正式发布的同版本需显式加 `--allow-same`）。
2. 只改目标版本真源文件和对应 CHANGELOG（`--note` 可传多次；同版本已有标题时在该节内追加条目），同步目标文档里的 raw 下载链接（`web` 同步 README、`cli` 同步 README 与 `docs/CLI-HUD.md`、`panel` 同步 `docs/DESKTOP-PATCH.md`）。文档链接在打包**之前**更新，保证 zip 内嵌文档也是新链接。
3. 只暂存并打包目标 zip（`web`/`cli` 会先执行各自构建脚本；`preview` 会先构建 `kfp.js`），并在临时目录核对 zip 内版本字段（`component.json` / `kcm/VERSION` / `manifest.json`）。
4. 组件目标只替换 `releases/registry.json` 中 `components.<id>` 一项（`version` / `url` / `sha256` / `changelog` / `requires`），其余组件条目原样保留，并用 `parseRegistry` 校验全表。
5. 以作用域模式局部更新入库的 `releases/SHA256SUMS`（只动目标目录的行），并全量校验其中每一行与磁盘 zip 哈希一致。
6. **绝不修改 `skill/MAINTENANCE.md`**，因此非 skill 目标升版不会改变技能 zip 的字节或哈希；除 `panel` 同步产自己的手动桌面补丁外，不重打任何未升版组件 zip。
7. 任一步失败自动回滚所有已改文本/清单文件并清理本次新建 zip，不留半更新状态。

脚本只改本地工作区文件，**不会自动 `git commit`、`git push` 或创建 GitHub Release**。验证通过后提交并推送 `main`，GitHub 上 raw 地址即随之生效（raw CDN 可能有分钟级缓存延迟；旧版本 zip 保留在 `releases/` 目录中，避免缓存错位期间旧注册表 URL 404）。

### `--install-local` 本地隔离实测
传 `--install-local` 时，脚本在临时目录中配对设置：
- `KCM_REGISTRY_FILE=<仓库绝对路径>/releases/registry.json`
- `KCM_PACKAGE_ROOT=<仓库绝对路径>`（`kcmctl` 按 URL 中 `releases/...` 相对路径读取本地刚打好的 zip，同时仍核对注册表 sha256）
- 隔离的 `KIMI_CODE_HOME` / `HOME` / `USERPROFILE` 与包含 `index.html` 的假 `desktop-dist`（经 `--app` 传入），并清除 `KCM_COMPONENTS_SRC`、`KIMI_CODE_APP_DIR` 等会干扰结果的继承环境变量。

各目标行为：
- `panel` / `preview` / `pet`：在隔离假客户端与临时 HOME 下实跑 `kcmctl` `install`/`update`（`pet` 会先在同环境装好 `panel`），核对临时 `installed.json` 版本等于新版本。
- `skill`：**绝不直接对仓库内 `skill/scripts/kcmctl.mjs` 跑 install/update**（否则会把仓库的 `skill/` 目录替换掉）。脚本先用 `extractPackage` 把新 zip 解到临时目录，运行临时副本里的 `kcmctl update skill`，并验证 `installed.json` 记录的是 `component.json` 的新版本（而非冻结的 `MAINTENANCE.md` `skill-version`）。
- `search`：实装依赖正在运行的真实 Kimi Code 进程且会启动本地后台服务、写 `config.toml` 钩子，因此 `--install-local` 对 `search` 只做 zip 版本、包结构与必需文件的静态预检。

## 两份 SHA256SUMS 的区别

- **根目录 `SHA256SUMS`（在 `.gitignore` 中，不入库）**：由全量 `npm run pack` 生成，固定覆盖 9 个全量资产（4 个主资产根 zip + 5 个组件 zip 的仓库相对路径行），供上传 GitHub Release 和 CI 在全量打包后执行 `shasum -a 256 -c SHA256SUMS` 使用。
- **`releases/SHA256SUMS`（提交入库）**：只列 `releases/` 下当前各目标发行 zip（注册表 5 个组件当前 zip，以及已存在的当前版本 `releases/web/`、`releases/cli/`、`releases/desktop/` zip），使用仓库相对路径。单目标发版脚本按目标目录作用域更新它。fresh checkout 后可直接运行 `shasum -a 256 -c releases/SHA256SUMS` 校验全部已提交 zip（CI 已加这一步）。

## 全量打包（桥接 Release 或 CI 使用）

```bash
npm ci
npm run pack
```

`npm run pack`（`scripts/lib/pack-release.mjs`）依次执行：
1. `packWeb` 打根 `kimi-code-monitor-web-v<webVersion>.zip`（先跑 `build.mjs`）。
2. `buildPatch` 用 `stagePanelPayload` 生成 `dist-patch/` 并打根 `kimi-code-monitor-desktop-v<panelVersion>.zip`。
3. `packCliHud` 打根 `kimi-code-monitor-cli-v<cliVersion>.zip`（先跑 `build-cli-hud.mjs`）。
4. 把上述 3 个 zip 各复制一份到 `releases/web/`、`releases/desktop/`、`releases/cli/` 下（字节相同）。
5. `buildComponents`（全量模式）打 5 个组件 zip（skill 组件 zip 名为 `kcm-skill-v<skillVersion>.zip`）、同一份技能 zip 字节另写一份桥接主技能 zip（文件名取 `bridge.skillAsset`），并全量重写 `releases/registry.json` 五项。全量函数只用于全量打包，**不要拿它做单目标发布**（否则会重写其他组件注册表项）。
6. 生成并校验根 `SHA256SUMS`（9 项齐全），再全量更新并校验 `releases/SHA256SUMS`。

## 过渡兼容层：3.x（技能 14.x）→ 4.x 桥接（临时）

### 为什么必须保留桥接
仍在 3.8.1（技能 14.2）等 3.x 的用户，本地运行的旧版 `check-update.mjs` 会拉取远端 `main/skill/MAINTENANCE.md` 并强制解析 4 个字段：`skill-version`、`patch-version`、`skill-download`、`patch-download`（缺一个即报错，且下载地址必须是 `https://github.com/bfjnbvf/kimi-code-monitor/releases/download/...` 官方链接）。下载后旧流程还会严格核对：
- 技能 zip 内 `MAINTENANCE.md` 的 `skill-version` == 远端 `skill-version`（解压后 `unzip -o` 到 `~/.kimi-code/skills/` 顶层目录 `kimi-code-monitor/` 覆盖）；
- 桌面补丁 zip 内 `kcm/VERSION` == 远端 `patch-version`，且安装后客户端里的 `kcm/VERSION` 也相等。

### 桥接字段冻结铁律（过渡期不可违反）
1. 受 git 跟踪的 **`release/bridge.json`** 记录当前桥接快照：`tag`、`skillVersion`、`patchVersion`、`skillAsset`、`patchAsset`。`tests/release-sync.test.js` 据此校验 `MAINTENANCE.md` 头字段。
2. 当前桥接配置指向 GitHub Release **`v4.0.1`** 的资产 `kimi-code-monitor-skill-v4.0.1.zip`（内部 `skill-version: 15.1`）与 `kimi-code-monitor-desktop-v4.0.1.zip`（内部 `kcm/VERSION: 4.0.1`）。
3. **`skill/MAINTENANCE.md` 在过渡期内整体冻结**：日常单目标发版（无论发 Web、CLI、面板、插件还是 skill 组件）一律不改 `MAINTENANCE.md`，也不改 `bridge.json`。这样远端说明书的 4 个桥接字段永远对应 GitHub 上 `v4.0.1` 那两个冻结的旧桥接包；3.8.x 用户任何时候主动升级，下载后版本严格核对都能通过，装好 4.x 技能后再通过 `releases/registry.json` 自动把技能和组件追平到最新版。
4. 千万不要把 `skill-download` / `patch-download` 改成尚未上传资产的新 Release 地址，也不要在字段值与桥接包内部版本不一致时推送 `main`。
5. 桥接主技能 zip 文件名（`bridge.skillAsset`，跟随桥接 tag 版本）与技能组件 zip 文件名（`kcm-skill-v<skillVersion>.zip`，跟随技能版本）可以不同；两者在桥接打包时由同一份 zip 字节生成、内容完全相同。技能独立升版时只写组件 zip，绝不重写、覆盖或重传桥接 Release 上的旧资产。

### 本版桥接 Release 的发布顺序（零 404 窗口、main 提交测试全绿）
本地完成代码、脚本、`releases/` 产物与 `releases/registry.json` 后（`skill/MAINTENANCE.md` 已是最终 `v4.0.1` 桥接内容，并已打进桥接 zip）：
1. 跑 `npm run lint`、`npm test`、`npm run pack`，确认 `releases/registry.json` 各 URL 对应的 zip 都已生成且哈希匹配。
2. 核对桥接 zip 内部值：`kimi-code-monitor-skill-v4.0.1.zip` 内 `MAINTENANCE.md` 与仓库 `skill/MAINTENANCE.md` 完全一致且 `skill-version` 等于 `bridge.skillVersion`；`kimi-code-monitor-desktop-v4.0.1.zip` 内 `kcm/VERSION` 等于 `bridge.patchVersion`；`kimi-code-monitor-web-v4.0.1.zip` 内 `dist/background.js` 含最新 OAuth 白名单修复。并在临时目录解压桥接技能 zip 实跑一次 `check-update.mjs --json --app <假 desktop-dist>`，确认退出码 0 且 stderr 无 `FAIL`。
3. **先在本地提交全部改动（包含最终版 `skill/MAINTENANCE.md` 与桥接 zip）**，得到提交 `<commit>`。暂不更新远端 `main`。
4. 先把 `<commit>` 推到远端同名 tag（Git 会把 tag 指向的 commit 对象一并传上 GitHub，但 `main` 分支仍停在旧提交，线上 `MAINTENANCE.md` 暂时不变）：
   `git push origin <commit>:refs/tags/v4.0.1`（或 `git tag v4.0.1 <commit>` 后 `git push origin v4.0.1`）。
5. 基于已存在的远端 tag 创建**草稿 Release** 并上传 9 个 zip（4 个根主资产 zip + `releases/` 下 5 个当前组件 zip，含 `kcm-skill-v15.1.zip`）与根 `SHA256SUMS`：
   `gh release create v4.0.1 --draft --title v4.0.1 --notes "..."` → `gh release upload v4.0.1 <9 个 zip> SHA256SUMS`。
6. 核对草稿资产 10 项齐全后转为正式发布：`gh release edit v4.0.1 --draft=false`。此时 `v4.0.1` 资产已全部公开可下载。
7. **最后推送 `main`**：`git push origin <commit>:main`（若走 PR 则第 3–6 步的提交推到分支、先推 tag 发正式 Release，最后合并 PR 到 `main`）。`main` 一旦更新，线上 `MAINTENANCE.md` 指向的就是已经公开存在的 Release 资产，不存在“说明书已改但资产未上传”的 404 窗口；而第 4 步推 tag 不更新 `main`，远端旧 `main` 也不会短暂出现版本字段不一致导致 CI 失败。
8. 发布后抽查远端 `raw.githubusercontent.com/.../main/skill/MAINTENANCE.md` 的 4 个字段 URL 可访问（HTTP 200）且与 Release 资产对应，并用 GitHub API 核对上传资产大小无误。此后冻结这些字段直到过渡结束。

### 老用户迁移后的两个已知非阻断细节（实测确认）
- **迁移初期适配器缓存为空**：`kcmctl migrate` 只登记 `installed.json` 不重下健康组件程序，因此迁移后首次跑 `status` / `doctor` 可能对 panel/pet 提示“缺少适配器缓存”。运行一次 `kcmctl.mjs update panel`（或 `repair panel`）和 `kcmctl.mjs repair --all` 后缓存补齐、状态恢复正常，宠物配置和开关不会被改动。文档引导用户遇到该提示时先执行 `repair --all`，不要误判为程序损坏重装。
- **`unzip -o` 覆盖技能目录的残留旧文件**：3.x 技能 `update.md` 用 `unzip -o` 覆盖本地技能目录，不会删除新包已移除的旧脚本（实测残留 3 个无引用旧文件，不影响版本核对与运行）。后续任意一次 `kcmctl update skill` 采用整目录原子替换，会自动清掉这些残留。

## 发布检查清单
- `npm run lint`、`npm test` 通过（含 `tests/release-sync.test.js` 版本守卫、`tests/release-chain.test.js` 发行链、`tests/release-component.test.js` 单目标发版测试）。
- `shasum -a 256 -c releases/SHA256SUMS` 通过（fresh checkout 也可直接执行）。
- `releases/registry.json` 各组件 `version` == 对应 zip 内 `component.json.version`，`sha256` 与仓库内 zip 一致，`changelog` 取自对应 `CHANGELOG.md` 最新 10 个版本。
- 若建桥接 GitHub Release：9 个 zip 与 `SHA256SUMS` 均上传成功，`MAINTENANCE.md` 头字段与桥接包内部版本严格一致，文档中无残留的 `releases/latest/download` 链接。

## 过渡期结束后的清理清单（到期一次性删除）

触发条件：`v4.0.1` 桥接 Release 发布后经过约定观察期（例如 6–8 周或数个 minor 版本），确认 3.x / 技能 14.x 活跃用户已基本迁入 4.x。

### 第一批：随桥接层一起删除
1. 删除配置文件 `release/bridge.json`。
2. `skill/MAINTENANCE.md`：删除顶部 5 行头字段（`skill-version`、`patch-version`、`repo`、`skill-download`、`patch-download`）及过渡兼容 HTML 注释；若 `MAINTENANCE.md` 已无其他运行时读取方（清理前再 grep 一次确认 `scripts/`、`skill/`、`src/` 无引用），可将更新记录统一收编到 `components/skill/CHANGELOG.md` 后退役该文件。
3. `skill/scripts/check-update.mjs`：删除标记为「临时过渡兼容层」的 `RELEASE_PATH`、`isOfficialReleaseDownload`、`parseMaintenance`、`decideUpdate`（以及仅被它们引用的辅助代码；`compareVersions` 若不再使用一并清理）。
4. 同步清理测试：
   - `tests/release-sync.test.js`：删除 `bridge.json` / `MAINTENANCE.md` 桥接字段、下载地址相关断言与本地 `isOfficialReleaseDownload` 辅助函数，只保留各版本真源与 CHANGELOG 自洽守卫。
   - `tests/update-check.test.js`：删除上述旧函数的 import 与 `parseMaintenance` / `decideUpdate` / 下载地址校验旧用例（保留 `compareVersions` 等仍被使用函数的用例）。
   - `tests/docs-cross-platform-consistency.test.js`：删除 `assertTransitionDownload` 及其对 `skill-download` / `patch-download` 的调用。
   - `tests/components.test.js`：删除/简化「桥接头字段冻结时技能独立升版」用例。
5. 文档：删除本文的「过渡兼容层」「桥接 Release」章节和 GitHub `v4.0.1` 桥接 Release 相关规则；清理 `docs/COMPONENTS.md` 与本地 `docs/HANDOFF.md`（不入库）中的过渡字段说明。GitHub 上已发布的 `v4.0.1` Release 保留不删，供历史下载。

### 第二批：比桥接字段多留一阵再评估删除（旧状态迁移代码）
以下代码负责把 3.x 已安装面板/宠物的版本、开关和长期素材迁移进 `installed.json`，**不要在第一批桥接字段删除时顺手删掉**，等确认晚迁移用户也已进入 4.x 后再评估：
- `skill/scripts/kcmctl.mjs` 中已标注“一次性兼容代码”的旧迁移段（`migrateV1Installed`、`detectLegacyPet`、`migrateInstalled` 的无 `installed.json` 扫描与 `schemaVersion === 1` 分支，以及适配器临时下载兜底路径等，删除前逐段核对引用与测试覆盖）。
