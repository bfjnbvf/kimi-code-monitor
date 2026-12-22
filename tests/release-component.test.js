// 单目标独立发版脚本回归测试：全部在临时 fixture 仓库执行，不触碰真实仓库 zip、registry 或用户环境。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRelease, bumpVersion, computeNextVersion, upsertChangelogEntry } from '../scripts/release.mjs';
import { verifyReleasesSha256Sums, parseSha256Sums } from '../scripts/lib/sha256sums.mjs';
import { sha256File } from '../scripts/lib/sha256sums.mjs';
import { componentPayloadPath, parseRegistry, extractPackage } from '../src/component-registry.mjs';
import { readZip } from '../scripts/lib/zip.mjs';
import { packSkill } from '../scripts/lib/skill-package.mjs';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIRS = ['scripts', 'src', 'skill', 'rive', 'rules', 'icons', 'releases'];
const FIXTURE_FILES = [
  'manifest.json',
  'package.json',
  'package-lock.json',
  'content.css',
  'popup.css',
  'popup.html',
  'README.md',
  'README.en.md',
  'LICENSE',
  'CHANGELOG.md',
  'docs/CLI-HUD.md',
  'docs/DESKTOP-PATCH.md',
  'release/bridge.json',
];
const COMPONENT_IDS = ['skill', 'panel', 'pet', 'preview', 'search'];

function linkDir(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-single-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const relative of FIXTURE_DIRS) {
    fs.cpSync(path.join(ROOT, relative), path.join(dir, relative), { recursive: true });
  }
  for (const relative of FIXTURE_FILES) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(ROOT, relative), target);
  }
  for (const id of COMPONENT_IDS) {
    fs.cpSync(path.join(ROOT, 'components', id), path.join(dir, 'components', id), {
      recursive: true,
      filter: (source) => !['node_modules', 'dist'].includes(path.basename(source)),
    });
  }
  linkDir(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const previewModules = path.join(ROOT, 'components', 'preview', 'node_modules');
  if (fs.existsSync(previewModules)) linkDir(previewModules, path.join(dir, 'components', 'preview', 'node_modules'));
  return dir;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function nonTargetRegistryState(dir, exceptId) {
  const registry = readJson(path.join(dir, 'releases', 'registry.json'));
  const snapshot = {};
  for (const [id, entry] of Object.entries(registry.components)) {
    if (id === exceptId) continue;
    snapshot[id] = {
      entry,
      zipHash: sha256File(path.join(dir, componentPayloadPath(entry.url))),
    };
  }
  return snapshot;
}

function assertNonTargetUnchanged(dir, exceptId, before) {
  const after = nonTargetRegistryState(dir, exceptId);
  assert.deepEqual(after, before, '未升版组件的注册表条目或 zip 哈希被改动');
}

test('release 版本与 changelog 工具函数：递增、严格大于与条目追加', () => {
  assert.equal(bumpVersion('1.2.3', 'patch'), '1.2.4');
  assert.equal(bumpVersion('1.2.3', 'minor'), '1.3.0');
  assert.equal(bumpVersion('1.2.3', 'major'), '2.0.0');
  assert.equal(bumpVersion('15.1', 'patch'), '15.2');
  assert.equal(bumpVersion('15.1', 'minor'), '15.2');
  assert.equal(bumpVersion('15.1', 'major'), '16.0');
  assert.equal(computeNextVersion('1.2.3', { bump: 'patch' }), '1.2.4');
  assert.throws(() => computeNextVersion('1.2.3', { version: '1.2.2' }), /大于当前版本/);
  assert.throws(() => computeNextVersion('1.2.3', { version: '1.2.3' }), /大于当前版本/);
  assert.equal(computeNextVersion('1.2.3', { version: '1.2.3', allowSame: true }), '1.2.3');

  const initial = '# 标题\n\n## v1.0.0（2026-01-01）\n\n- 旧内容\n';
  const next = upsertChangelogEntry(initial, '1.1.0', ['新功能 A']);
  assert.match(next, /## v1\.1\.0（\d{4}-\d{2}-\d{2}）\n\n- 新功能 A/);
  assert.match(next, /## v1\.0\.0（2026-01-01）\n\n- 旧内容/);
  const appended = upsertChangelogEntry(next, '1.1.0', ['补充 B']);
  assert.equal((appended.match(/## v1\.1\.0/g) || []).length, 1);
  assert.match(appended, /- 新功能 A\n\n- 补充 B/);
});

test('runRelease 校验失败回滚：低版本拒绝且 fixture 文件零改动', async (t) => {
  const dir = makeFixture(t);
  const watch = [
    path.join(dir, 'components', 'pet', 'component.json'),
    path.join(dir, 'components', 'pet', 'CHANGELOG.md'),
    path.join(dir, 'releases', 'registry.json'),
  ].map((file) => [file, fs.readFileSync(file)]);
  await assert.rejects(runRelease({ root: dir, target: 'pet', version: '0.9.0' }), /大于当前版本/);
  for (const [file, content] of watch) assert.ok(content.equals(fs.readFileSync(file)), `失败后不应改写 ${file}`);
});

test('单独发插件 pet：只改 pet 与 registry 单项，其他组件、manifest 与 MAINTENANCE 完全不动', async (t) => {
  const dir = makeFixture(t);
  const beforeOthers = nonTargetRegistryState(dir, 'pet');
  const maintenanceBefore = fs.readFileSync(path.join(dir, 'skill', 'MAINTENANCE.md'));
  const manifestBefore = fs.readFileSync(path.join(dir, 'manifest.json'));
  const sumsBefore = parseSha256Sums(fs.readFileSync(path.join(dir, 'releases', 'SHA256SUMS'), 'utf8'));

  const result = await runRelease({ root: dir, target: 'pet', bump: 'patch', notes: ['宠物单独发版测试'] });
  assert.equal(result.version, '1.0.1');
  assertNonTargetUnchanged(dir, 'pet', beforeOthers);
  assert.ok(maintenanceBefore.equals(fs.readFileSync(path.join(dir, 'skill', 'MAINTENANCE.md'))), 'MAINTENANCE.md 不应被非 skill 升版改动');
  assert.ok(manifestBefore.equals(fs.readFileSync(path.join(dir, 'manifest.json'))), '根 manifest.json 不应随 pet 改动');

  const registry = parseRegistry(fs.readFileSync(path.join(dir, 'releases', 'registry.json'), 'utf8'));
  assert.equal(registry.components.pet.version, '1.0.1');
  assert.ok(registry.components.pet.url.endsWith('/releases/pet/kcm-pet-v1.0.1.zip'));
  assert.ok(registry.components.pet.changelog.includes('宠物单独发版测试'));
  assert.equal(sha256File(result.zipPaths[0]), registry.components.pet.sha256);
  assert.deepEqual(registry.components.pet.requires, ['panel']);

  const sumsAfter = parseSha256Sums(fs.readFileSync(path.join(dir, 'releases', 'SHA256SUMS'), 'utf8'));
  verifyReleasesSha256Sums({ root: dir });
  for (const [file, hash] of sumsBefore) {
    if (!file.startsWith('releases/pet/')) assert.equal(sumsAfter.get(file), hash, `非目标 SHA256SUMS 行被改动：${file}`);
  }
});

test('单独发 search：独立升版且 --install-local 只做静态预检不拉起服务', async (t) => {
  const dir = makeFixture(t);
  const result = await runRelease({ root: dir, target: 'search', bump: 'patch', notes: ['搜索独立发版测试'], installLocal: true });
  assert.equal(result.version, '0.2.1');
  assert.match(result.installSummary, /静态预检/);
  const registry = readJson(path.join(dir, 'releases', 'registry.json'));
  assert.equal(registry.components.search.version, '0.2.1');
  assert.ok(fs.existsSync(path.join(dir, 'releases', 'search', 'kcm-search-v0.2.1.zip')));
});

test('单独发 panel：kcm/VERSION 与包内 component.json 一致，同步桌面补丁与文档，隔离本地安装实测', async (t) => {
  const dir = makeFixture(t);
  const beforeOthers = nonTargetRegistryState(dir, 'panel');
  const manifestBefore = fs.readFileSync(path.join(dir, 'manifest.json'));

  const result = await runRelease({ root: dir, target: 'panel', bump: 'minor', notes: ['面板独立发版测试'], installLocal: true });
  assert.equal(result.version, '4.1.0');
  assertNonTargetUnchanged(dir, 'panel', beforeOthers);
  assert.ok(manifestBefore.equals(fs.readFileSync(path.join(dir, 'manifest.json'))), '面板升版不应改根 manifest.json');

  const registry = readJson(path.join(dir, 'releases', 'registry.json'));
  assert.equal(registry.components.panel.version, '4.1.0');
  assert.ok(result.zipPaths.some((file) => file.endsWith('releases/desktop/kimi-code-monitor-desktop-v4.1.0.zip')));
  for (const zipPath of result.zipPaths) {
    const entries = readZip(fs.readFileSync(zipPath));
    assert.equal(entries.get('kcm/VERSION').data.toString('utf8').trim(), '4.1.0');
  }
  const doc = fs.readFileSync(path.join(dir, 'docs', 'DESKTOP-PATCH.md'), 'utf8');
  assert.ok(doc.includes('releases/desktop/kimi-code-monitor-desktop-v4.1.0.zip'));
  assert.ok(!doc.includes('desktop-v4.0.1.zip'), '旧面板补丁文件名应从文档更新');
  assert.match(result.installSummary, /installed\.json 版本 4\.1\.0/);
});

test('单独发 skill：组件 zip 用技能版本，MAINTENANCE 冻结，本地安装以 component.json 版本入 installed.json', async (t) => {
  const dir = makeFixture(t);
  const beforeOthers = nonTargetRegistryState(dir, 'skill');
  const maintenanceBefore = fs.readFileSync(path.join(dir, 'skill', 'MAINTENANCE.md'));

  const result = await runRelease({ root: dir, target: 'skill', bump: 'minor', notes: ['技能独立发版测试'], installLocal: true });
  assert.equal(result.version, '15.2');
  assertNonTargetUnchanged(dir, 'skill', beforeOthers);
  assert.ok(maintenanceBefore.equals(fs.readFileSync(path.join(dir, 'skill', 'MAINTENANCE.md'))), '单独发 skill 也不改冻结的 MAINTENANCE.md');

  const registry = readJson(path.join(dir, 'releases', 'registry.json'));
  assert.equal(registry.components.skill.version, '15.2');
  assert.ok(registry.components.skill.url.endsWith('/releases/skill/kcm-skill-v15.2.zip'));
  assert.match(result.installSummary, /installed\.json 版本 15\.2/);
  assert.equal(fs.existsSync(path.join(dir, 'kimi-code-monitor-skill-v4.0.1.zip')), false, '单发 skill 不应写根桥接 zip');
});

test('单独发 web 与 cli：各自版本文件、文档直链与 zip 同步，registry 保持不变', async (t) => {
  const dir = makeFixture(t);
  const registryBefore = fs.readFileSync(path.join(dir, 'releases', 'registry.json'));

  const web = await runRelease({ root: dir, target: 'web', bump: 'patch', notes: ['Web 独立发版测试'] });
  assert.equal(web.version, '4.0.2');
  assert.equal(readJson(path.join(dir, 'manifest.json')).version, '4.0.2');
  assert.equal(readJson(path.join(dir, 'package.json')).version, '4.0.2');
  assert.equal(readJson(path.join(dir, 'package-lock.json')).packages[''].version, '4.0.2');
  const webEntries = readZip(fs.readFileSync(web.zipPaths[0]));
  assert.ok(webEntries.get('README.md').data.toString('utf8').includes('web-v4.0.2.zip'), 'Web 包内 README 应已是新链接');
  assert.ok(webEntries.get('dist/background.js').data.toString('utf8').includes('www.kimi.com'), 'Web 包内 background.js 应包含当前源码');
  assert.ok(registryBefore.equals(fs.readFileSync(path.join(dir, 'releases', 'registry.json'))), 'web 发版不应改组件 registry');

  const cli = await runRelease({ root: dir, target: 'cli', bump: 'minor', notes: ['CLI 独立发版测试'] });
  assert.equal(cli.version, '4.1.0');
  assert.equal(readJson(path.join(dir, 'src', 'cli-hud', 'version.json')).version, '4.1.0');
  const cliEntries = readZip(fs.readFileSync(cli.zipPaths[0]));
  assert.ok(cliEntries.get('docs/CLI-HUD.md').data.toString('utf8').includes('cli-v4.1.0.zip'), 'CLI 包内文档应已是新版本链接');
  assert.ok(registryBefore.equals(fs.readFileSync(path.join(dir, 'releases', 'registry.json'))), 'cli 发版不应改组件 registry');

});

test('单独发 preview：独立升版且不改其他组件注册表项', async (t) => {
  const dir = makeFixture(t);
  const beforeOthers = nonTargetRegistryState(dir, 'preview');
  const result = await runRelease({ root: dir, target: 'preview', bump: 'patch', notes: ['预览独立发版测试'] });
  assert.equal(result.version, '0.1.2');
  assertNonTargetUnchanged(dir, 'preview', beforeOthers);
  assert.ok(fs.existsSync(path.join(dir, 'releases', 'preview', 'kcm-preview-v0.1.2.zip')));
});

test('打包后技能 zip 内脚本：check-update.mjs 与 kcmctl.mjs 各自只执行自己的 main 且退出码为 0', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-bundled-skill-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const packed = await packSkill({ root: ROOT, componentOnly: true, releasesDir: path.join(dir, 'releases') });
  const skillDir = path.join(dir, 'installed-skill');
  await extractPackage(fs.readFileSync(packed.componentZip), skillDir);

  const fakeDesktop = path.join(dir, 'Kimi Code.app', 'Contents', 'Resources', 'desktop-dist');
  fs.mkdirSync(fakeDesktop, { recursive: true });
  fs.writeFileSync(path.join(fakeDesktop, 'index.html'), '<html><head></head><body></body></html>\n');

  const registryFile = path.join(dir, 'registry.json');
  fs.writeFileSync(registryFile, JSON.stringify({
    schemaVersion: 1,
    repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
    components: {}
  }));

  const env = { ...process.env };
  for (const key of ['KIMI_CODE_APP_DIR', 'KCM_COMPONENTS_SRC', 'ELECTRON_RUN_AS_NODE']) delete env[key];
  Object.assign(env, {
    KIMI_CODE_HOME: path.join(dir, 'home', '.kimi-code'),
    HOME: path.join(dir, 'home'),
    USERPROFILE: path.join(dir, 'home'),
    KCM_REGISTRY_FILE: registryFile
  });

  const checkRun = spawnSync(process.execPath, [
    path.join(skillDir, 'scripts', 'check-update.mjs'), '--json', '--app', fakeDesktop
  ], { env, encoding: 'utf8' });
  assert.equal(checkRun.status, 0, checkRun.stderr);
  assert.equal(checkRun.stderr.trim(), '', `打包后 check-update stderr 应为空，实际：${checkRun.stderr}`);
  const parsed = JSON.parse(checkRun.stdout);
  assert.ok(parsed.components && typeof parsed.components === 'object');

  const statusRun = spawnSync(process.execPath, [
    path.join(skillDir, 'scripts', 'kcmctl.mjs'), 'status', '--offline', '--json'
  ], { env, encoding: 'utf8' });
  assert.equal(statusRun.status, 0, statusRun.stderr);
  assert.ok(JSON.parse(statusRun.stdout).components);
});
