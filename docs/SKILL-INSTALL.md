# kimi-code-monitor 技能安装说明（Agent 执行版）

> **本文件是写给 Agent（例如 Kimi）执行的操作说明，不是给用户阅读的手册。** 用户通常会把本文件地址发给 Agent，由 Agent 按以下步骤操作并在完成后向用户汇报。

目标：在当前机器上安装 kimi-code-monitor 管理技能，并默认继续安装用量监控面板。技能包只包含管理技能本体和插件说明文档，不包含面板、宠物、文件预览或全文搜索的程序文件；这些组件都由技能在需要时按注册表地址下载。

## 安装前确认

1. 确认本机已安装 Kimi Code 桌面客户端；客户端不在默认位置时记下客户端目录，后续安装面板时传入。
2. 检查本机是否已经安装 Kimi Code Monitor 技能：检查实际使用的技能目录（默认 `~/.kimi-code/skills/kimi-code-monitor/`；若环境设置了 `KIMI_CODE_HOME` 或客户端使用了其他技能目录，以实际目录为准）。**如已安装，先向用户确认是否需要覆盖安装**，不要在未确认时直接覆盖。
3. 本流程代表用户希望安装面板：在技能文件就位后，Agent 默认继续安装面板，不需要再询问用户是否安装面板。宠物、文件预览和全文搜索不在本次默认安装范围内，由用户之后主动提出。

## 安装步骤

### 1. 读取注册表，获取当前技能包版本与下载地址

注册表 `releases/registry.json` 是唯一的版本事实源，**本文件不写死版本号**：先读取注册表中 `skill` 条目的 `version`、`url`、`sha256`，后续步骤全部使用读到的值。

```text
https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/registry.json
```

```bash
# 示例：用 python3 提取（也可用 jq 或 node）
REGISTRY_URL="https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/registry.json"
SKILL_URL=$(python3 -c "
import json, urllib.request
r = json.load(urllib.request.urlopen('$REGISTRY_URL'))
print(r['components']['skill']['url'])")
SKILL_SHA=$(python3 -c "
import json, urllib.request
r = json.load(urllib.request.urlopen('$REGISTRY_URL'))
print(r['components']['skill']['sha256'])")
echo "本次安装：$SKILL_URL"
```

然后下载该地址（`curl -fsSL -o /tmp/kcm-skill.zip "$SKILL_URL"` 或 PowerShell 的 `Invoke-WebRequest`），并计算 SHA-256 与读到的 `sha256` 核对（也可对照 Release 页的 `SHA256SUMS`）：

```bash
# macOS / Linux
shasum -a 256 /tmp/kcm-skill.zip
```

```powershell
# Windows（PowerShell）
Get-FileHash "$env:TEMP\kcm-skill.zip" -Algorithm SHA256
```

校验不一致时停止并报告，不要继续解压或覆盖。

### 2. 解压到实际技能目录

技能包顶层目录名为 `kimi-code-monitor/`，直接解压到当前 Kimi Code 使用的技能目录的父目录，不要多套一层。默认技能目录是 `~/.kimi-code/skills/`；`KIMI_CODE_HOME` 存在时使用 `$KIMI_CODE_HOME/skills/`。

macOS / Linux：

```bash
SKILLS_DIR="${KIMI_CODE_HOME:-$HOME/.kimi-code}/skills"
mkdir -p "$SKILLS_DIR"
curl -fsSL -o /tmp/kcm-skill.zip "$SKILL_URL"
unzip -o /tmp/kcm-skill.zip -d "$SKILLS_DIR/"
```

Windows（PowerShell）：

```powershell
$kimiHome = if ($env:KIMI_CODE_HOME) { $env:KIMI_CODE_HOME } else { Join-Path $env:USERPROFILE ".kimi-code" }
$skillsDir = Join-Path $kimiHome "skills"
New-Item -ItemType Directory -Force $skillsDir | Out-Null
$registry = Invoke-RestMethod "https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/registry.json"
$skillUrl = $registry.components.skill.url
$skillSha = $registry.components.skill.sha256
Invoke-WebRequest -Uri $skillUrl -OutFile "$env:TEMP\kcm-skill.zip"
if ((Get-FileHash "$env:TEMP\kcm-skill.zip" -Algorithm SHA256).Hash -ne $skillSha.ToUpper()) { throw "技能包哈希校验失败" }
Expand-Archive -Path "$env:TEMP\kcm-skill.zip" -DestinationPath $skillsDir -Force
```

### 3. 校验安装结果

确认技能目录中存在：

- `kimi-code-monitor/SKILL.md`
- `kimi-code-monitor/component.json`，其中 `version` 与注册表中 `skill` 条目的 `version` 一致
- `kimi-code-monitor/references/`
- `kimi-code-monitor/scripts/`

确认没有出现 `kimi-code-monitor/kimi-code-monitor/` 这种多套一层的目录。

技能文件就位后，Agent 直接读取已安装的 `<技能目录>/SKILL.md` 及其引用文档继续执行即可，不需要用户手动启用或新开会话。

### 4. 默认继续安装面板

读取已安装技能中的 `references/install.md`，按其中的环境预检、权限和验证流程安装面板（核心命令是 `kcmctl.mjs install panel --app <客户端目录>`）。用户通过本文件发起安装即表示希望安装面板，不需要再次确认是否安装面板。

安装完成后：

- 按技能文档运行 `doctor.mjs` 和 `kcmctl.mjs status` 确认面板及实际版本；
- 提醒用户重载客户端（macOS `Cmd+R`，Windows `Ctrl+R`）；
- 向用户简短汇报技能与面板的安装结果、版本和当前状态。

面板已安装的情况下，如果用户想继续使用其他组件，可以在后续对话中提出安装（`preview` 与 `search` 可独立安装，`pet` 依赖 `panel`）；本次安装流程不会自动安装它们。

## 注意事项

- **只从注册表指定的地址下载**：技能包 `url` 以仓库 `releases/registry.json` 的 `skill` 条目为准（始终指向本仓库发行目录）；不要使用其他来源的包。
- **不要直接复制仓库源码中的 `skill/` 目录**：技能脚本需要在打包时内联依赖，直接复制会导致脚本无法运行。
- **解压目录不要多套一层**：最终必须是 `<技能目录>/kimi-code-monitor/SKILL.md`。
- **覆盖安装前必须征得用户同意**：检测到已有技能目录时先询问，不要直接覆盖。
- **网络失败不要更换来源**：稍后重试同一地址；已有技能的情况下可直接使用技能内的更新流程。
- **旧版技能升级**：如果本机是 14.x 旧技能且用户不想覆盖安装，可让旧技能按自身更新流程升级到本版；新版首次运行会迁移已有面板与宠物状态，不会删除素材或统计数据。
