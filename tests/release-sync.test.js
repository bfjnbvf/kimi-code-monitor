// 版本真源守卫（统一 components/<id>/component.json 版本源）：
// - Web 扩展：components/web/component.json 与 manifest.json / package.json / package-lock 一致，根 CHANGELOG 顶部对应它。
// - 组件与 CLI：各自读自己的 components/<id>/component.json，对应 CHANGELOG 有该版本条目，不要求彼此版本相等。
// - 桥接过渡兼容层（临时，见 docs/RELEASE.md 清理清单）：MAINTENANCE.md 顶部 4 个桥接字段与 release/bridge.json 一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(ROOT, ...parts), 'utf8'));
const manifest = readJson('manifest.json');
const pkg = readJson('package.json');
const lock = readJson('package-lock.json');
const bridge = readJson('release', 'bridge.json');
const maintenance = fs.readFileSync(path.join(ROOT, 'skill', 'MAINTENANCE.md'), 'utf8');
const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');

const maintenanceField = (name) => {
  const m = maintenance.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'));
  assert.ok(m, `skill/MAINTENANCE.md 缺少字段 ${name}`);
  return m[1].trim();
};

const topUpdateEntry = () => {
  const m = maintenance.match(/^## ([\d.]+)（/m);
  assert.ok(m, 'skill/MAINTENANCE.md 缺少更新记录条目（## N（date））');
  return m[1];
};

const topPatchEntry = () => {
  const m = maintenance.match(/^## [\d.]+（[^\n]+）\n\n配套补丁 ([\d.]+)：/m);
  assert.ok(m, 'skill/MAINTENANCE.md 顶部条目缺少配套补丁版本');
  return m[1];
};

const topChangelogVersion = () => {
  const m = changelog.match(/^## (v[\d.]+)/m);
  assert.ok(m, 'CHANGELOG.md 缺少版本条目（## vX.Y.Z（date））');
  return m[1];
};

const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const assertChangelogHasVersion = (text, version, label) => {
  assert.ok(
    new RegExp(`^## v?${escapeRe(version)}(?:\\s|[（(])`, 'm').test(text),
    `${label} 缺少版本 ${version} 的更新记录条目`,
  );
};

const isOfficialReleaseDownload = (value) => {
  if (/\\|%2f|%5c|\.\.|%2e/i.test(value)) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && url.host === 'github.com' && !url.username && !url.password &&
    /^\/bfjnbvf\/kimi-code-monitor\/releases\/download\/[^/]+\/[^/]+$/.test(url.pathname);
};

test('Web 版本守卫：manifest 与 package.json / package-lock 两处一致', () => {
  assert.equal(manifest.version, pkg.version);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
});

test('Web 版本守卫：版本源在 components/web，同步 manifest 与根 CHANGELOG 顶部，且 npm release 脚本存在', () => {
  const webComponent = readJson('components', 'web', 'component.json');
  assert.equal(manifest.version, webComponent.version, 'manifest.version 与 components/web/component.json 版本一致');
  assert.equal(topChangelogVersion(), `v${manifest.version}`);
  const webChangelog = fs.readFileSync(path.join(ROOT, 'components', 'web', 'CHANGELOG.md'), 'utf8');
  assertChangelogHasVersion(webChangelog, webComponent.version, 'components/web/CHANGELOG.md');
  assert.equal(pkg.scripts.release, 'node scripts/release.mjs');
  assert.equal(pkg.scripts.announce, 'node scripts/announce-release.mjs');
});

test('组件与 CLI 版本守卫：各自 CHANGELOG 覆盖自己的 component.json 版本源，不要求彼此相等', () => {
  for (const id of ['skill', 'panel', 'pet', 'preview', 'search', 'cli']) {
    const component = readJson('components', id, 'component.json');
    const componentChangelog = fs.readFileSync(path.join(ROOT, 'components', id, 'CHANGELOG.md'), 'utf8');
    assertChangelogHasVersion(componentChangelog, component.version, `components/${id}/CHANGELOG.md`);
  }
});

test('桥接过渡守卫：MAINTENANCE.md 4 个桥接字段与 release/bridge.json 严格一致（临时）', () => {
  assert.equal(maintenanceField('skill-version'), bridge.skillVersion);
  assert.equal(maintenanceField('patch-version'), bridge.patchVersion);
  assert.equal(topUpdateEntry(), bridge.skillVersion);
  assert.equal(topPatchEntry(), bridge.patchVersion);
  const topEntry = maintenance.split(/^## /m)[1] || '';
  assert.ok(topEntry.includes(`配套面板 ${bridge.patchVersion}`));

  const expectedSkillUrl = `https://github.com/bfjnbvf/kimi-code-monitor/releases/download/${bridge.tag}/${bridge.skillAsset}`;
  const expectedPatchUrl = `https://github.com/bfjnbvf/kimi-code-monitor/releases/download/${bridge.tag}/${bridge.patchAsset}`;
  assert.equal(maintenanceField('skill-download'), expectedSkillUrl);
  assert.equal(maintenanceField('patch-download'), expectedPatchUrl);
});

test('桥接过渡守卫：下载地址属于本仓库官方 Release（临时）', () => {
  assert.ok(isOfficialReleaseDownload(maintenanceField('skill-download')));
  assert.ok(isOfficialReleaseDownload(maintenanceField('patch-download')));
});

test('下载地址安全校验拒绝路径穿越、编码路径与非官方来源', () => {
  for (const value of [
    'https://github.com/bfjnbvf/kimi-code-monitor/releases/download/../../archive/refs/heads/main.zip',
    'https://github.com/bfjnbvf/kimi-code-monitor/releases/download/v3.6.0/%2e%2e%2fmain.zip',
    'https://github.com/bfjnbvf/kimi-code-monitor/releases/download/v3.6.0/a%2fb.zip',
    'https://example.com/bfjnbvf/kimi-code-monitor/releases/download/v3.6.0/skill.zip',
  ]) assert.equal(isOfficialReleaseDownload(value), false, value);
});
