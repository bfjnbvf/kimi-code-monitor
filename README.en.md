# Kimi Code Monitor

<p align="center"><strong><a href="README.md">简体中文</a> | English</strong></p>

Usage monitoring and feature components for Kimi Code, including a desktop client component, a Chrome / Edge extension, and a CLI HUD.

![Kimi Code Monitor panel](docs/screenshots/head.png)

## Installation

### Desktop Client (macOS / Windows)

Send the following text to Kimi in the desktop client and follow the prompts to complete installation:

```text
请根据 https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/docs/SKILL-INSTALL.md ，安装 kimi-code-monitor 技能；装好启用后，按技能指示帮助我安装 Kimi Code 客户端面板。
```

For manual installation and uninstallation, see the [desktop client guide](docs/DESKTOP-PATCH.md). The panel, file preview, and full-text search can be installed independently; the desktop pet depends on the panel and is off by default.

The Skill can download and verify Web and CLI packages. Install them manually using the instructions below.

### Chrome / Edge Extension

1. Download and extract [kcm-web-v4.0.2.zip](https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/web/kcm-web-v4.0.2.zip) from the repository's release directory (no need to wait for a GitHub Release; you can verify the hash against the matching line in [SHA256SUMS](https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/SHA256SUMS)).
2. Enable Developer mode at `chrome://extensions` and load the extracted folder.
3. Open a `kimi web` page. The default port `58627` works out of the box; for other ports, click "Enable on this site" in the extension popup.

To build from source, run `npm install && npm run build` first, then load the project directory.

### CLI HUD

Adds a status bar to the bottom of the Kimi Code terminal interface (TUI) showing quota and token consumption in real time — essentially a mini version of the desktop panel in your terminal. Requires Node.js 20+:

1. Download and extract [kcm-cli-v4.0.2.zip](https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/cli/kcm-cli-v4.0.2.zip) from the repository's release directory (hashes in [SHA256SUMS](https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/SHA256SUMS)).
2. Run `node scripts/install-cli-hud.mjs --width 120` (`--width` sets the status bar width; adjust it to your terminal).
3. Run `/reload-tui` in Kimi or restart the window, and the status bar will appear.

See the [CLI HUD guide](docs/CLI-HUD.md) for details.

## Features

### Usage and Status Panel

- Shows 5-hour and monthly quota along with reset times.
- Tracks input, output, cache hits, generation speed, and booster pack balance.
- Provides 24-hour, 7-day, and 30-day usage statistics, plus date ranges and an activity heatmap.
- Displays model generation, tool execution, subagent, rate-limit, and disconnection states.
- Long-press to enter the customization view and adjust the layout; click to switch between full mode and Mini mode.

![Full mode and Mini mode](docs/screenshots/hero.png)

### Desktop Pet

Keep a pixel pet on the page. It follows your working rhythm — heads down while you're asking a question, signaling you when the work is done, and drooping its head in dismay when errors or disconnects happen. Compatible with official Codex pet galleries: collect multiple pets and switch with one click, hover to greet, drag to park it anywhere, and scale from 50% to 150%. Works in both the browser and the desktop client.

![Desktop pet demo](docs/screenshots/pet-demo.gif)

### File Preview Enhancement (Install on Demand)

Preview DOCX, DOC, Excel, audio, and video files in the right-hand pane.

- DOCX supports original-format rendering, comparison with previous versions, and export of revised documents.
- Audio and video stream through a local endpoint.

![File preview](docs/screenshots/preview.png)

### Full-Text Search (Install on Demand)

Search conversation history from the `⌘K` palette, with support for:

- Searching by title, body, or all content;
- Filtering by time, session status, and message role;
- Viewing match snippets with keyword highlighting and paginated loading.

Full-text search requires a running client, Python 3.9+, and Python SQLite with FTS5 trigram support. The index is built and read only on your machine and never modifies source session files. The search service recovers automatically after a client restart — no manual repair needed.

![Full-text search](docs/screenshots/search.png)

### More Features

- **AI Reply Bookmarks (Web)**: Bookmark answers and view them by session, jump back to them, and export them.
- **Usage Share Cards (Web)**: Generate stat cards for a chosen date range.
- **Auto-Archive (Web, experimental)**: Organize conversations by inactivity time and session status.

## Data and Privacy

- Live status and usage data on the panel are kept in memory only by default; long-term statistics record only usage numbers and model names, never conversation content.
- Full-text search builds a local index of conversations for retrieval. Both the index and your filter settings stay on your own computer, and you can simply delete them if you no longer want them.
- Bookmarked answers are stored locally. Login tokens and external API keys are also stored locally and encrypted, and the extension never touches Kimi Code CLI credentials.
- Network access happens only for checking official quota, checking external account balances, and downloading pet assets — everything else stays entirely on your machine.

## Documentation

Documentation:

- [Architecture](docs/ARCHITECTURE.md)
- [Component Specification](docs/COMPONENTS.md)
- [Desktop Installation and Uninstallation](docs/DESKTOP-PATCH.md)
- [CLI HUD](docs/CLI-HUD.md)
- [Changelog](CHANGELOG.md)
