// 统一 SHA256SUMS 清单：完整发行固定 9 个 ZIP（4 主资产 + 5 组件包），单步重打不丢其他条目。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RELEASE_ASSET_PATTERNS = [
  /^kimi-code-monitor-(?:web|desktop|cli|skill)-v[^/]+\.zip$/,
  /^releases\/[a-z][a-z0-9-]*\/kcm-[a-z][a-z0-9-]*-v[^/]+\.zip$/,
];

function comparePaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readComponentVersion(root, id) {
  const file = path.join(root, 'components', id, 'component.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')).version;
}

export function mainReleaseAssets(root) {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  return [
    `kimi-code-monitor-web-v${version}.zip`,
    `kimi-code-monitor-desktop-v${version}.zip`,
    `kimi-code-monitor-cli-v${version}.zip`,
    `kimi-code-monitor-skill-v${version}.zip`,
  ];
}

export function componentReleaseAssets(root) {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  return [
    `releases/skill/kcm-skill-v${version}.zip`,
    `releases/panel/kcm-panel-v${version}.zip`,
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

export function updateSha256Sums({ root, files = [], requireAll = false } = {}) {
  const absoluteRoot = canonicalRoot(root);
  const output = path.join(absoluteRoot, 'SHA256SUMS');
  const expected = expectedReleaseAssets(absoluteRoot);
  const expectedSet = new Set(expected);
  const entries = new Map();

  if (fs.existsSync(output)) {
    for (const [file, hash] of parseSha256Sums(fs.readFileSync(output, 'utf8'))) {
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

  for (const [relative, expectedHash] of entries) {
    const { absolute } = assertInsideRoot(absoluteRoot, relative);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) throw new Error(`SHA256SUMS 对应文件缺失：${relative}`);
    const actualHash = sha256File(absolute);
    if (actualHash !== expectedHash) throw new Error(`SHA256 不匹配：${relative}`);
  }
  return entries;
}
