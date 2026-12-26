# 发行与发布流程

日常使用 `npm run release -- <id> --bump patch --note "更新说明"` 生成本地版本包。推送仓库后即可下载，各组件无需单独创建 GitHub Release。

- `releases/skill.json` 只列独立的管理技能，`releases/components.json` 列出面板、宠物、预览、搜索、Web、CLI。后两者只提供下载。
- 过渡期继续生成 `releases/registry.json`，仅供旧版 Skill 从 https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/ 获取兼容更新。下文表中的 registry.json 均指此兼容目录。
- 面板升版推送到 main，Linux 和 Windows CI 均通过后自动发布。也可以手动触发 CI 并选 publish，或本地运行 `npm run announce -- --publish`。以最近一次正式 Release 为基准。离线预览使用 `npm run announce -- --last v4.0.1`。
- 第一个面板版本保留完整过渡入口，第二个版本提醒旧用户升级，第三个版本复核迁移测试与反馈后再移除旧代码。保留 4.0.1 静态资产、旧版说明头和指向最后可迁移技能的兼容目录，确保迟到的 3.x 用户仍能升级。
- 在提交前运行 `node scripts/verify-catalogs.mjs`，校验各版本、包内清单、更新记录及哈希。

## 4.0.2 一次性布局迁移

周额度下线后，仅对布局版本低于 6 的旧配置调整末尾额度组，保存为版本 6。后续面板升版时保持这条迁移的判断边界不变，保留用户重新设置的宽度、位置和显隐。面板版本与布局版本独立。

## 统一 components 格式与版本真源

所有发布目标统一使用 `components/<id>/component.json` 作为版本唯一真源、`components/<id>/CHANGELOG.md` 作为组件更新记录源；版本号各自独立，不要求一致。包与 zip 统一按 `kcm-<id>-v<version>.zip` 命名放进 `releases/<id>/`。

| 目标 / target | 版本唯一真源 | 更新记录源 | 统一 zip（`releases/<id>/` 下） | 是否进旧版兼容目录 `registry.json` |
|---|---|---|---|---|
| Web 浏览器扩展（`web`） | `components/web/component.json`（打包/发版时自动同步 `manifest.json`、`package.json`、`package-lock.json` 与 zip 内 `component.json`） | `components/web/CHANGELOG.md`（发版同时同步根 `CHANGELOG.md`） | `kcm-web-v<version>.zip` | 否（手动下载安装） |
| 面板 / 桌面补丁（`panel`） | `components/panel/component.json` | `components/panel/CHANGELOG.md` | `kcm-panel-v<version>.zip`（**只打一个两用包**） | 是，只更新 `panel` 项 |
| 终端速度条 CLI HUD（`cli`） | `components/cli/component.json` | `components/cli/CHANGELOG.md` | `kcm-cli-v<version>.zip` | 否（手动下载安装） |
| 技能（`skill`） | `components/skill/component.json` | `components/skill/CHANGELOG.md` | `kcm-skill-v<version>.zip` | 是，只更新 `skill` 项 |
| 宠物 / 预览 / 搜索 | 各自 `components/<id>/component.json` | `components/<id>/CHANGELOG.md` | `kcm-<id>-v<version>.zip` | 是，只更新对应一项 |

三条硬规则：
1. **注册表组件**（`skill` / `panel` / `pet` / `preview` / `search`）的注册表 `version` 必须与包内 `component.json.version` 一致，`kcmctl` 下载后强制校验；面板包内 `kcm/VERSION` 也必须等于 `panel` 版本。
2. **`panel` 只产一个两用 zip**：`kcm-panel-v<version>.zip` 里同时有 `install.sh` / `install.cmd`（手动补丁安装）与 `component.json` / `adapter.mjs`（`kcmctl` 自动安装），因此注册表 `panel.url` 与文档里「手动下载补丁」链接指向**同一个 zip 文件**。旧 `releases/desktop/` 历史 zip 保留在仓库里不删（保证老链接不失效），但新版本不再产出 `desktop` zip。同理，仓库里旧命名的 `kimi-code-monitor-web/desktop/cli-v...zip` 历史文件保留不删，新版本只用 `kcm-*` 统一命名。
3. `web` 与 `cli` 的 zip 内也带 `component.json`（与包内版本一致），但不带 `kcmctl` adapter，不进 `registry.json`。文档中只写 zip 文件名、下载 URL 和清单名 `SHA256SUMS`，**绝不写 zip 的哈希值**（Web zip 内嵌 `README.md`、CLI zip 内嵌 `docs/CLI-HUD.md`，写入哈希会造成循环依赖）。

## 日常统一发版（`npm run release`）

使用统一脚本 `scripts/release.mjs`：

```bash
npm run release -- <target> [--bump patch|minor|major | --version x.y.z] [--note 文本]... [--allow-same] [--install-local] [--dry-run]
```

`target` 支持：`web`、`panel`、`cli`、`skill`、`pet`、`preview`、`search`。所有 target 走同一套版本文件、changelog 路径与 zip 命名规则。

### 脚本自动完成的事
1. 读 `components/<target>/component.json` 计算新版本（严格大于当前版本，重发未正式发布的同版本需显式加 `--allow-same`）。
2. 写回 `component.json`（`web` 额外同步 `manifest.json`、`package.json`、`package-lock.json`）；用 `--note` 更新 `components/<target>/CHANGELOG.md`（`web` 同步更新根 `CHANGELOG.md`）。`--note` 可多次传；同版本标题已存在时在该节内追加，因此**已手写好的 `vX.Y.Z` 更新记录不要在 `--note` 里重复传，否则会追加重复条目**。
3. 更新文档下载直链到新的 `releases/<id>/kcm-<id>-v<version>.zip`（链接在打包**之前**更新，保证 zip 内嵌 `README.md` / `docs/CLI-HUD.md` 也是新链接）：
   - `web`：更新 `README.md` / `README.en.md`；
   - `cli`：更新 `README.md` / `README.en.md` / `docs/CLI-HUD.md`；
   - `panel`：更新 `docs/DESKTOP-PATCH.md`（手动补丁链接指向与注册表相同的 `releases/panel/kcm-panel-...zip`）及 README 中如有涉及的面板包链接。
4. 只打包目标 zip（`web` / `cli` 会先跑构建）并校验包内版本一致。`panel` 只产 `kcm-panel` 一个包。
5. 生成独立技能描述 `skill.json` 与六项组件目录 `components.json`。过渡期内，**只有旧版可管理的项目**（`skill` / `panel` / `pet` / `preview` / `search`）才更新 `releases/registry.json` 中对应一项，并用 `parseRegistry` 校验全表；`web` 和 `cli` 绝不改动 `registry.json`。
6. 以作用域模式局部更新 `releases/SHA256SUMS` 中目标目录（`releases/<target>/`）的行并全量校验。
7. **绝不修改 `skill/MAINTENANCE.md` 和 `release/bridge.json`**，不重打未升版组件的 zip 或改动其注册表项；任一步失败自动回滚所有已改文本/清单文件并清理本次新建 zip。
8. 脚本只改本地工作区文件，不自动 `git commit` / `git push` / 建 GitHub Release。确认测试通过后手动提交并推送 `main` 即生效。

`--install-local` 行为：
- 注册表组件（`panel` / `pet` / `skill` / `preview`）在隔离临时 HOME 和假 `desktop-dist` 下实跑 `kcmctl` 安装/更新并核对 `installed.json`；`search` 只做静态预检。
- `web` 和 `cli` 因属手动安装目标，不进注册表，只做隔离目录下的 zip / `component.json` / `manifest` / 必需文件静态预检（不会改动用户真实浏览器或 `config.toml`）。

## 入库的 `releases/SHA256SUMS` 与全量打包 `npm run pack`

- 入库清单 `releases/SHA256SUMS`：记录 `releases/` 下当前各目标发行 zip（含注册表 5 个组件当前 zip，以及仓库里已存在的当前版本 `releases/web/kcm-web-...zip` 与 `releases/cli/kcm-cli-...zip`），使用仓库相对路径。支持按目标目录作用域更新；CI 在 fresh checkout 上执行 `shasum -a 256 -c releases/SHA256SUMS` 校验。
- `npm run pack`（`scripts/lib/pack-release.mjs`）只用于 CI 可构建性检查与本地根产物自检：5 个注册表组件包在**临时目录**构建，**绝不覆盖仓库 `releases/` 下已入库的组件 zip、`registry.json` 或 `releases/SHA256SUMS`**；只在仓库根目录产出 gitignore 的本地 zip（`kcm-web`、`kcm-panel`、`kcm-cli` 及根 `bridge.skillAsset` 同名本地副本）并生成/校验根 `SHA256SUMS`（9 项，含已入库的 5 个 `releases/<id>/` zip），最后校验入库 `releases/SHA256SUMS` 未被破坏。同理 `npm run pack:skill`（`packSkill` CLI 入口）只在仓库根产 gitignore 的 `kcm-skill-v<版本>.zip` 本地包，不覆盖 `releases/skill/` 入库包。日常入库组件 zip 只能由 `npm run release` 升版产出。

## 攒着发的公告 Release（`npm run announce`）

推送 main 后，CI 在 Linux 测试和 Windows 安装检查通过后比对上一次正式 Release。面板升版时自动汇总各组件的更新并发出公告，标签指向通过检查的提交。同版本跳过公告。也可以手动触发工作流或运行下方脚本补发。

### 编号与防重号铁律
1. **编号固定取面板版本**：`tag = v<components/panel/component.json 的 version>`（如面板 `4.1.0` → 标签 `v4.1.0`），标题为 `Kimi Code Monitor v4.1.0`。
2. **只有面板升过版才发**：脚本对比上一次 Release 标签（可用 `--last` 显式指定，本地预览默认取本地最新 `v*` tag，正式发布默认查询 GitHub 最新正式 Release）里 `components/panel/component.json` 的版本；如果和当前面板版本相同（面板自上次 Release 没升版），**直接拒绝发布**。
3. **重号就不发**：如果标签 `v<面板版本>` 已在本地 git 存在，或（在 `--publish` 时）远端 `origin` 标签 / GitHub Release 已存在，**直接报错拒绝**——绝不覆盖、不 `--clobber`、不加后缀。只改 Web / CLI 而未升面板版本时就不发公告 Release；仓库日常发版已让改动即时可用，公告攒到下次面板升版再发即可。
4. **绝不碰冻结桥接 Release**：`v4.0.1` 桥接 Release 及其旧资产永远保留，任何发版/公告脚本都不修改 `bridge.json` / `skill/MAINTENANCE.md`。

### 正文与附件规则
- **正文优先推荐 Skill 更新**：顶部醒目说明建议优先用 Skill 自动安装与更新，并附上从 `README.md` 提取的 Skill 安装提示词（一段可复制发给桌面客户端 Kimi 的文字）。
- **固定 4 个最新附件（不管本次有没有更新）**：技能 `kcm-skill-v<skill版本>.zip`、面板两用包 `kcm-panel-v<panel版本>.zip`、Web `kcm-web-v<web版本>.zip`、CLI `kcm-cli-v<cli版本>.zip`。脚本发公告时现场重打这 4 个包并校验包内版本与 `component.json` 真源一致，保证附件永远新鲜且版本正确。**宠物、预览、搜索等按需插件不放附件**，在正文里说明这些插件可在装好 Skill 后按需安装。
- **手动备用说明**：正文给出 4 个包的 Release 附件下载链接（面板和技能同时附仓库 raw 直链）、各自版本号和一句话手动安装方式。
- **自动汇总 changelog**：按「桌面面板 / Web / CLI / 技能与内部组件」分组，对比上一次 Release 标签下各 `CHANGELOG.md` 的版本节，只收集上次 Release 里尚未出现过的新版本节（已发布过的旧版本节正文微调不重复公告；Web 组件记录与根记录重复的自动去重）；某组无新条目时写明「本阶段无新增条目（附件仍附最新版）」。

### 使用方式
```bash
# 1) 先确保仓库日常更新已 commit，并已推送 main 到远端（gh release create 的 tag 基于远端 main）
git push origin main

# 2) 本地预览（默认模式，安全：只在本地目录生成 4 个附件 zip 与 release-notes.md，不碰 GitHub）
npm run announce -- --out-dir /tmp/kcm-release-preview

# 3) 检查 /tmp/kcm-release-preview/release-notes.md 与 4 个 zip 无误后正式发布（自动调 gh release create 上传 4 个附件）
npm run announce -- --publish
```

> 过渡 Release 说明：仓库 GitHub 上保留的 `v4.0.1` Release 称为「过渡 Release」，只为帮助 3.x 老用户迁移而保留，其资产与字段按下方规则冻结不动。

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

### 冻结桥接快照：禁止用新版脚本重建或重传
线上 GitHub Release **`v4.0.1`** 已是 3.x 用户正在使用的**历史冻结快照**。当前仓库的 `npm run pack`（根包已改为 `kcm-web` / `kcm-panel` / `kcm-cli` 命名）和 `npm run release` **都不是、也不能用于重建或覆盖 `v4.0.1` 桥接 Release**——若用新脚本产物强行替换，会破坏旧 `patch-download` 指向的固定资产名或包内版本核对，导致 3.x 用户迁移报错。

因此：
1. 日常与过渡期的所有发版、公告 Release（`npm run announce`）一律**不动 `v4.0.1` Release 及其任何资产**，也不要使用 `--clobber`。
2. 万一极端情况下确需核对桥接包，只从 `v4.0.1` tag 对应的源码 checkout（如 `git worktree add /tmp/kcm-bridge-check v4.0.1`）读取或打包核对，确认包内 `skill-version: 15.1` / `kcm/VERSION: 4.0.1` 与线上资产一致，且**只读核对、不上传覆盖**。
3. 在 `skill/MAINTENANCE.md` 冻结期间，任何测试与脚本都必须允许线上 `v4.0.1` Release 继续按原样工作。

### 老用户迁移后的两个已知非阻断细节（实测确认）
- **迁移初期适配器缓存为空**：`kcmctl migrate` 只登记 `installed.json` 不重下健康组件程序，因此迁移后首次跑 `status` / `doctor` 可能对 panel/pet 提示“缺少适配器缓存”。运行一次 `kcmctl.mjs update panel`（或 `repair panel`）和 `kcmctl.mjs repair --all` 后缓存补齐、状态恢复正常，宠物配置和开关不会被改动。文档引导用户遇到该提示时先执行 `repair --all`，不要误判为程序损坏重装。
- **`unzip -o` 覆盖技能目录的残留旧文件**：3.x 技能 `update.md` 用 `unzip -o` 覆盖本地技能目录，不会删除新包已移除的旧脚本（实测残留 3 个无引用旧文件，不影响版本核对与运行）。后续任意一次 `kcmctl update skill` 采用整目录原子替换，会自动清掉这些残留。

## 发布检查清单
- `npm run lint`、`npm test` 通过（含 `tests/release-sync.test.js` 版本守卫、`tests/release-chain.test.js` 发行链、`tests/release-component.test.js` 单目标发版测试）。
- `shasum -a 256 -c releases/SHA256SUMS` 通过（fresh checkout 也可直接执行）。
- `releases/registry.json` 各组件 `version` == 对应 zip 内 `component.json.version`，`sha256` 与仓库内 zip 一致，`changelog` 取自对应 `CHANGELOG.md` 最新 10 个版本。
- 若建桥接 GitHub Release：9 个 zip 与 `SHA256SUMS` 均上传成功，`MAINTENANCE.md` 头字段与桥接包内部版本严格一致，文档中无残留的 `releases/latest/download` 链接。

## 过渡期结束后的清理清单（到期一次性删除）

从面板 4.0.2 起计数，在第三次面板正式发布后复核迁移测试和反馈，确认 3.x / 技能 14.x 活跃用户已基本迁入 4.x。**本节所有改动必须在同一个「移除临时兼容」提交中成套完成，删完跑全量 `npm test` 与 `npm run lint` 验证零引用残留。**

### 第一批：随桥接层一起删除
1. 删除配置文件 `release/bridge.json`。删除前先确认 `packSkill` 的桥接副本分支已不读取它（目前 `packSkill` 仅在 `!componentOnly` 且未显式传 `outFile`/`mainOutFile` 时才读 `bridge.json`；清理时建议把 `packSkill` 的 `mainTarget`/`outFile` 桥接副本逻辑与 `sha256sums.mjs` 的 `readBridgeConfig` / `mainReleaseAssets` 中 `bridge.skillAsset` 引用一并简化为纯 `kcm-skill-v<版本>.zip`，或把 `bridge.skillAsset` 写死在清理前的最后一次过渡配置里后随第一批一起删净）。
2. 保留 `skill/MAINTENANCE.md` 顶部 5 行头字段（`skill-version`、`patch-version`、`repo`、`skill-download`、`patch-download`）及旧版下载入口。冻结 `releases/registry.json` 到最后一个支持迁移的技能版本，改由发布脚本直接维护另两份目录。若计划**整文件退役 `MAINTENANCE.md`**，必须**先**修改 `skill/scripts/kcmctl.mjs` 的 `installSkill`（约 353–357 行）：当前它硬校验技能包内存在 `MAINTENANCE.md`，否则抛「技能包缺少…核心文件」。退役前须把核心文件校验改为 `component.json` + `scripts/kcmctl.mjs`，并把 `MAINTENANCE.md` 更新记录收编到 `components/skill/CHANGELOG.md`；同时 grep 全仓确认无其它运行时读取 `MAINTENANCE.md`。
3. `skill/scripts/check-update.mjs`：删除标记为「临时过渡兼容层」的 `RELEASE_PATH`、`isOfficialReleaseDownload`、`parseMaintenance`、`decideUpdate`（以及仅被它们引用的辅助代码；`compareVersions` 若不再使用一并清理）。
4. 同步清理测试（以下文件在 fixture 或断言中硬复制/引用了 `release/bridge.json`、`bridge.skillAsset` 或桥接头字段，漏改会 ENOENT 或断言失败）：
   - `tests/release-sync.test.js`：删除 `bridge.json` / `MAINTENANCE.md` 桥接字段、下载地址相关断言与本地 `isOfficialReleaseDownload` 辅助函数，保留各版本真源与 CHANGELOG 自洽守卫。
   - `tests/update-check.test.js`：删除 `parseMaintenance` / `decideUpdate` / 下载地址校验旧用例（保留 `compareVersions` 等仍被使用函数的用例）。
   - `tests/docs-cross-platform-consistency.test.js`：删除 `assertTransitionDownload` 及其对 `skill-download` / `patch-download` 的调用。
   - `tests/components.test.js`：删除「桥接头字段冻结时技能独立升版」等依赖 `MAINTENANCE.md` 或冻结头的用例，并调整构造 `MAINTENANCE.md` 的辅助函数（如改测 `component.json`）。
   - **复制 `release/bridge.json` 或引用 `bridge.skillAsset` 的 fixture**：`tests/release-chain.test.js`（`FIXTURE_FILES` 与 `bridge.skillAsset` 断言）、`tests/release-component.test.js`（`FIXTURE_FILES`）、`tests/announce-release.test.js`（`FIXTURE_FILES`）——删除 `bridge.json` 前必须从这三处 fixture 清单移除并改掉相关断言。
   - `tests/release-compat-bridge.test.js`（专门测试「冻结桥接包 migrate → 新 panel」的临时回归测试文件）：**整文件删除**。

### 第二批：比桥接字段多留一阵再评估删除（旧状态迁移代码）
以下代码负责把 3.x 已安装面板/宠物的版本、开关和长期素材迁移进 `installed.json`，**不要在第一批桥接字段删除时顺手删掉**，等确认晚迁移用户也已进入 4.x 后再评估（删除前逐段核对引用与测试覆盖）：
- `skill/scripts/kcmctl.mjs` 中标注「一次性兼容代码」的旧迁移段：`migrateV1Installed`、`detectLegacyPet`、`migrateInstalled` 的无 `installed.json` 扫描与 `schemaVersion === 1` 分支，以及 `LEGACY_PET_VERSION`（约 32 行）、`temporaryAdapter`（约 553 行）、`acquireAdapterDir` 的临时适配器下载兜底包装（约 573–578 行）、`repair` 在适配器缓存缺失时转 `updateComponent` 的兼容分支（约 603–608 行）。
- **初始化陷阱**：`migrateInstalled` 的「无 `installed.json`」分支目前同时承担首次写入默认 `skill` 登记的作用；删除该兼容分支时**必须保留最小的新装初始化逻辑**（确保新装用户在还没有 `installed.json` 时也能得到正确的 `skill` 登记项），不能整段裸删。
- 技能文档中的迁移引导（清理 `kcmctl.mjs migrate` 后同步删除或改写，否则文档会指向已删命令）：
  - `skill/SKILL.md` 第 28 行附近「旧版技能首次切换到组件管理时，先按 `references/install.md` 的迁移步骤运行 `kcmctl.mjs migrate`」一句；
  - `skill/references/install.md` 的「首次切换到组件管理」整节（含 `kcmctl.mjs migrate` 命令示例）；
  - `skill/references/update.md` 的「首次切换到组件管理」整节（首次运行 `migrate` 的说明与示例）；
  - `tests/components.test.js` 等测试中对 `migrate` 命令及上述文档段落的断言（清理前先 grep `migrate` 核对）。
- 清理完成后同步更新本文件与 `docs/COMPONENTS.md` 中的迁移说明。
