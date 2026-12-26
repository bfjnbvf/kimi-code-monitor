import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { distDirOf } from '../src/client-app.mjs';
import { zipDirectory } from '../scripts/lib/zip.mjs';
import { runAdapter } from '../skill/scripts/kcmctl.mjs';
import { readProviders, readProviderKey } from '../skill/scripts/client-providers.mjs';
import { managePet, petHome } from '../components/pet/pet-manager.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KCMCTL = path.join(ROOT, 'skill/scripts/kcmctl.mjs');
const CLIENT_PROVIDERS = path.join(ROOT, 'skill/scripts/client-providers.mjs');

function makeWork(t, prefix = 'kcm-skill-pet-fix-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeClient(root) {
  const dist = distDirOf(root);
  fs.mkdirSync(path.join(dist, 'kcm'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html><head><script src="/kcm/loader.js?v=abc12345"></script></head></html>\n');
  fs.writeFileSync(path.join(dist, 'kcm', 'loader.js'), '// panel loader\n');
  fs.writeFileSync(path.join(dist, 'kcm', 'VERSION'), '3.9.0\n');
  return { app: root, dist };
}

function writeTestAdapter(dir, {
  id = 'demo',
  version = '1.0.0',
  logFile = '',
  failActions = [],
  okFalseActions = [],
  lieOnEnable = false,
  dirtyFailInstall = false,
  installEnabled = true,
} = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'component.json'), JSON.stringify({
    id, version, adapter: { runtime: 'node', entry: 'adapter.mjs' },
  }));
  fs.writeFileSync(path.join(dir, 'VERSION'), version);
  const source = `
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const action = args[0];
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
const app = opt('--app') || process.env.KIMI_CODE_HOME;
const snapshot = opt('--snapshot');
const stateDir = path.join(app, 'payload', ${JSON.stringify(id)});
const manifest = JSON.parse(fs.readFileSync(path.join(here, 'component.json'), 'utf8'));
const logFile = ${JSON.stringify(logFile)};
if (logFile) fs.appendFileSync(logFile, JSON.stringify({ version: manifest.version, action }) + '\\n');
const failActions = ${JSON.stringify(failActions)};
const okFalseActions = ${JSON.stringify(okFalseActions)};
if (failActions.includes(action)) {
  console.error('forced fail ' + action);
  process.exit(1);
}
if (okFalseActions.includes(action)) {
  console.log(JSON.stringify({ ok: false, installed: false, enabled: false, status: 'error', error: 'soft-fail-' + action }));
  process.exit(0);
}
if (action === 'install') {
  if (${dirtyFailInstall}) {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'version'), manifest.version);
    fs.writeFileSync(path.join(stateDir, 'enabled'), 'false');
    fs.writeFileSync(path.join(stateDir, 'revision'), '999');
    fs.writeFileSync(path.join(stateDir, 'leftover'), 'partial');
    console.error('dirty install failure');
    process.exit(1);
  }
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'version'), manifest.version);
  fs.writeFileSync(path.join(stateDir, 'enabled'), String(${installEnabled}));
} else if (action === 'enable' || action === 'disable') {
  if (fs.existsSync(path.join(stateDir, 'version'))) {
    const value = action === 'enable' ? ${lieOnEnable} ? 'false' : 'true' : 'false';
    fs.writeFileSync(path.join(stateDir, 'enabled'), value);
  }
} else if (action === 'uninstall') {
  fs.rmSync(stateDir, { recursive: true, force: true });
} else if (action === 'snapshot') {
  fs.mkdirSync(snapshot, { recursive: true });
  const existed = fs.existsSync(stateDir);
  fs.writeFileSync(path.join(snapshot, 'meta.json'), JSON.stringify({ existed }));
  if (existed) fs.cpSync(stateDir, path.join(snapshot, 'state'), { recursive: true });
} else if (action === 'restore') {
  const metaFile = path.join(snapshot, 'meta.json');
  if (fs.existsSync(metaFile)) {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    fs.rmSync(stateDir, { recursive: true, force: true });
    if (meta.existed) fs.cpSync(path.join(snapshot, 'state'), stateDir, { recursive: true });
  }
}
const installed = fs.existsSync(path.join(stateDir, 'version'));
const enabled = installed && fs.readFileSync(path.join(stateDir, 'enabled'), 'utf8') === 'true';
console.log(JSON.stringify({ ok: true, installed, enabled, status: !installed ? 'not-installed' : enabled ? 'enabled' : 'disabled', version: installed ? fs.readFileSync(path.join(stateDir, 'version'), 'utf8') : '' }));
`;
  fs.writeFileSync(path.join(dir, 'adapter.mjs'), source);
  return dir;
}

function packageComponent(root, id, adapterDir, version) {
  const zip = path.join(root, 'releases', id, `kcm-${id}-v${version}.zip`);
  zipDirectory(adapterDir, zip);
  return zip;
}

function writeRegistry(root, entries) {
  const registry = { schemaVersion: 1, repo: 'https://github.com/bfjnbvf/kimi-code-monitor', components: {} };
  for (const { id, version, zip, requires } of entries) {
    const relative = `releases/${id}/kcm-${id}-v${version}.zip`;
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (path.resolve(zip) !== path.resolve(target)) fs.copyFileSync(zip, target);
    registry.components[id] = {
      version,
      url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/${relative}`,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'),
      changelog: `# Changelog\n\n## v${version}\n\n- test`,
      ...(requires ? { requires } : {}),
    };
  }
  const file = path.join(root, 'registry.json');
  fs.writeFileSync(file, JSON.stringify(registry, null, 2));
  return file;
}

function writeInstalledFile(home, components) {
  const file = path.join(home, 'kcm', 'installed.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, components }));
  return file;
}

function readInstalledFile(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'kcm', 'installed.json'), 'utf8'));
}

function ctlEnv(home, source, registry, extra = {}) {
  const env = { ...process.env, KIMI_CODE_HOME: home, ...extra };
  delete env.KCM_COMPONENTS_SRC;
  if (source) env.KCM_COMPONENTS_SRC = source;
  if (registry) {
    env.KCM_REGISTRY_FILE = registry;
    env.KCM_PACKAGE_ROOT = path.dirname(registry);
  }
  return env;
}

function runCtl(home, source, registry, args, extraEnv = {}) {
  return spawnSync(process.execPath, [KCMCTL, ...args], {
    cwd: ROOT, env: ctlEnv(home, source, registry, extraEnv), encoding: 'utf8',
  });
}

function runPetAdapter(adapter, action, { app, home, snapshot = '', extra = [] } = {}) {
  const args = [adapter, action];
  if (app) args.push('--app', app);
  if (snapshot) args.push('--snapshot', snapshot);
  args.push(...extra);
  const out = execFileSync(process.execPath, args, {
    env: { ...process.env, KIMI_CODE_HOME: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = out.trim().split('\n').filter(Boolean);
  return JSON.parse(lines.at(-1));
}

function makePetLibrary(kimiHome, { enabled = true, ext = 'webp' } = {}) {
  const home = path.join(kimiHome, 'kcm', 'pets');
  fs.mkdirSync(path.join(home, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), `${JSON.stringify({ enabled, activeId: 'pet-demo', scale: 110, revision: 7 }, null, 2)}\n`);
  fs.writeFileSync(path.join(home, 'pets.json'), `${JSON.stringify([{ id: 'pet-demo', name: 'Demo', assetExt: ext }], null, 2)}\n`);
  fs.writeFileSync(path.join(home, 'assets', `pet-demo.${ext}`), `pet-${ext}-bytes`);
  return home;
}

function seedPetRuntime(dist, { enabled = true, ext = 'webp' } = {}) {
  const runtime = path.join(dist, 'kcm', 'pet');
  fs.mkdirSync(runtime, { recursive: true });
  for (const other of ['webp', 'png']) fs.rmSync(path.join(runtime, `active.${other}`), { force: true });
  fs.writeFileSync(path.join(runtime, `active.${ext}`), `pet-${ext}-bytes`);
  fs.writeFileSync(path.join(runtime, 'config.js'), `window.__kcmPetConfig = ${JSON.stringify({ enabled, activeId: 'pet-demo', scale: 110, revision: 7, assetExt: ext })};\n`);
  return runtime;
}

async function makePetSource(root) {
  const source = path.join(root, 'components');
  const petDir = path.join(source, 'pet');
  fs.mkdirSync(petDir, { recursive: true });
  for (const name of ['adapter.mjs', 'component.json']) {
    fs.copyFileSync(path.join(ROOT, 'components/pet', name), path.join(petDir, name));
  }
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(petDir, 'client-app.mjs'));
  await build({
    entryPoints: [path.join(ROOT, 'components/pet/pet-manager.mjs')],
    bundle: true, platform: 'node', format: 'esm', target: 'node18', logLevel: 'silent',
    outfile: path.join(petDir, 'pet-manager.mjs'),
  });
  return source;
}

test('kcmctl 首装回滚使用快照恢复：保留未登记既有载荷，不误删既有未登记适配器缓存', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const app = path.join(work, 'client-dist');
  fs.mkdirSync(path.join(app, 'payload', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'version'), '0.9.0');
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'enabled'), 'false');
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'keep.txt'), 'user-existing-data');

  const pkg = writeTestAdapter(path.join(work, 'pkg'), { version: '1.0.0', dirtyFailInstall: true });
  const registry = writeRegistry(work, [{ id: 'demo', version: '1.0.0', zip: packageComponent(work, 'demo', pkg, '1.0.0') }]);
  writeInstalledFile(home, {});

  const failed = runCtl(home, '', registry, ['install', 'demo', '--app', app, '--json']);
  assert.equal(failed.status, 1);
  assert.equal(fs.existsSync(path.join(app, 'payload', 'demo', 'leftover')), false, '回滚不得保留失败安装残留');
  assert.equal(fs.readFileSync(path.join(app, 'payload', 'demo', 'version'), 'utf8'), '0.9.0');
  assert.equal(fs.readFileSync(path.join(app, 'payload', 'demo', 'keep.txt'), 'utf8'), 'user-existing-data', '回滚必须保留安装前就存在的用户文件');
  assert.equal(readInstalledFile(home).components.demo, undefined);
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'demo', 'adapter')), false);

  const cacheDir = path.join(home, 'kcm', 'demo', 'adapter');
  const goodPkg = writeTestAdapter(path.join(work, 'pkg-good'), { version: '1.0.0' });
  const goodRegistry = writeRegistry(path.join(work, 'good-reg'), [{ id: 'demo', version: '1.0.0', zip: packageComponent(work, 'demo', goodPkg, '1.0.0') }]);
  writeTestAdapter(cacheDir, { version: '0.8.0' });
  fs.writeFileSync(path.join(cacheDir, 'sentinel.txt'), 'previous-unregistered-cache');
  const blockedTmp = path.join(home, 'kcm', 'installed.json.tmp-' + process.pid);
  fs.mkdirSync(blockedTmp, { recursive: true });
  t.after(() => fs.rmSync(blockedTmp, { recursive: true, force: true }));

  const prevHome = process.env.KIMI_CODE_HOME;
  const prevReg = process.env.KCM_REGISTRY_FILE;
  const prevPkgRoot = process.env.KCM_PACKAGE_ROOT;
  try {
    process.env.KIMI_CODE_HOME = home;
    process.env.KCM_REGISTRY_FILE = goodRegistry;
    process.env.KCM_PACKAGE_ROOT = path.dirname(goodRegistry);
    const { installComponent } = await import('../skill/scripts/kcmctl.mjs');
    await assert.rejects(installComponent('demo', app), /EISDIR|EACCES|directory|file/i);
  } finally {
    if (prevHome === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = prevHome;
    if (prevReg === undefined) delete process.env.KCM_REGISTRY_FILE; else process.env.KCM_REGISTRY_FILE = prevReg;
    if (prevPkgRoot === undefined) delete process.env.KCM_PACKAGE_ROOT; else process.env.KCM_PACKAGE_ROOT = prevPkgRoot;
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(cacheDir, 'component.json'), 'utf8')).version, '0.8.0', 'writeInstalled 失败回滚后应恢复安装前已有的适配器缓存');
  assert.equal(fs.readFileSync(path.join(cacheDir, 'sentinel.txt'), 'utf8'), 'previous-unregistered-cache');
  assert.equal(fs.readFileSync(path.join(app, 'payload', 'demo', 'keep.txt'), 'utf8'), 'user-existing-data');

  fs.rmSync(cacheDir, { recursive: true, force: true });
  try {
    process.env.KIMI_CODE_HOME = home;
    process.env.KCM_REGISTRY_FILE = goodRegistry;
    process.env.KCM_PACKAGE_ROOT = path.dirname(goodRegistry);
    const { installComponent } = await import('../skill/scripts/kcmctl.mjs');
    await assert.rejects(installComponent('demo', app));
  } finally {
    if (prevHome === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = prevHome;
    if (prevReg === undefined) delete process.env.KCM_REGISTRY_FILE; else process.env.KCM_REGISTRY_FILE = prevReg;
    if (prevPkgRoot === undefined) delete process.env.KCM_PACKAGE_ROOT; else process.env.KCM_PACKAGE_ROOT = prevPkgRoot;
  }
  assert.equal(fs.existsSync(cacheDir), false, '原本没有适配器缓存时回滚不得遗留新缓存');
});

test('kcmctl repair 按登记开关恢复、失败快照回滚，repair --all 失败隔离且 stdout 保持 JSON', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const app = path.join(work, 'client-dist');
  fs.mkdirSync(app, { recursive: true });
  const source = path.join(work, 'components');
  writeTestAdapter(path.join(source, 'alpha'), { id: 'alpha', version: '1.0.0' });
  writeTestAdapter(path.join(source, 'beta'), { id: 'beta', version: '1.0.0' });
  writeTestAdapter(path.join(source, 'gamma'), { id: 'gamma', version: '1.0.0' });

  for (const id of ['alpha', 'beta', 'gamma']) {
    const cached = path.join(home, 'kcm', id, 'adapter');
    fs.cpSync(path.join(source, id), cached, { recursive: true });
    execFileSync(process.execPath, [path.join(cached, 'adapter.mjs'), 'install', '--app', app], { env: { ...process.env, KIMI_CODE_HOME: home } });
  }
  writeInstalledFile(home, {
    alpha: { version: '1.0.0', status: 'disabled' },
    beta: { version: '1.0.0', status: 'enabled' },
    gamma: { version: '1.0.0', status: 'enabled' },
  });

  // beta 关闭状态应被 repair 恢复回 enabled 之外的登记状态：先把 beta 改为 disabled 登记
  writeInstalledFile(home, {
    alpha: { version: '1.0.0', status: 'enabled' },
    beta: { version: '1.0.0', status: 'disabled' },
  });
  // alpha 初始 enabled，install 后保持 enabled
  const r1 = runCtl(home, source, '', ['repair', 'beta', '--app', app, '--json']);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).enabled, false);
  assert.equal(readInstalledFile(home).components.beta.status, 'disabled');
  assert.equal(fs.readFileSync(path.join(app, 'payload', 'beta', 'enabled'), 'utf8'), 'false', '登记关闭的组件 repair 后必须保持关闭');

  // 修复前快照：gamma 启用缓存适配器模拟修复中 dirty 失败并回滚 revision 与开关
  const snapHome = path.join(work, 'snap-home');
  writeTestAdapter(path.join(snapHome, 'kcm', 'demo', 'adapter'), { version: '1.0.0', dirtyFailInstall: true });
  writeTestAdapter(path.join(work, 'dirty-src', 'demo'), { version: '1.0.0', dirtyFailInstall: true });
  fs.mkdirSync(path.join(app, 'payload', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'version'), '1.0.0');
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'enabled'), 'true');
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'revision'), '7');
  writeInstalledFile(snapHome, { demo: { version: '1.0.0', status: 'enabled' } });
  const rRepair = runCtl(snapHome, '', '', ['repair', 'demo', '--app', app, '--json']);
  assert.equal(rRepair.status, 1);
  assert.equal(fs.readFileSync(path.join(app, 'payload', 'demo', 'revision'), 'utf8'), '7', 'repair 失败必须回滚 revision');
  assert.equal(fs.readFileSync(path.join(app, 'payload', 'demo', 'enabled'), 'utf8'), 'true');
  assert.equal(fs.existsSync(path.join(app, 'payload', 'demo', 'leftover')), false);
  assert.equal(readInstalledFile(snapHome).components.demo.status, 'enabled');

  // repair --all：alpha 与 beta 正常，gamma 修复失败；全部跑完且退出码 1、stdout 为 JSON
  writeTestAdapter(path.join(source, 'gamma'), { id: 'gamma', version: '1.0.0', dirtyFailInstall: true });
  fs.cpSync(path.join(source, 'gamma'), path.join(home, 'kcm', 'gamma', 'adapter'), { recursive: true, force: true });
  writeInstalledFile(home, {
    alpha: { version: '1.0.0', status: 'enabled' },
    beta: { version: '1.0.0', status: 'disabled' },
    gamma: { version: '1.0.0', status: 'enabled' },
    zeta: { version: '1.0.0', status: 'declined' },
  });
  const all = runCtl(home, source, '', ['repair', '--all', '--app', app, '--json']);
  assert.equal(all.status, 1, `stderr=${all.stderr}\nstdout=${all.stdout}`);
  assert.ok(all.stdout.trim(), `stdout 不应为空：${all.stderr}`);
  const parsed = JSON.parse(all.stdout);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.results.map((r) => r.id).sort(), ['alpha', 'beta']);
  assert.deepEqual(parsed.failed.map((f) => f.id), ['gamma']);
  assert.match(parsed.failed[0].error, /dirty install failure|Command failed|forced/i);
});

test('kcmctl enable 在无匹配版本适配器缓存的迁移组件上补齐缓存并同步版本', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const app = path.join(work, 'client-dist');
  fs.mkdirSync(path.join(app, 'payload', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'version'), '1.0.0');
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'enabled'), 'false');
  fs.writeFileSync(path.join(app, 'payload', 'demo', 'enabled'), 'true');
  writeInstalledFile(home, { demo: { version: '1.0.0', status: 'disabled' } });
  const pkg = writeTestAdapter(path.join(work, 'pkg'), { version: '1.1.0', installEnabled: true });
  const registry = writeRegistry(work, [{ id: 'demo', version: '1.1.0', zip: packageComponent(work, 'demo', pkg, '1.1.0') }]);

  const result = runCtl(home, '', registry, ['enable', 'demo', '--app', app, '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, id: 'demo', enabled: true, uninstalled: false });
  assert.deepEqual(readInstalledFile(home).components.demo, { version: '1.1.0', status: 'enabled' });
  const cacheDir = path.join(home, 'kcm', 'demo', 'adapter');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cacheDir, 'component.json'), 'utf8')).version, '1.1.0');
  assert.equal(fs.readFileSync(path.join(cacheDir, 'VERSION'), 'utf8'), '1.1.0');
  assert.equal(fs.readFileSync(path.join(app, 'payload', 'demo', 'version'), 'utf8'), '1.1.0');
});

test('runAdapter 对非 status/restore 的 ok:false 抛错，enable/disable 后核对实际开关且不写错误账本', (t) => {
  const work = makeWork(t);
  const dir = writeTestAdapter(path.join(work, 'soft'), { okFalseActions: ['enable', 'install'] });
  assert.throws(() => runAdapter('demo', 'enable', { dir }), /soft-fail-enable/);
  const st = runAdapter('demo', 'status', { dir });
  assert.equal(typeof st.ok, 'boolean');
  const rest = runAdapter('demo', 'restore', { dir });
  assert.equal(typeof rest.ok, 'boolean');
  const softDir = writeTestAdapter(path.join(work, 'soft2'), { okFalseActions: ['status', 'restore'] });
  assert.equal(runAdapter('demo', 'status', { dir: softDir }).ok, false);
  assert.equal(runAdapter('demo', 'restore', { dir: softDir }).ok, false);

  const home = path.join(work, 'home');
  const app = path.join(work, 'client-dist');
  const source = path.join(work, 'components');
  const cached = path.join(home, 'kcm', 'demo', 'adapter');
  writeTestAdapter(cached, { lieOnEnable: true });
  writeTestAdapter(path.join(source, 'demo'), { lieOnEnable: true });
  writeInstalledFile(home, { demo: { version: '1.0.0', status: 'disabled' } });
  const res = runCtl(home, source, '', ['enable', 'demo', '--app', app, '--json']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /状态核对失败/);
  assert.equal(readInstalledFile(home).components.demo.status, 'disabled', 'enable 后核对失败不得写 enabled 到账本');
});

test('installSkill 拒绝覆盖 git 工作区内的源码技能目录（可用显式环境变量豁免），并容忍提交后清理失败', async (t) => {
  const work = makeWork(t);
  const repo = path.join(work, 'repo');
  const bundleDir = path.join(repo, 'skill');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src/component-registry.mjs'), path.join(repo, 'src/component-registry.mjs'));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(repo, 'src/client-app.mjs'));
  fs.mkdirSync(path.join(repo, 'src/pet'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src/pet/install.js'), path.join(repo, 'src/pet/install.js'));
  fs.mkdirSync(path.join(bundleDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.git')); // 目录形式的 .git 标记
  fs.writeFileSync(path.join(bundleDir, 'MAINTENANCE.md'), 'skill-version: 1.0\n');
  fs.writeFileSync(path.join(bundleDir, 'SKILL.md'), 'original');
  fs.copyFileSync(KCMCTL, path.join(bundleDir, 'scripts', 'kcmctl.mjs'));

  const stage = path.join(work, 'stage');
  const nextBundle = path.join(stage, 'kimi-code-monitor');
  fs.mkdirSync(path.join(nextBundle, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(nextBundle, 'MAINTENANCE.md'), 'skill-version: 99.0\n');
  fs.writeFileSync(path.join(nextBundle, 'SKILL.md'), 'replaced');
  fs.writeFileSync(path.join(nextBundle, 'component.json'), JSON.stringify({ id: 'skill', version: '99.0', adapter: { entry: 'builtin:skill' } }));
  fs.copyFileSync(KCMCTL, path.join(nextBundle, 'scripts', 'kcmctl.mjs'));
  const zip = path.join(work, 'releases', 'skill', 'kcm-skill-v99.0.zip');
  zipDirectory(stage, zip);
  const registry = writeRegistry(work, [{ id: 'skill', version: '99.0', zip }]);
  const home = path.join(work, 'home');
  writeInstalledFile(home, { skill: { version: '1.0', status: 'enabled' } });

  const ctlPath = path.join(bundleDir, 'scripts', 'kcmctl.mjs');
  const runSkillUpdate = (extraEnv = {}) => spawnSync(process.execPath, [ctlPath, 'update', 'skill', '--json'], {
    env: ctlEnv(home, '', registry, extraEnv), encoding: 'utf8',
  });
  const refused = runSkillUpdate();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /git 工作区/);
  assert.equal(fs.readFileSync(path.join(bundleDir, 'SKILL.md'), 'utf8'), 'original');

  fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
  fs.writeFileSync(path.join(repo, '.git'), 'gitdir: /elsewhere/worktree'); // worktree 文件形式的 .git
  assert.equal(runSkillUpdate().status, 1, 'worktree .git 文件同样触发保护');

  const allowed = runSkillUpdate({ KCM_ALLOW_DEV_SKILL_REPLACE: '1' });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(fs.readFileSync(path.join(bundleDir, 'SKILL.md'), 'utf8'), 'replaced');

  // 提交后清理旧备份/暂存目录失败被吞掉，不影响更新成功返回
  fs.rmSync(path.join(repo, '.git'), { force: true });
  const { updateComponent } = await import(pathToFileURL(ctlPath).href);
  writeInstalledFile(path.join(work, 'home2'), { skill: { version: '1.0', status: 'enabled' } });
  const prevHome2 = process.env.KIMI_CODE_HOME;
  try {
    process.env.KIMI_CODE_HOME = home;
    const nextStage2 = path.join(work, 'stage2', 'kimi-code-monitor');
    fs.cpSync(nextBundle, nextStage2, { recursive: true });
    fs.writeFileSync(path.join(nextStage2, 'MAINTENANCE.md'), 'skill-version: 100.0\n');
    fs.writeFileSync(path.join(nextStage2, 'SKILL.md'), 'v100');
    fs.writeFileSync(path.join(nextStage2, 'component.json'), JSON.stringify({ id: 'skill', version: '100.0', adapter: { entry: 'builtin:skill' } }));
    const zip2 = path.join(work, 'releases', 'skill', 'kcm-skill-v100.0.zip');
    zipDirectory(path.join(work, 'stage2'), zip2);
    const reg2 = writeRegistry(path.join(work, 'reg2'), [{ id: 'skill', version: '100.0', zip: zip2 }]);
    process.env.KCM_REGISTRY_FILE = reg2;
    process.env.KCM_PACKAGE_ROOT = path.dirname(reg2);
    const res = await updateComponent('skill', '', {
      fsImpl: {
        ...fs,
        rmSync(target, opts) {
          if (String(target).includes('.bak-') || String(target).includes('.kcm-skill-next-')) {
            throw new Error('simulated cleanup failure');
          }
          return fs.rmSync(target, opts);
        },
      },
    });
    assert.equal(res.version, '100.0');
    assert.equal(fs.readFileSync(path.join(bundleDir, 'SKILL.md'), 'utf8'), 'v100');
  } finally {
    if (prevHome2 === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = prevHome2;
    delete process.env.KCM_REGISTRY_FILE;
    delete process.env.KCM_PACKAGE_ROOT;
  }
});

test('parseArgs 限制 --offline 仅用于 status/list；update --all 排序为 skill → panel → 其它', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const registry = writeRegistry(work, []);
  const offlineBad = runCtl(home, '', registry, ['repair', 'panel', '--offline']);
  assert.equal(offlineBad.status, 1);
  assert.match(offlineBad.stderr, /--offline 仅支持/);
  assert.equal(runCtl(home, '', registry, ['status', '--offline', '--json']).status, 0);
  assert.equal(runCtl(home, '', registry, ['list', '--offline', '--json']).status, 0);

  // update --all 顺序：构造 skill 1.0→99.0、panel 1.0→2.0、alpha 1.0→2.0
  const bundle = path.join(work, 'skill-bundle', 'kimi-code-monitor');
  fs.mkdirSync(path.join(bundle, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(work, 'skill-bundle', 'package.json'), '{"type":"module"}');
  fs.copyFileSync(KCMCTL, path.join(bundle, 'scripts', 'kcmctl.mjs'));
  fs.mkdirSync(path.join(work, 'skill-bundle', 'src'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src/component-registry.mjs'), path.join(work, 'skill-bundle', 'src/component-registry.mjs'));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(work, 'skill-bundle', 'src/client-app.mjs'));
  fs.mkdirSync(path.join(work, 'skill-bundle', 'src/pet'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src/pet/install.js'), path.join(work, 'skill-bundle', 'src/pet/install.js'));
  fs.writeFileSync(path.join(bundle, 'MAINTENANCE.md'), 'skill-version: 1.0\n');
  fs.writeFileSync(path.join(bundle, 'component.json'), JSON.stringify({ id: 'skill', version: '1.0', adapter: { entry: 'builtin:skill' } }));

  const nextStage = path.join(work, 'next-stage');
  const nextSkill = path.join(nextStage, 'kimi-code-monitor');
  fs.cpSync(bundle, nextSkill, { recursive: true });
  fs.writeFileSync(path.join(nextSkill, 'MAINTENANCE.md'), 'skill-version: 99.0\n');
  fs.writeFileSync(path.join(nextSkill, 'component.json'), JSON.stringify({ id: 'skill', version: '99.0', adapter: { entry: 'builtin:skill' } }));
  const skillZip = packageComponent(work, 'skill', nextStage, '99.0');

  const source = path.join(work, 'components');
  writeTestAdapter(path.join(source, 'panel'), { id: 'panel', version: '2.0.0' });
  writeTestAdapter(path.join(source, 'alpha'), { id: 'alpha', version: '2.0.0' });
  const panelZip = packageComponent(work, 'panel', path.join(source, 'panel'), '2.0.0');
  const alphaZip = packageComponent(work, 'alpha', path.join(source, 'alpha'), '2.0.0');
  const updateReg = writeRegistry(work, [
    { id: 'alpha', version: '2.0.0', zip: alphaZip },
    { id: 'panel', version: '2.0.0', zip: panelZip },
    { id: 'skill', version: '99.0', zip: skillZip },
  ]);
  const ctlHome = path.join(work, 'ctl-home');
  writeInstalledFile(ctlHome, {
    alpha: { version: '1.0.0', status: 'enabled' },
    panel: { version: '1.0.0', status: 'enabled' },
    skill: { version: '1.0', status: 'enabled' },
  });
  const updated = spawnSync(process.execPath, [path.join(bundle, 'scripts', 'kcmctl.mjs'), 'update', '--all', '--json'], {
    env: ctlEnv(ctlHome, '', updateReg, { KCM_SKILL_UPDATED_REEXEC: '1' }), encoding: 'utf8',
  });
  assert.equal(updated.status, 0, updated.stderr);
  assert.deepEqual(JSON.parse(updated.stdout).results.map((r) => r.id), ['skill', 'panel', 'alpha']);
});

test('client-providers 对非 2xx 响应抛出 HTTP 状态错误，skill-package target 为 node18', async () => {
  const fetch503 = async () => new Response('service unavailable', { status: 503 });
  await assert.rejects(readProviders(61545, {}, fetch503), /读取供应商信息失败（HTTP 503）/);
  await assert.rejects(readProviderKey(61545, 'p1', {}, fetch503), /读取供应商信息失败（HTTP 503）/);
  const okFetch = async () => new Response(JSON.stringify({ data: { items: [{ id: 'a' }] } }), { status: 200 });
  assert.deepEqual(await readProviders(61545, {}, okFetch), [{ id: 'a' }]);

  const pkgScript = fs.readFileSync(path.join(ROOT, 'scripts/lib/skill-package.mjs'), 'utf8');
  assert.match(pkgScript, /target: 'node18'/);
  assert.doesNotMatch(pkgScript, /target: 'node16'/);
  const probe = spawnSync(process.execPath, [CLIENT_PROVIDERS, '--port', '1'], { env: { ...process.env, KIMI_CODE_HOME: '/tmp/nonexistent-kcm-home' }, encoding: 'utf8' });
  assert.equal(probe.status, 1);
  assert.match(probe.stderr, /FAIL\s+/);
});

test('pet 适配器 status 核对运行副本且不隐式发布：缺素材触发 wiped，repair pet 恢复', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClient(path.join(work, 'client'));
  const source = await makePetSource(work);
  const petAdapter = path.join(source, 'pet', 'adapter.mjs');
  const petPkg = path.join(work, 'pet-pkg');
  fs.cpSync(path.join(source, 'pet'), petPkg, { recursive: true });
  const petVersion = JSON.parse(fs.readFileSync(path.join(petPkg, 'component.json'), 'utf8')).version;
  const registry = writeRegistry(work, [
    { id: 'pet', version: petVersion, zip: packageComponent(work, 'pet', petPkg, petVersion) },
  ]);

  makePetLibrary(home, { enabled: true });
  seedPetRuntime(dist, { enabled: true });
  writeInstalledFile(home, {
    panel: { version: '1.0.0', status: 'enabled' },
    pet: { version: petVersion, status: 'enabled' },
  });

  const st0 = runPetAdapter(petAdapter, 'status', { app, home });
  assert.equal(st0.enabled, true);
  assert.equal(st0.status, 'enabled');

  fs.rmSync(path.join(dist, 'kcm', 'pet', 'active.webp'));
  const stMissing = runPetAdapter(petAdapter, 'status', { app, home });
  assert.equal(stMissing.installed, true);
  assert.equal(stMissing.enabled, false);
  assert.equal(stMissing.status, 'disabled');
  assert.equal(stMissing.runtimeMissing, true);
  assert.equal(fs.existsSync(path.join(dist, 'kcm', 'pet', 'active.webp')), false, 'status 只读，绝不重新发布素材');

  const ctlStatus = JSON.parse(runCtl(home, source, registry, ['status', '--app', app, '--json']).stdout);
  assert.equal(ctlStatus.components.pet.actual.status, 'wiped', '长期库开启但运行素材缺失应触发 kcmctl wiped 判定');
  assert.equal(ctlStatus.components.pet.ok, false);

  const repaired = runCtl(home, source, registry, ['repair', 'pet', '--app', app, '--json']);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(fs.existsSync(path.join(dist, 'kcm', 'pet', 'active.webp')), true);
  assert.equal(runPetAdapter(petAdapter, 'status', { app, home }).enabled, true);

  // config.js 为关闭态但长期库开启：同样报告运行副本不一致
  seedPetRuntime(dist, { enabled: false });
  assert.equal(runPetAdapter(petAdapter, 'status', { app, home }).runtimeMissing, true);

  // PNG 素材核对 active.png
  fs.rmSync(path.join(home, 'kcm', 'pets'), { recursive: true, force: true });
  makePetLibrary(home, { enabled: true, ext: 'png' });
  seedPetRuntime(dist, { enabled: true, ext: 'png' });
  assert.equal(runPetAdapter(petAdapter, 'status', { app, home }).enabled, true);
  fs.rmSync(path.join(dist, 'kcm', 'pet', 'active.png'));
  assert.equal(runPetAdapter(petAdapter, 'status', { app, home }).enabled, false);

  // 长期库本身关闭时，运行副本缺失不标 runtimeMissing 异常
  fs.rmSync(path.join(home, 'kcm', 'pets'), { recursive: true, force: true });
  makePetLibrary(home, { enabled: false });
  fs.rmSync(path.join(dist, 'kcm', 'pet'), { recursive: true, force: true });
  const disabledSt = runPetAdapter(petAdapter, 'status', { app, home });
  assert.equal(disabledSt.enabled, false);
  assert.equal(disabledSt.status, 'disabled');
  assert.equal('runtimeMissing' in disabledSt, false);
});

test('pet-manager 开关同步 installed.json（保留 version/declined），事务失败按原字节回滚且不漂移 revision', async (t) => {
  const work = makeWork(t);
  const kimiHome = path.join(work, 'kimi-home');
  const home = petHome({ KIMI_CODE_HOME: kimiHome });
  const { app } = makeClient(path.join(work, 'client'));
  makePetLibrary(kimiHome, { enabled: true });
  const installedFile = writeInstalledFile(kimiHome, {
    panel: { version: '3.9.0', status: 'enabled' },
    pet: { version: '1.2.3', status: 'enabled' },
  });

  await managePet('disable', '', { home, app });
  assert.deepEqual(JSON.parse(fs.readFileSync(installedFile, 'utf8')).components.pet, { version: '1.2.3', status: 'disabled' });

  // scale 不改开关：不同步
  writeInstalledFile(kimiHome, {
    pet: { version: '1.2.3', status: 'enabled' },
  });
  await managePet('scale', '120', { home, app });
  assert.equal(JSON.parse(fs.readFileSync(installedFile, 'utf8')).components.pet.status, 'enabled', 'scale 不改 enabled 时不应同步覆盖账本');

  // declined 记录不动
  writeInstalledFile(kimiHome, { pet: { version: '1.2.3', status: 'declined' } });
  await managePet('disable', '', { home, app });
  assert.equal(JSON.parse(fs.readFileSync(installedFile, 'utf8')).components.pet.status, 'declined');

  // 自定义 home 且 installed.json 不存在时不创建也不报错
  const customHome = path.join(work, 'custom-pets-dir');
  await managePet('scale', '100', { home: customHome, app });
  assert.equal(fs.existsSync(path.join(work, 'installed.json')), false);

  // 事务回滚：remove 在 publishPet 失败时不删素材、原字节恢复 config/pets 且 revision 不变
  const petHomeDir = petHome({ KIMI_CODE_HOME: kimiHome });
  const beforeConfig = fs.readFileSync(path.join(petHomeDir, 'config.json'));
  const beforePets = fs.readFileSync(path.join(petHomeDir, 'pets.json'));
  const runtimeBefore = fs.readFileSync(path.join(app, 'Contents', 'Resources', 'desktop-dist', 'kcm', 'pet', 'config.js'), 'utf8');
  const noPanelApp = path.join(work, 'no-panel-client');
  fs.mkdirSync(path.join(noPanelApp, 'Contents', 'Resources', 'desktop-dist'), { recursive: true });
  fs.writeFileSync(path.join(noPanelApp, 'Contents', 'Resources', 'desktop-dist', 'index.html'), '<html></html>');

  await assert.rejects(managePet('remove', 'pet-demo', { home: petHomeDir, app: noPanelApp }), /尚未安装面板补丁/);
  assert.deepEqual(fs.readFileSync(path.join(petHomeDir, 'config.json')), beforeConfig, 'remove 失败回滚必须恢复 config.json 原始字节');
  assert.deepEqual(fs.readFileSync(path.join(petHomeDir, 'pets.json')), beforePets, 'remove 失败回滚必须恢复 pets.json 原始字节');
  assert.equal(fs.readFileSync(path.join(petHomeDir, 'assets', 'pet-demo.webp'), 'utf8'), 'pet-webp-bytes', 'remove 失败不得丢失素材文件');
  assert.equal(fs.readFileSync(path.join(app, 'Contents', 'Resources', 'desktop-dist', 'kcm', 'pet', 'config.js'), 'utf8'), runtimeBefore);

  // 自定义 installer 覆盖旧素材、新建素材后抛错：全部回滚
  const beforeAssets = fs.readdirSync(path.join(petHomeDir, 'assets')).sort();
  const brokenInstaller = async (h, cfg, pets) => {
    fs.writeFileSync(path.join(h, 'assets', 'pet-demo.webp'), 'OVERWRITTEN');
    fs.writeFileSync(path.join(h, 'assets', 'pet-new.webp'), 'NEW-FILE');
    pets.push({ id: 'pet-new', name: 'New', assetExt: 'webp' });
    cfg.activeId = 'pet-new';
    cfg.enabled = false;
    fs.writeFileSync(path.join(h, 'config.json'), '{"corrupted":');
    throw new Error('mid-install boom');
  };
  await assert.rejects(managePet('install', 'dummy', { home: petHomeDir, app, installer: brokenInstaller }), /mid-install boom/);
  assert.deepEqual(fs.readFileSync(path.join(petHomeDir, 'config.json')), beforeConfig);
  assert.deepEqual(fs.readFileSync(path.join(petHomeDir, 'pets.json')), beforePets);
  assert.deepEqual(fs.readdirSync(path.join(petHomeDir, 'assets')).sort(), beforeAssets, '新建素材必须清除、被覆盖素材必须还原');
  assert.equal(fs.readFileSync(path.join(petHomeDir, 'assets', 'pet-demo.webp'), 'utf8'), 'pet-webp-bytes');

  const managerSrc = fs.readFileSync(path.join(ROOT, 'components/pet/pet-manager.mjs'), 'utf8');
  const saveFn = managerSrc.slice(managerSrc.indexOf('function saveLibrary'), managerSrc.indexOf('function touch'));
  assert.ok(saveFn.indexOf('pets.json') < saveFn.indexOf('config.json'), 'saveLibrary 必须先写 pets.json 后写 config.json');
});

test('pet 适配器 uninstall 写关闭 config.js 与 runtimeDir 回退、restorePath 原子交换', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClient(path.join(work, 'client'));
  const petAdapter = path.join(ROOT, 'components', 'pet', 'adapter.mjs');
  const petHomeDir = makePetLibrary(home, { enabled: true });
  seedPetRuntime(dist, { enabled: true });
  const runtime = path.join(dist, 'kcm', 'pet');
  fs.writeFileSync(path.join(runtime, 'keep-me.txt'), 'unrelated');

  runPetAdapter(petAdapter, 'uninstall', { app, home, extra: ['--yes'] });
  assert.equal(fs.existsSync(petHomeDir), false);
  assert.equal(fs.existsSync(path.join(runtime, 'active.webp')), false);
  assert.equal(fs.existsSync(path.join(runtime, 'keep-me.txt')), true, '卸载只删除 active 素材，保留目录内无关文件');
  const configJs = fs.readFileSync(path.join(runtime, 'config.js'), 'utf8');
  assert.match(configJs, /^window\.__kcmPetConfig = /);
  assert.ok(configJs.endsWith(';\n'));
  const pub = JSON.parse(configJs.replace(/^window\.__kcmPetConfig = /, '').replace(/;\n$/, ''));
  assert.equal(pub.enabled, false);
  assert.equal(pub.activeId, '');
  assert.equal(pub.scale, 100);
  assert.equal(pub.assetExt, 'webp');
  assert.equal(typeof pub.revision, 'number');
  assert.deepEqual(runPetAdapter(petAdapter, 'status', { app, home }), {
    ok: true, installed: false, enabled: false, status: 'not-installed', pets: 0, version: '',
  });

  // runtimeDir 回退：findClientApp 找不到（无 index.html），但显式 app 的 dist 存在且 kcm 父目录在
  const fallbackApp = path.join(work, 'fallback-app');
  const fallbackDist = distDirOf(fallbackApp);
  fs.mkdirSync(path.join(fallbackDist, 'kcm', 'pet'), { recursive: true });
  fs.writeFileSync(path.join(fallbackDist, 'kcm', 'pet', 'active.webp'), 'orphan-asset');
  runPetAdapter(petAdapter, 'uninstall', { app: fallbackApp, home, extra: ['--yes'] });
  assert.equal(fs.existsSync(path.join(fallbackDist, 'kcm', 'pet', 'active.webp')), false);
  assert.match(fs.readFileSync(path.join(fallbackDist, 'kcm', 'pet', 'config.js'), 'utf8'), /"enabled":false/);

  // kcm 父目录不存在时不创建
  const emptyApp = path.join(work, 'empty-app');
  fs.mkdirSync(distDirOf(emptyApp), { recursive: true });
  runPetAdapter(petAdapter, 'uninstall', { app: emptyApp, home, extra: ['--yes'] });
  assert.equal(fs.existsSync(path.join(distDirOf(emptyApp), 'kcm')), false);

  // restorePath：成功后清理 staged 与 .restore-old 临时目录
  makePetLibrary(home, { enabled: true });
  seedPetRuntime(dist, { enabled: true });
  const snap = path.join(work, 'snap');
  runPetAdapter(petAdapter, 'snapshot', { app, home, snapshot: snap });
  fs.writeFileSync(path.join(runtime, 'active.webp'), 'corrupted');
  runPetAdapter(petAdapter, 'restore', { app, home, snapshot: snap });
  assert.equal(fs.readFileSync(path.join(runtime, 'active.webp'), 'utf8'), 'pet-webp-bytes');
  const leftovers = fs.readdirSync(path.dirname(runtime)).filter((n) => n.includes('.restore'));
  assert.deepEqual(leftovers, []);
});

test('kcmctl uninstall panel 在 panel 卸载失败时回滚保留宠物库、缓存与登记', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const app = path.join(work, 'client-dist');
  fs.mkdirSync(app, { recursive: true });
  const source = path.join(work, 'components');

  // 使用简易测试适配器：pet uninstall 删除 pets 目录；panel uninstall 直接失败
  const petAdapterDir = path.join(source, 'pet');
  fs.mkdirSync(petAdapterDir, { recursive: true });
  fs.writeFileSync(path.join(petAdapterDir, 'component.json'), JSON.stringify({ id: 'pet', version: '1.0.0', adapter: { runtime: 'node', entry: 'adapter.mjs' } }));
  fs.writeFileSync(path.join(petAdapterDir, 'adapter.mjs'), [
    "import fs from 'node:fs';import path from 'node:path';",
    "const pets = path.join(process.env.KIMI_CODE_HOME, 'kcm', 'pets');",
    "if (process.argv[2] === 'uninstall') fs.rmSync(pets, { recursive: true, force: true });",
    "console.log(JSON.stringify({ ok: true, installed: fs.existsSync(pets), enabled: false, status: fs.existsSync(pets) ? 'enabled' : 'not-installed' }));",
  ].join('\n'));
  const panelAdapterDir = path.join(source, 'panel');
  fs.mkdirSync(panelAdapterDir, { recursive: true });
  fs.writeFileSync(path.join(panelAdapterDir, 'component.json'), JSON.stringify({ id: 'panel', version: '1.0.0', adapter: { runtime: 'node', entry: 'adapter.mjs' } }));
  fs.writeFileSync(path.join(panelAdapterDir, 'adapter.mjs'), [
    "const action = process.argv[2];",
    "if (action === 'uninstall') { console.error('panel uninstall failed'); process.exit(1); }",
    "console.log(JSON.stringify({ ok: true, installed: true, enabled: true, status: 'enabled' }));",
  ].join('\n'));

  fs.cpSync(petAdapterDir, path.join(home, 'kcm', 'pet', 'adapter'), { recursive: true });
  fs.cpSync(panelAdapterDir, path.join(home, 'kcm', 'panel', 'adapter'), { recursive: true });
  fs.mkdirSync(path.join(home, 'kcm', 'pets'), { recursive: true });
  writeInstalledFile(home, {
    panel: { version: '1.0.0', status: 'enabled' },
    pet: { version: '1.0.0', status: 'enabled' },
  });

  const res = runCtl(home, source, '', ['uninstall', 'panel', '--app', app, '--json']);
  assert.equal(res.status, 1);
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'pets')), true, 'panel 失败时宠物库必须回滚保留');
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'pet', 'adapter')), true, 'pet 缓存目录回滚保留');
  const installed = readInstalledFile(home);
  assert.ok(installed.components.pet, 'pet 登记回滚保留');
  assert.ok(installed.components.panel, 'panel 卸载失败时 panel 登记仍保留');
});

test('pet 开关同步与 kcmctl enable pet 协同不冲突', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app } = makeClient(path.join(work, 'client'));
  makePetLibrary(home, { enabled: false });
  const source = await makePetSource(work);
  const petVersion = JSON.parse(fs.readFileSync(path.join(source, 'pet', 'component.json'), 'utf8')).version;
  const cachedPetDir = path.join(home, 'kcm', 'pet', 'adapter');
  fs.mkdirSync(path.dirname(cachedPetDir), { recursive: true });
  fs.cpSync(path.join(source, 'pet'), cachedPetDir, { recursive: true });

  // 补一个 panel 登记与缓存目录供依赖检查
  fs.mkdirSync(path.join(home, 'kcm', 'panel', 'adapter'), { recursive: true });
  fs.writeFileSync(path.join(home, 'kcm', 'panel', 'adapter', 'component.json'), JSON.stringify({ id: 'panel', version: '1.0.0', adapter: { entry: 'adapter.mjs' } }));
  fs.writeFileSync(path.join(home, 'kcm', 'panel', 'adapter', 'adapter.mjs'), 'console.log(JSON.stringify({ok:true,installed:true,enabled:true,status:"enabled"}));');
  writeInstalledFile(home, {
    panel: { version: '1.0.0', status: 'enabled' },
    pet: { version: petVersion, status: 'disabled' },
  });

  const en = runCtl(home, '', '', ['enable', 'pet', '--app', app, '--json']);
  assert.equal(en.status, 0, en.stderr);
  assert.deepEqual(readInstalledFile(home).components.pet, { version: petVersion, status: 'enabled' });
  const dis = runCtl(home, '', '', ['disable', 'pet', '--app', app, '--json']);
  assert.equal(dis.status, 0, dis.stderr);
  assert.deepEqual(readInstalledFile(home).components.pet, { version: petVersion, status: 'disabled' });
});


test('skill 更新不受 dotfiles 家目录 .git 误伤；update --all 单项失败隔离；回滚用拍快照的适配器', async (t) => {
  const work = makeWork(t);
  // 1. $HOME 含 dotfiles .git 时正常 skill 更新不被拒
  const dotHome = path.join(work, 'dot-home');
  const targetRoot = path.join(dotHome, 'skills', 'kimi-code-monitor');
  fs.mkdirSync(path.join(dotHome, '.git'), { recursive: true });
  fs.mkdirSync(path.join(dotHome, 'skills', 'src', 'pet'), { recursive: true });
  fs.mkdirSync(path.join(targetRoot, 'scripts'), { recursive: true });
  for (const rel of ['src/component-registry.mjs', 'src/client-app.mjs', 'src/pet/install.js']) {
    fs.copyFileSync(path.join(ROOT, rel), path.join(dotHome, 'skills', rel));
  }
  fs.copyFileSync(KCMCTL, path.join(targetRoot, 'scripts', 'kcmctl.mjs'));
  fs.writeFileSync(path.join(targetRoot, 'MAINTENANCE.md'), 'skill-version: 1.0\n');
  fs.writeFileSync(path.join(targetRoot, 'SKILL.md'), 'old-skill');
  fs.writeFileSync(path.join(targetRoot, 'component.json'), JSON.stringify({ id: 'skill', version: '1.0', adapter: { entry: 'builtin:skill' } }));

  const pkgStage = path.join(work, 'dot-pkg');
  fs.mkdirSync(path.join(pkgStage, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(pkgStage, 'MAINTENANCE.md'), 'skill-version: 2.0\n');
  fs.writeFileSync(path.join(pkgStage, 'SKILL.md'), 'new-skill');
  fs.writeFileSync(path.join(pkgStage, 'component.json'), JSON.stringify({ id: 'skill', version: '2.0', adapter: { entry: 'builtin:skill' } }));
  fs.copyFileSync(KCMCTL, path.join(pkgStage, 'scripts', 'kcmctl.mjs'));
  const skillZip = zipDirectory(pkgStage, path.join(work, 'releases', 'skill', 'kcm-skill-v2.0.zip'));
  const dotReg = writeRegistry(work, [{ id: 'skill', version: '2.0', zip: skillZip }]);
  const dotKcmHome = path.join(dotHome, '.kimi-code');
  writeInstalledFile(dotKcmHome, { skill: { version: '1.0', status: 'enabled' } });
  const dotUpdate = spawnSync(process.execPath, [path.join(targetRoot, 'scripts', 'kcmctl.mjs'), 'update', 'skill', '--json'], {
    env: {
      ...process.env,
      HOME: dotHome,
      USERPROFILE: dotHome,
      KIMI_CODE_HOME: dotKcmHome,
      KCM_REGISTRY_FILE: dotReg,
      KCM_PACKAGE_ROOT: path.dirname(dotReg),
    },
    encoding: 'utf8',
  });
  assert.equal(dotUpdate.status, 0, dotUpdate.stderr);
  assert.equal(fs.readFileSync(path.join(targetRoot, 'SKILL.md'), 'utf8'), 'new-skill');

  // 2. update --all 单项失败不阻断其余组件；缓存版本错配时回滚用拍快照的适配器
  const home = path.join(work, 'ctl-home');
  const source = path.join(work, 'components');
  const srcAlpha1 = path.join(work, 'alpha-1.0');
  writeTestAdapter(srcAlpha1, { id: 'alpha', version: '1.0.0' });
  const srcAlpha2 = path.join(work, 'alpha-2.0-broken');
  writeTestAdapter(srcAlpha2, { id: 'alpha', version: '2.0.0', dirtyFailInstall: true });
  writeTestAdapter(path.join(source, 'beta'), { id: 'beta', version: '2.0.0' });
  const alphaZip = packageComponent(work, 'alpha', srcAlpha2, '2.0.0');
  const betaZip = packageComponent(work, 'beta', path.join(source, 'beta'), '2.0.0');
  const reg = writeRegistry(work, [
    { id: 'alpha', version: '2.0.0', zip: alphaZip },
    { id: 'beta', version: '2.0.0', zip: betaZip },
  ]);
  // 预置缓存目录 alpha 1.0.0 / beta 1.0.0
  fs.cpSync(srcAlpha1, path.join(home, 'kcm', 'alpha', 'adapter'), { recursive: true });
  writeTestAdapter(path.join(home, 'kcm', 'beta', 'adapter'), { id: 'beta', version: '1.0.0' });

  writeInstalledFile(home, {
    alpha: { version: '1.0.0', status: 'enabled' },
    beta: { version: '1.0.0', status: 'enabled' },
  });
  const app = path.join(work, 'fake-app');
  fs.mkdirSync(app, { recursive: true });
  const allRun = spawnSync(process.execPath, [KCMCTL, 'update', '--all', '--app', app, '--json'], {
    env: { ...ctlEnv(home, '', reg), HOME: home, USERPROFILE: home },
    encoding: 'utf8',
  });
  assert.equal(allRun.status, 1, allRun.stderr);
  const payload = JSON.parse(allRun.stdout);
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.failed.map((f) => f.id), ['alpha']);
  assert.deepEqual(payload.results.map((r) => r.id), ['beta']);
  assert.equal(readInstalledFile(home).components.beta.version, '2.0.0');
  assert.equal(readInstalledFile(home).components.alpha.version, '1.0.0');
  assert.equal(fs.existsSync(path.join(app, 'payload', 'alpha', 'leftover')), false, 'alpha 脏安装失败回滚必须清除残留文件');

  // 3. 账本版本 1.5.0 与缓存 1.0.0 不一致：拍快照落到新 staging 适配器，restore 也必须用同一适配器
  const home3 = path.join(work, 'ctl-home-3');
  writeInstalledFile(home3, { alpha: { version: '1.5.0', status: 'enabled' } });
  fs.cpSync(srcAlpha1, path.join(home3, 'kcm', 'alpha', 'adapter'), { recursive: true });
  const { updateComponent } = await import(pathToFileURL(KCMCTL).href);
  const prevHomeEnv = process.env.KIMI_CODE_HOME;
  const prevReg = process.env.KCM_REGISTRY_FILE;
  const prevPkgRoot = process.env.KCM_PACKAGE_ROOT;
  try {
    process.env.KIMI_CODE_HOME = home3;
    process.env.KCM_REGISTRY_FILE = reg;
    process.env.KCM_PACKAGE_ROOT = path.dirname(reg);
    await assert.rejects(updateComponent('alpha', app), /dirty install failure/);
    assert.equal(fs.existsSync(path.join(app, 'payload', 'alpha', 'leftover')), false, '版本错配回滚不得留下脏安装残留');
    assert.equal(readInstalledFile(home3).components.alpha.version, '1.5.0');
  } finally {
    if (prevHomeEnv === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = prevHomeEnv;
    if (prevReg === undefined) delete process.env.KCM_REGISTRY_FILE; else process.env.KCM_REGISTRY_FILE = prevReg;
    if (prevPkgRoot === undefined) delete process.env.KCM_PACKAGE_ROOT; else process.env.KCM_PACKAGE_ROOT = prevPkgRoot;
  }
});
