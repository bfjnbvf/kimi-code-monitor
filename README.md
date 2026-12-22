# Kimi Code Monitor

<p align="center"><strong>简体中文 | <a href="README.en.md">English</a></strong></p>

Kimi Code 的用量监控与功能组件，包含桌面客户端组件、Chrome / Edge 扩展和 CLI HUD。

![Kimi Code Monitor 面板](docs/screenshots/head.png)

## 安装

### 桌面客户端（macOS / Windows）

将以下文字发给桌面客户端中的 Kimi，按提示完成安装：

```text
请根据 https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/docs/SKILL-INSTALL.md ，安装 kimi-code-monitor 技能；装好启用后，按技能指示帮助我安装 Kimi Code 客户端面板。
```

手动安装与卸载见[桌面端说明](docs/DESKTOP-PATCH.md)。面板、文件预览和全文搜索可独立安装；桌面宠物依赖面板，默认关闭。

### Chrome / Edge 扩展

1. 从仓库发行目录下载并解压 [kimi-code-monitor-web-v4.0.1.zip](https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/web/kimi-code-monitor-web-v4.0.1.zip)（无需等待 GitHub Release；哈希可与 [SHA256SUMS](https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/SHA256SUMS) 对应行核对）。
2. 在 `chrome://extensions` 开启开发者模式并加载解压目录。
3. 打开 `kimi web` 页面。默认端口 `58627` 可直接使用；其他端口在扩展弹窗中点击「在此站点启用」。

从源码构建时先运行 `npm install && npm run build`，再加载项目目录。

### CLI HUD

给 Kimi Code 的终端界面（TUI）底部加一条状态栏，实时显示额度和 token 消耗，相当于桌面面板在终端里的迷你版。需要 Node.js 20+：

1. 从仓库发行目录下载并解压 [kimi-code-monitor-cli-v4.0.1.zip](https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/cli/kimi-code-monitor-cli-v4.0.1.zip)（哈希见 [SHA256SUMS](https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/SHA256SUMS)）。
2. 运行 `node scripts/install-cli-hud.mjs --width 120`（`--width` 是状态栏宽度，按你的终端调）。
3. 在 Kimi 里执行 `/reload-tui` 或重启窗口，状态栏就出现了。

详见 [CLI HUD 说明](docs/CLI-HUD.md)。

## 功能

### 用量与状态面板

- 显示 5 小时、本周额度和重置时间。
- 统计输入、输出、缓存命中、生成速度和加油包余额。
- 提供 24 小时、7 天和 30 天用量统计，以及日期范围和活跃热力图。
- 显示模型生成、工具执行、子代理、限流和断线状态。
- 长按进入自定义界面，调整布局；点击切换完整模式和 Mini 模式。

![完整模式与 Mini 模式](docs/screenshots/hero.png)

### 桌面宠物

在页面上养一只像素宠物：它会跟着你的工作节奏变换动作——你提问时它埋头干活，干完了示意你来看结果，出错或掉线时沮丧地低下头。支持 Codex 官方图集，可同时收藏多只、一键切换，鼠标悬停打招呼、按住拖拽停放，大小 50%–150% 可调，兼容浏览器与桌面客户端。

![桌面宠物演示](docs/screenshots/pet-demo.gif)

### 文件预览增强（按需安装）

在右侧预览 DOCX、DOC、Excel、音频和视频。

- DOCX 支持原格式渲染、历史版本对比及修订稿导出。
- 音频和视频通过本机端点流式播放。

![文件预览](docs/screenshots/preview.png)

### 全文搜索（按需安装）

在 `⌘K` 面板中搜索历史对话，支持：

- 按标题、正文或全部内容检索；
- 按时间、会话状态和消息角色筛选；
- 查看命中摘要、关键词高亮并分页加载。

全文搜索需要运行中的客户端、Python 3.9+，以及支持 FTS5 trigram 的 Python SQLite。索引只在本机读取和生成，不修改源会话文件。客户端重启后会自动恢复搜索服务，不需要手动修复。

![全文搜索](docs/screenshots/search.png)

### 其他功能

- **AI 回复收藏（Web）**：收藏回答并按会话查看、跳转和导出。
- **用量分享图（Web）**：按日期范围生成统计卡片。
- **自动归档（Web，实验性）**：按不活跃时间和会话状态整理对话。

## 数据与隐私

- 面板上的实时状态和用量数据默认只存在内存里；长期统计只记用量数字和模型名，不存对话内容。
- 全文搜索为了检索会在本机建一份对话索引，索引和筛选设置都只存在你自己的电脑上，不想要了删掉即可。
- 收藏的回答存在本机；登录令牌和外部 API key 也存本机并做了加密，扩展不会碰 Kimi Code CLI 的凭据。
- 只有查官方额度、查外部账户余额、下载宠物素材这几种操作会访问网络，其余全部在本机完成。

## 文档

使用文档：

- [架构说明](docs/ARCHITECTURE.md)
- [组件规范](docs/COMPONENTS.md)
- [桌面端安装与卸载](docs/DESKTOP-PATCH.md)
- [CLI HUD](docs/CLI-HUD.md)
- [更新记录](CHANGELOG.md)
