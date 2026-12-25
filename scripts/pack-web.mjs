// Web 扩展发行包：显式允许清单，只含浏览器扩展运行文件，绝不混入 CLI worker 或桌面面板 bundle。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectZipEntries, writeZip, readZip, formatZipListing } from './lib/zip.mjs';
import { updateSha256Sums } from './lib/sha256sums.mjs';
import { isMainModule } from './lib/is-main.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export const WEB_TOP_LEVEL_FILES = ['manifest.json', 'component.json', 'content.css', 'popup.css', 'popup.html', 'README.md', 'LICENSE'];
export const WEB_DIST_FILES = ['dist/background.js', 'dist/content.js', 'dist/popup.js'];
export const WEB_STATIC_DIRS = ['icons', 'rive', 'rules'];
export const FORBIDDEN_WEB_ENTRY_RE = /(?:^|\/)(?:hud\.cjs|quota-worker\.cjs|panel-app\.js|node_modules|src|scripts|tests|docs|components|skill)(?:\/|$)|\.map$|\.DS_Store$|~$/;

export function isAllowedWebEntry(name) {
  if (FORBIDDEN_WEB_ENTRY_RE.test(name)) return false;
  if (WEB_TOP_LEVEL_FILES.includes(name) || WEB_DIST_FILES.includes(name)) return true;
  return WEB_STATIC_DIRS.some((dir) => name.startsWith(`${dir}/`) && !name.endsWith('/'));
}

function diskSourceForEntry(root, relative) {
  return relative === 'component.json'
    ? path.join(root, 'components', 'web', 'component.json')
    : path.join(root, relative);
}

export function collectWebEntries(root) {
  const entries = [];
  for (const relative of [...WEB_TOP_LEVEL_FILES, ...WEB_DIST_FILES]) {
    const absolute = diskSourceForEntry(root, relative);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      throw new Error(`Web 发行缺少必需文件：${relative}`);
    }
    entries.push({ name: relative, data: fs.readFileSync(absolute), mode: 0o100644, isDirectory: false });
  }
  for (const dir of WEB_STATIC_DIRS) {
    const absolute = path.join(root, dir);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isDirectory()) {
      throw new Error(`Web 发行缺少必需目录：${dir}`);
    }
    for (const entry of collectZipEntries(absolute, { prefix: dir })) {
      if (!entry.isDirectory) entries.push(entry);
    }
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (!isAllowedWebEntry(entry.name)) throw new Error(`Web 发行包含非允许清单文件：${entry.name}`);
  }
  return entries;
}

export function assertWebArchive(entries) {
  for (const entry of entries.values()) {
    if (!isAllowedWebEntry(entry.name)) throw new Error(`Web ZIP 含越界条目：${entry.name}`);
  }
  for (const required of [...WEB_TOP_LEVEL_FILES, ...WEB_DIST_FILES]) {
    if (!entries.has(required)) throw new Error(`Web ZIP 缺少必需条目：${required}`);
  }
  const manifest = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
  const component = JSON.parse(entries.get('component.json').data.toString('utf8'));
  if (manifest.version !== component.version) {
    throw new Error(`Web ZIP 内 manifest.version=${manifest.version} 与 component.version=${component.version} 不一致`);
  }
  if (!entries.has('rive/rive.js') || !entries.has('rive/rive.wasm')) throw new Error('Web ZIP 缺少 Rive 运行时');
}

export async function packWeb({ root = DEFAULT_ROOT, build = true, outFile, updateChecksums = true } = {}) {
  const absoluteRoot = path.resolve(root);
  if (build) {
    execFileSync(process.execPath, [path.join(absoluteRoot, 'scripts', 'build.mjs')], {
      cwd: absoluteRoot,
      stdio: 'inherit',
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
  }
  const manifestVersion = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'manifest.json'), 'utf8')).version;
  const version = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'components', 'web', 'component.json'), 'utf8')).version;
  if (manifestVersion !== version) {
    throw new Error(`Web 版本不一致：components/web/component.json=${version}，manifest.json=${manifestVersion}`);
  }
  const output = outFile ? path.resolve(outFile) : path.join(absoluteRoot, `kcm-web-v${version}.zip`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const entries = collectWebEntries(absoluteRoot);
  writeZip(output, entries);
  assertWebArchive(readZip(fs.readFileSync(output)));
  if (updateChecksums) updateSha256Sums({ root: absoluteRoot });
  return output;
}

if (isMainModule(import.meta.url)) {
  const output = await packWeb();
  console.log(`已生成 ${path.basename(output)}`);
  console.log(formatZipListing(readZip(fs.readFileSync(output))));
}
