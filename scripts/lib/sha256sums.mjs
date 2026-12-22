// 统一 SHA256SUMS 清单：
// - 根 SHA256SUMS（不入库）：全量桥接打包固定 9 个资产，供 GitHub Release 上传与 CI 校验。
// - releases/SHA256SUMS（入库）：记录 releases/ 下当前各目标发行 zip，支持单目标作用域更新，fresh checkout 可直接 shasum -c。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { componentPayloadPath } from '../../src/component-registry.mjs';

const RELEASE_ASSET_PATTERNS = [
  /^kimi-code-monitor-(?:web|desktop|cli|skill)-v[^/]+\.zip$/,
  /^releases\/[a-z][a-z0-9-]*\/(?:kcm-[a-z][a-z0-9-]*|kimi-code-monitor-[a-z]+)-v[^/]+\.zip$/,
];

function comparePaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readComponentVersion(root, id) {
  const file = path.join(root, 'components', id, 'component.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')).version;
}

export function readBridgeConfig(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'release', 'bridge.json'), 'utf8'));
}

function readCliVersion(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'src', 'cli-hud', 'version.json'), 'utf8')).version;
}

function normalizeScopes(scope) {
  if (!scope) return null;
  const list = (Array.isArray(scope) ? scope : [scope]).map(String).filter(Boolean);
  return list.length ? list : null;
}

export function mainReleaseAssets(root) {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const bridge = readBridgeConfig(root);
  return [
    `kimi-code-monitor-web-v${version}.zip`,
    `kimi-code-monitor-desktop-v${readComponentVersion(root, 'panel')}.zip`,
    `kimi-code-monitor-cli-v${readCliVersion(root)}.zip`,
    bridge.skillAsset,
  ];
}

export function componentReleaseAssets(root) {
  return [
    `releases/skill/kcm-skill-v${readComponentVersion(root, 'skill')}.zip`,
    `releases/panel/kcm-panel-v${readComponentVersion(root, 'panel')}.zip`,
    `releases/pet/kcm-pet-v${readComponentVersion(root, 'pet')}.zip`,
    `releases/preview/kcm-preview-v${readComponentVersion(root, 'preview')}.zip`,
    `releases/search/kcm-search-v${readComponentVersion(root, 'search')}.zip`,
  ];
}

export function expectedReleaseAssets(root) {
  return [...mainReleaseAssets(root), ...componentReleaseAssets(root)].sort(comparePaths);
}

export function isVersionedReleaseAsset(relativePath) {
  return RELEASE_ASSET_PATTERNS.some((pattern) => pattern.test(relativePath));
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function parseSha256Sums(text) {
  const entries = new Map();
  for (const [index, rawLine] of String(text).split('\n').entries()) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!match) throw new Error(`SHA256SUMS 第 ${index + 1} 行格式无效`);
    const relative = match[2];
    if (relative.includes('\\') || relative.startsWith('/') || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error(`SHA256SUMS 包含非法路径：${relative}`);
    }
    if (entries.has(relative)) throw new Error(`SHA256SUMS 条目重复：${relative}`);
    entries.set(relative, match[1]);
  }
  return entries;
}

export function formatSha256Sums(entries) {
  const sorted = [...entries.entries()].sort(([left], [right]) => comparePaths(left, right));
  return `${sorted.map(([file, hash]) => `${hash}  ${file}`).join('\n')}\n`;
}

function canonicalRoot(root) {
  const absolute = path.resolve(root);
  return fs.existsSync(absolute) ? fs.realpathSync(absolute) : absolute;
}

function assertInsideRoot(root, file) {
  const absolute = path.resolve(root, file);
  const canonical = fs.existsSync(absolute)
    ? fs.realpathSync(absolute)
    : path.join(canonicalRoot(path.dirname(absolute)), path.basename(absolute));
  const relative = path.relative(root, canonical).split(path.sep).join('/');
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`校验目标必须位于项目内：${file}`);
  }
  return { absolute: canonical, relative };
}

export function updateSha256Sums({ root, files = [], requireAll = false, scope = null } = {}) {
  const absoluteRoot = canonicalRoot(root);
  const output = path.join(absoluteRoot, 'SHA256SUMS');
  const scopes = normalizeScopes(scope);
  const inScope = (relative) => !scopes || scopes.some((prefix) => relative.startsWith(prefix));
  const expected = expectedReleaseAssets(absoluteRoot).filter(inScope);
  const expectedSet = new Set(expectedReleaseAssets(absoluteRoot));
  const entries = new Map();

  if (fs.existsSync(output)) {
    for (const [file, hash] of parseSha256Sums(fs.readFileSync(output, 'utf8'))) {
      if (scopes) {
        if (!inScope(file)) entries.set(file, hash);
        continue;
      }
      if (!expectedSet.has(file) && isVersionedReleaseAsset(file)) continue;
      entries.set(file, hash);
    }
  }

  const missing = [];
  for (const relative of expected) {
    const absolute = path.join(absoluteRoot, relative);
    if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
      entries.set(relative, sha256File(absolute));
    } else {
      missing.push(relative);
    }
  }
  if (requireAll && missing.length) {
    throw new Error(`生成完整 SHA256SUMS 前缺少发行资产：\n${missing.map((file) => `  - ${file}`).join('\n')}`);
  }

  for (const file of files) {
    const { absolute, relative } = assertInsideRoot(absoluteRoot, file);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      throw new Error(`校验目标不存在：${file}`);
    }
    entries.set(relative, sha256File(absolute));
  }

  const sorted = new Map([...entries.entries()].sort(([left], [right]) => comparePaths(left, right)));
  fs.writeFileSync(output, formatSha256Sums(sorted));
  return sorted;
}

function verifyEntries({ root, entries }) {
  const absoluteRoot = canonicalRoot(root);
  for (const [relative, expectedHash] of entries) {
    const { absolute } = assertInsideRoot(absoluteRoot, relative);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) throw new Error(`SHA256SUMS 对应文件缺失：${relative}`);
    const actualHash = sha256File(absolute);
    if (actualHash !== expectedHash) throw new Error(`SHA256 不匹配：${relative}`);
  }
  return entries;
}

export function verifySha256Sums({ root, requireComplete = true } = {}) {
  const absoluteRoot = canonicalRoot(root);
  const output = path.join(absoluteRoot, 'SHA256SUMS');
  if (!fs.existsSync(output)) throw new Error('缺少 SHA256SUMS，请先运行完整打包（npm run pack）');
  const entries = parseSha256Sums(fs.readFileSync(output, 'utf8'));

  if (requireComplete) {
    const expected = expectedReleaseAssets(absoluteRoot);
    const actual = [...entries.keys()].sort(comparePaths);
    const missing = expected.filter((file) => !entries.has(file));
    const extra = actual.filter((file) => !expected.includes(file));
    if (missing.length || extra.length) {
      const details = [
        ...missing.map((file) => `缺少 ${file}`),
        ...extra.map((file) => `多余 ${file}`),
      ];
      throw new Error(`SHA256SUMS 未完整覆盖当前 ${expected.length} 个发行资产：${details.join('；')}`);
    }
  }

  return verifyEntries({ root, entries });
}

export function currentRepoReleaseAssets(root) {
  const absoluteRoot = path.resolve(root);
  const registryPath = path.join(absoluteRoot, 'releases', 'registry.json');
  const assets = new Set();
  if (fs.existsSync(registryPath)) {
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    for (const entry of Object.values(registry.components || {})) {
      if (entry?.url) assets.add(componentPayloadPath(entry.url));
    }
  }
  const webVersion = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'manifest.json'), 'utf8')).version;
  const panelVersion = readComponentVersion(absoluteRoot, 'panel');
  const cliVersion = readCliVersion(absoluteRoot);
  for (const relative of [
    `releases/web/kimi-code-monitor-web-v${webVersion}.zip`,
    `releases/cli/kimi-code-monitor-cli-v${cliVersion}.zip`,
    `releases/desktop/kimi-code-monitor-desktop-v${panelVersion}.zip`,
  ]) {
    if (fs.existsSync(path.join(absoluteRoot, relative))) assets.add(relative);
  }
  return [...assets].sort(comparePaths);
}

export function updateReleasesSha256Sums({ root, scope = [] } = {}) {
  const absoluteRoot = canonicalRoot(root);
  const scopes = normalizeScopes(scope);
  const output = path.join(absoluteRoot, 'releases', 'SHA256SUMS');
  const entries = new Map();
  const inScope = (relative) => !scopes || scopes.some((prefix) => relative.startsWith(prefix));

  if (fs.existsSync(output)) {
    for (const [file, hash] of parseSha256Sums(fs.readFileSync(output, 'utf8'))) {
      if (!inScope(file)) entries.set(file, hash);
    }
  }
  for (const relative of currentRepoReleaseAssets(absoluteRoot).filter(inScope)) {
    const absolute = path.join(absoluteRoot, relative);
    if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
      entries.set(relative, sha256File(absolute));
    }
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, formatSha256Sums(entries));
  return entries;
}

export function verifyReleasesSha256Sums({ root } = {}) {
  const absoluteRoot = canonicalRoot(root);
  const output = path.join(absoluteRoot, 'releases', 'SHA256SUMS');
  if (!fs.existsSync(output)) throw new Error('缺少 releases/SHA256SUMS');
  const entries = parseSha256Sums(fs.readFileSync(output, 'utf8'));
  return verifyEntries({ root: absoluteRoot, entries });
}
