// CLI HUD 独立发行包：跨平台 Node 打包，只含 Node HUD、quota worker、安装器与文档。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { zipDirectory, readZip, formatZipListing } from './lib/zip.mjs';
import { updateSha256Sums } from './lib/sha256sums.mjs';
import { isMainModule } from './lib/is-main.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const CLI_README = (version) => `# Kimi Code Monitor · CLI HUD v${version}

Kimi Code CLI 的状态栏 HUD（实验性）。通过官方 \`status_line.command\` 显示模型、
会话状态与 Kimi 额度；不修改 Kimi 本体。

## 要求

- Kimi Code CLI >= 2.2.0（\`kimi --version\`）
- Node.js 20+

## 安装

\`\`\`bash
node scripts/install-cli-hud.mjs --width 120
\`\`\`

在 Kimi 中执行 \`/reload-tui\`（或重启窗口）。安装器会备份 \`~/.kimi-code/tui.toml\`，
只更新 \`[status_line].command\`。

## 自定义

\`\`\`bash
node scripts/install-cli-hud.mjs \\
  --modules status,model,quotaPair,cache \\
  --order status,model,quotaPair,cache
\`\`\`

模型名与状态灯同色联动，回复结束后回到灰色空闲。

## 卸下

\`\`\`bash
node scripts/install-cli-hud.mjs --uninstall
\`\`\`

## 说明

- 详细布局与额度口径见 \`docs/CLI-HUD.md\`。
- 本包只包含 CLI HUD，不含 Web 扩展或桌面补丁。
`;

export const CLI_EXPECTED_FILES = [
  'component.json',
  'README.md',
  'LICENSE',
  'dist/hud.cjs',
  'dist/quota-worker.cjs',
  'docs/CLI-HUD.md',
  'scripts/install-cli-hud.mjs',
  'scripts/verify-cli-hud.mjs',
];

export function readCliHudVersion(root = DEFAULT_ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, 'components', 'cli', 'component.json'), 'utf8')).version;
}

export async function packCliHud({ root = DEFAULT_ROOT, outFile, updateChecksums = true } = {}) {
  const absoluteRoot = path.resolve(root);
  // 传 realpath 给子进程：build-cli-hud.mjs 的入口判断在 macOS /var -> /private/var 软链下也能成立。
  const realRoot = fs.realpathSync(absoluteRoot);
  execFileSync(process.execPath, [path.join(realRoot, 'scripts', 'build-cli-hud.mjs')], {
    cwd: realRoot,
    stdio: 'inherit',
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });
  const version = readCliHudVersion(absoluteRoot);
  const output = outFile ? path.resolve(outFile) : path.join(absoluteRoot, `kcm-cli-v${version}.zip`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-cli-stage-'));
  try {
    for (const relative of CLI_EXPECTED_FILES.filter((name) => name !== 'README.md' && name !== 'component.json')) {
      const source = path.join(absoluteRoot, relative);
      if (!fs.existsSync(source) || fs.statSync(source).size === 0) throw new Error(`CLI HUD 缺少构建产物或文件：${relative}`);
      const target = path.join(stage, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
    fs.copyFileSync(path.join(absoluteRoot, 'components', 'cli', 'component.json'), path.join(stage, 'component.json'));
    fs.writeFileSync(path.join(stage, 'README.md'), CLI_README(version));
    zipDirectory(stage, output);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }

  const entries = readZip(fs.readFileSync(output));
  const actual = [...entries.values()].filter((entry) => !entry.isDirectory).map((entry) => entry.name).sort();
  const expected = [...CLI_EXPECTED_FILES].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`CLI HUD 包内容不符合预期：${actual.join(', ')}`);
  }
  if (updateChecksums) updateSha256Sums({ root: absoluteRoot });
  return output;
}

if (isMainModule(import.meta.url)) {
  const output = await packCliHud();
  console.log(`已生成 ${path.basename(output)}`);
  console.log(formatZipListing(readZip(fs.readFileSync(output))));
}
