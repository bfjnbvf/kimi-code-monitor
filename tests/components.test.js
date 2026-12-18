import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  changelogUrl,
  decideComponents,
  extractChangelog,
  extractPackage,
  packageUrl,
  parseRegistry,
  readInstalled,
  writeInstalled,
} from '../src/component-registry.mjs';
import { fetchBytes, installOrUpdate, runAdapter } from '../skill/scripts/kcmctl.mjs';
import { zipDirectory } from '../scripts/lib/zip.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const KCMCTL = path.join(ROOT, 'skill/scripts/kcmctl.mjs');
const REF = 'a'.repeat(40);

function readJson(...segments) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, ...segments), 'utf8'));
}

const PACKAGE_VERSION = readJson('package.json').version;
const PANEL_MANIFEST = readJson('components', 'panel', 'component.json');
const PET_MANIFEST = readJson('components', 'pet', 'component.json');
const PREVIEW_MANIFEST = readJson('components', 'preview', 'component.json');
const SKILL_MANIFEST = readJson('components', 'skill', 'component.json');
const LOCAL_SKILL_VERSION = fs.readFileSync(path.join(ROOT, 'skill', 'MAINTENANCE.md'), 'utf8')
  .match(/^skill-version:\s*(.+)$/m)[1].trim();

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function registryFor(id, version, zip, extra = {}) {
  return {
    schemaVersion: 1,
    repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
    components: {
      [id]: {
        version,
        ref: REF,
        payload: `releases/${id}/kcm-${id}-v${version}.zip`,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex'),
        changelog: `components/${id}/CHANGELOG.md`,
        ...extra,
      },
    },
  };
}

function writeRegistry(root, entries) {
  const registry = { schemaVersion: 1, repo: 'https://github.com/bfjnbvf/kimi-code-monitor', components: {} };
  for (const { id, version, zip, extra } of entries) {
    const relative = `releases/${id}/kcm-${id}-v${version}.zip`;
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (path.resolve(zip) !== path.resolve(target)) fs.copyFileSync(zip, target);
    Object.assign(registry.components, registryFor(id, version, target, extra).components);
  }
  const file = path.join(root, 'registry.json');
  fs.writeFileSync(file, JSON.stringify(registry, null, 2));
  return file;
}

// 生成故意携带反斜杠路径的 ZIP：纯 Node 打包器会在写入时拒绝非法条目名，
// 这里复用合法条目名再原位改写 local header 与 central directory 中的名称字节，
// 以继续验证解包侧对恶意路径的独立防护。
function rewriteZipEntryName(zipFile, from, to) {
  assert.equal(Buffer.byteLength(from), Buffer.byteLength(to));
  const buffer = fs.readFileSync(zipFile);
  const source = Buffer.from(from, 'utf8');
  const target = Buffer.from(to, 'utf8');
  let count = 0;
  for (let index = buffer.indexOf(source); index !== -1; index = buffer.indexOf(source, index + 1)) {
    target.copy(buffer, index);
    count += 1;
  }
  assert.equal(count, 2, 'ZIP local header 与 central directory 应各含一次条目名');
  fs.writeFileSync(zipFile, buffer);
}

function makeApp(root, panelVersion = PANEL_MANIFEST.version) {
  const dist = path.join(root, 'desktop-dist');
  fs.mkdirSync(path.join(dist, 'kcm', 'pet'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html><head><script src="/kcm/loader.js?v=abc"></script></head></html>');
  fs.writeFileSync(path.join(dist, 'index.html.bak-kcm'), '<html><head></head></html>');
  fs.writeFileSync(path.join(dist, 'kcm', 'VERSION'), `${panelVersion}\n`);
  fs.writeFileSync(path.join(dist, 'kcm', 'loader.js'), '// panel');
  fs.writeFileSync(path.join(dist, 'kcm', 'pet', 'active.webp'), 'pet');
  return dist;
}

function makePetHome(home, enabled = true) {
  const pets = path.join(home, 'kcm', 'pets');
  fs.mkdirSync(path.join(pets, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(pets, 'config.json'), JSON.stringify({ enabled, activeId: 'pet-demo', scale: 100, revision: 1 }));
  fs.writeFileSync(path.join(pets, 'pets.json'), JSON.stringify([{ id: 'pet-demo', name: 'Demo' }]));
  fs.writeFileSync(path.join(pets, 'assets', 'pet-demo.webp'), 'pet');
  return pets;
}

async function makeAdapters(root) {
  const source = path.join(root, 'components');
  const panel = path.join(source, 'panel');
  fs.mkdirSync(panel, { recursive: true });
  for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/panel', name), path.join(panel, name));
  for (const name of ['install.mjs', 'html.js', 'payload.js']) fs.copyFileSync(path.join(ROOT, 'src/panel-app/patch', name), path.join(panel, name));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(panel, 'client-app.mjs'));
  fs.mkdirSync(path.join(panel, 'kcm'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src/panel-app/patch/loader.js'), path.join(panel, 'kcm/loader.js'));
  fs.writeFileSync(path.join(panel, 'kcm', 'VERSION'), `${PANEL_MANIFEST.version}\n`);
  const pet = path.join(source, 'pet');
  fs.mkdirSync(pet, { recursive: true });
  for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/pet', name), path.join(pet, name));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(pet, 'client-app.mjs'));
  await build({
    entryPoints: [path.join(ROOT, 'skill/scripts/pet-manager.mjs')],
    bundle: true, platform: 'node', format: 'esm', target: 'node18', logLevel: 'silent',
    outfile: path.join(pet, 'pet-manager.mjs'),
  });
  const preview = path.join(source, 'preview');
  fs.mkdirSync(preview, { recursive: true });
  for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/preview', name), path.join(preview, name));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(preview, 'client-app.mjs'));
  fs.writeFileSync(path.join(preview, 'kfp.js'), '// preview');
  fs.mkdirSync(path.join(preview, 'wasm'), { recursive: true });
  fs.writeFileSync(path.join(preview, 'wasm', 'module.wasm'), 'wasm');
  return source;
}

function writeGenericAdapter(dir, { id = 'demo', version, defaultEnabled = true, logFile = '', failActions = [] } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { id, version, adapter: { runtime: 'node', entry: 'adapter.mjs' } };
  if (defaultEnabled !== undefined) manifest.defaultEnabled = defaultEnabled;
  fs.writeFileSync(path.join(dir, 'component.json'), JSON.stringify(manifest));
  const source = `import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));const runtime=path.join(here,'runtime');const data=path.join(process.env.KIMI_CODE_HOME,'kcm',${JSON.stringify(id)},'data');
const args=process.argv.slice(2);const action=args[0];const snapshot=args.includes('--snapshot')?args[args.indexOf('--snapshot')+1]:'';
const manifest=JSON.parse(fs.readFileSync(path.join(here,'component.json'),'utf8'));
const log=${JSON.stringify(logFile)};
if(log)fs.appendFileSync(log,JSON.stringify({version:manifest.version,action})+'\\n');
const failures=${JSON.stringify(failActions)};
if(failures.includes(action)){console.log(JSON.stringify({ok:false,installed:false,enabled:false,status:'error',error:'forced-'+action}));process.exit(0);}
if(action==='install'){fs.mkdirSync(runtime,{recursive:true});fs.writeFileSync(path.join(runtime,'version'),manifest.version);fs.writeFileSync(path.join(runtime,'enabled'),'true');fs.mkdirSync(data,{recursive:true});fs.writeFileSync(path.join(data,'keep'),'yes');}
else if(action==='enable'||action==='disable'){fs.mkdirSync(runtime,{recursive:true});fs.writeFileSync(path.join(runtime,'enabled'),String(action==='enable'));}
else if(action==='uninstall')fs.rmSync(runtime,{recursive:true,force:true});
else if(action==='snapshot'){fs.mkdirSync(snapshot,{recursive:true});if(fs.existsSync(runtime))fs.cpSync(runtime,path.join(snapshot,'runtime'),{recursive:true});}
else if(action==='restore'){fs.rmSync(runtime,{recursive:true,force:true});if(fs.existsSync(path.join(snapshot,'runtime')))fs.cpSync(path.join(snapshot,'runtime'),runtime,{recursive:true});}
const installed=fs.existsSync(path.join(runtime,'version'));const enabled=installed&&fs.readFileSync(path.join(runtime,'enabled'),'utf8')==='true';
console.log(JSON.stringify({ok:true,installed,enabled,status:!installed?'not-installed':enabled?'enabled':'disabled',version:installed?fs.readFileSync(path.join(runtime,'version'),'utf8'):manifest.version}));`;
  fs.writeFileSync(path.join(dir, 'adapter.mjs'), source);
  return dir;
}

function makeSkillBundle(root, { skillVersion = LOCAL_SKILL_VERSION, adaptersSource = '' } = {}) {
  const bundle = path.join(root, 'skill-bundle', 'kimi-code-monitor');
  const sharedSrc = path.join(root, 'skill-bundle', 'src');
  fs.mkdirSync(path.join(bundle, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(sharedSrc, 'pet'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skill-bundle', 'package.json'), JSON.stringify({ type: 'module' }));
  fs.copyFileSync(KCMCTL, path.join(bundle, 'scripts', 'kcmctl.mjs'));
  fs.copyFileSync(path.join(ROOT, 'src/component-registry.mjs'), path.join(sharedSrc, 'component-registry.mjs'));
  fs.copyFileSync(path.join(ROOT, 'src/pet/install.js'), path.join(sharedSrc, 'pet/install.js'));
  const maintenance = fs.readFileSync(path.join(ROOT, 'skill/MAINTENANCE.md'), 'utf8')
    .replace(/^skill-version:\s*.+$/m, `skill-version: ${skillVersion}`);
  fs.writeFileSync(path.join(bundle, 'MAINTENANCE.md'), maintenance);
  fs.writeFileSync(path.join(bundle, 'SKILL.md'), '# temporary skill bundle\n');
  fs.writeFileSync(path.join(bundle, 'component.json'), JSON.stringify({ ...SKILL_MANIFEST, version: skillVersion }));
  if (adaptersSource) {
    fs.cpSync(adaptersSource, path.join(bundle, 'adapters'), { recursive: true });
  }
  return bundle;
}

function ctlEnv(home, source, registry, extraEnv = {}) {
  const env = { ...process.env, KIMI_CODE_HOME: home, ...extraEnv };
  delete env.KCM_COMPONENTS_SRC;
  delete env.KCM_NO_MIGRATE;
  if (source) env.KCM_COMPONENTS_SRC = source;
  if (registry) {
    env.KCM_REGISTRY_FILE = registry;
    env.KCM_PACKAGE_ROOT = path.dirname(registry);
  }
  return env;
}

function runCtl(home, source, registry, args, extraEnv = {}) {
  return execFileSync(process.execPath, [KCMCTL, ...args], {
    cwd: ROOT,
    env: ctlEnv(home, source, registry, extraEnv),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runCtlResult(home, source, registry, args, extraEnv = {}) {
  return spawnSync(process.execPath, [KCMCTL, ...args], {
    cwd: ROOT,
    env: ctlEnv(home, source, registry, extraEnv),
    encoding: 'utf8',
  });
}

test('注册表遍历状态、包地址与版本区间更新说明', () => {
  const root = tempDir('kcm-registry-basic-');
  try {
    const zip = path.join(root, 'component-test.zip');
    fs.writeFileSync(zip, 'test');
    const registry = registryFor('search', '1.2.0', zip);
    assert.equal(parseRegistry(registry).components.search.version, '1.2.0');
    assert.equal(packageUrl(registry, 'search'), `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/${REF}/releases/search/kcm-search-v1.2.0.zip`);
    const statuses = decideComponents(registry, { components: { search: { version: '1.0.0', enabled: false } } });
    assert.equal(statuses.search.status, 'update');
    assert.equal(statuses.search.enabled, false);
    const notes = '# X\n## v1.0.0（old）\nold\n## v1.1.0（new）\nnew\n## v1.2.0（latest）\nlatest';
    assert.deepEqual(extractChangelog(notes, '1.0.0', '1.2.0'), ['## v1.1.0（new）\nnew', '## v1.2.0（latest）\nlatest']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('注册表支持不可变 Release 资产地址并拒绝非法 tag/asset', () => {
  const root = tempDir('kcm-registry-release-');
  try {
    const zip = path.join(root, 'component-test.zip');
    fs.writeFileSync(zip, 'test');
    const base = registryFor('panel', PACKAGE_VERSION, zip);
    const release = parseRegistry({
      ...base,
      components: { panel: { ...base.components.panel, tag: `v${PACKAGE_VERSION}`, asset: `kcm-panel-v${PACKAGE_VERSION}.zip` } },
    });
    assert.equal(
      packageUrl(release, 'panel'),
      `https://github.com/bfjnbvf/kimi-code-monitor/releases/download/v${PACKAGE_VERSION}/kcm-panel-v${PACKAGE_VERSION}.zip`,
    );
    assert.equal(
      changelogUrl(release, 'panel'),
      `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/${REF}/components/panel/CHANGELOG.md`,
    );
    for (const patch of [
      { tag: `v${PACKAGE_VERSION}` },
      { asset: `kcm-panel-v${PACKAGE_VERSION}.zip` },
      { tag: '../v1.0.0', asset: 'a.zip' },
      { tag: 'v1.0.0/evil', asset: 'a.zip' },
      { tag: 'v1.0.0.', asset: 'a.zip' },
      { tag: '.hidden', asset: 'a.zip' },
      { tag: 'a..b', asset: 'a.zip' },
      { tag: 'v1.0.0', asset: '../a.zip' },
      { tag: 'v1.0.0', asset: 'sub/a.zip' },
      { tag: 'v1.0.0', asset: 'a%2fb.zip' },
    ]) {
      assert.throws(() => parseRegistry({ ...base, components: { panel: { ...base.components.panel, ...patch } } }), /release (tag|asset)/, JSON.stringify(patch));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('注册表拒绝非法 commit、路径、哈希、组件 ID 和原型键', () => {
  const root = tempDir('kcm-registry-guard-');
  try {
    const zip = path.join(root, 'component-test.zip');
    fs.writeFileSync(zip, 'test');
    const valid = registryFor('search', '1.0.0', zip);
    const entry = valid.components.search;
    assert.throws(() => parseRegistry({ ...valid, components: { search: { ...entry, ref: 'abc' } } }), /完整 commit/);
    for (const payload of ['../x.zip', 'a/../x.zip', '/abs/x.zip', 'a\\b.zip', 'C:/x.zip', 'a//b.zip']) {
      assert.throws(() => parseRegistry({ ...valid, components: { search: { ...entry, payload } } }), /ZIP 路径/, payload);
    }
    assert.throws(() => parseRegistry({ ...valid, components: { search: { ...entry, changelog: '../CHANGELOG.md' } } }), /changelog/);
    assert.throws(() => parseRegistry({ ...valid, components: { search: { ...entry, sha256: 'bad' } } }), /sha256/);
    for (const id of ['../evil', 'a/b', '__proto__', 'constructor', 'prototype', '9bad', 'Bad', 'toString']) {
      assert.throws(() => parseRegistry({ ...valid, components: { [id]: entry } }), /组件 ID 无效/, id);
      assert.throws(() => packageUrl(valid, id), /组件 ID 无效/, id);
      assert.throws(() => changelogUrl(valid, id), /组件 ID 无效/, id);
    }
    const protoRegistry = JSON.parse(`{"schemaVersion":1,"repo":"https://github.com/bfjnbvf/kimi-code-monitor","components":{"__proto__":${JSON.stringify(entry)}}}`);
    assert.throws(() => parseRegistry(protoRegistry), /组件 ID 无效/);
    assert.throws(() => packageUrl(valid, 'toString'), /组件 ID 无效/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本地 installed.json 读写拒绝原型键、路径穿越与非法记录', () => {
  const root = tempDir('kcm-installed-guard-');
  try {
    const home = path.join(root, 'home');
    for (const id of ['__proto__', 'constructor', 'prototype', '../escape', 'a/b']) {
      const value = { schemaVersion: 1, components: { [id]: { version: '1.0.0', enabled: true } } };
      assert.throws(() => writeInstalled(value, home), /组件 ID 无效/, id);
      fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
      fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify(value));
      assert.throws(() => readInstalled(home), /组件 ID 无效/, id);
    }
    assert.throws(() => writeInstalled({ schemaVersion: 1, components: { demo: { version: '../1.0', enabled: true } } }, home), /无效版本号/);
    assert.throws(() => writeInstalled({ schemaVersion: 1, components: { demo: { version: '1.0.0', enabled: 'yes' } } }, home), /开关无效/);
    assert.equal(fs.existsSync(path.join(home, 'kcm', 'installed.json.tmp-' + process.pid)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI 所有生命周期动作拒绝非法组件 ID', () => {
  const root = tempDir('kcm-cli-id-guard-');
  try {
    const home = path.join(root, 'home');
    const registry = writeRegistry(root, []);
    for (const action of ['install', 'update', 'enable', 'disable', 'uninstall', 'repair']) {
      for (const id of ['../evil', '__proto__', 'constructor', 'a/b']) {
        const result = runCtlResult(home, '', registry, [action, id, '--app', path.join(root, 'missing-app')]);
        assert.notEqual(result.status, 0, `${action} ${id}`);
        assert.match(result.stderr, /组件 ID 无效/, `${action} ${id}`);
      }
    }
    assert.equal(fs.existsSync(path.join(root, 'evil')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('通用组件更新保持关闭，卸载保留用户数据', async () => {
  const root = tempDir('kcm-generic-component-');
  try {
    const home = path.join(root, 'home');
    const source = path.join(root, 'components');
    const cached = path.join(home, 'kcm', 'demo', 'adapter');
    writeGenericAdapter(cached, { version: '1.0.0' });
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: { demo: { version: '1.0.0', enabled: false } } }));
    const pkg = writeGenericAdapter(path.join(source, 'demo'), { version: '1.1.0' });
    const zip = path.join(root, 'build', 'kcm-demo-v1.1.0.zip');
    zipDirectory(pkg, zip);
    const registry = writeRegistry(root, [{ id: 'demo', version: '1.1.0', zip }]);
    runCtl(home, source, registry, ['update', 'demo', '--json']);
    const updated = readInstalled(home).components.demo;
    assert.deepEqual(updated, { version: '1.1.0', enabled: false });
    runCtl(home, source, registry, ['uninstall', 'demo', '--json']);
    assert.equal(readInstalled(home).components.demo, undefined);
    assert.equal(fs.readFileSync(path.join(home, 'kcm', 'demo', 'data', 'keep'), 'utf8'), 'yes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('新装组件遵循包清单 defaultEnabled：面板开启、预览默认关闭且可手动开启', async () => {
  const root = tempDir('kcm-preview-component-');
  try {
    const home = path.join(root, 'home');
    const app = makeApp(root);
    const source = await makeAdapters(root);
    const registry = writeRegistry(root, [
      { id: 'preview', version: PREVIEW_MANIFEST.version, zip: (() => { const z = path.join(root, 'build', 'preview.zip'); zipDirectory(path.join(source, 'preview'), z); return z; })() },
      { id: 'panel', version: PACKAGE_VERSION, zip: (() => { const z = path.join(root, 'build', 'panel.zip'); zipDirectory(path.join(source, 'panel'), z); return z; })() },
    ]);
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: {} }));

    assert.equal(PREVIEW_MANIFEST.defaultEnabled, false);
    runCtl(home, source, registry, ['install', 'preview', '--app', app, '--json']);
    assert.deepEqual(readInstalled(home).components.preview, { version: PREVIEW_MANIFEST.version, enabled: false });
    assert.equal(fs.readFileSync(path.join(app, 'kfp', 'VERSION'), 'utf8').trim(), PREVIEW_MANIFEST.version);
    assert.ok(!fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kfp/kfp.js'));

    runCtl(home, source, registry, ['enable', 'preview', '--app', app, '--json']);
    assert.equal(readInstalled(home).components.preview.enabled, true);
    assert.ok(fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kfp/kfp.js'));
    assert.ok(fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kcm/loader.js'));

    runCtl(home, source, registry, ['disable', 'preview', '--app', app, '--json']);
    assert.equal(readInstalled(home).components.preview.enabled, false);
    assert.ok(fs.existsSync(path.join(app, 'kfp')));
    assert.ok(!fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kfp/kfp.js'));

    fs.mkdirSync(path.join(home, 'kcm', 'preview', 'data'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'preview', 'data', 'history'), 'preserved');
    runCtl(home, source, registry, ['uninstall', 'preview', '--app', app, '--json']);
    assert.ok(!fs.existsSync(path.join(app, 'kfp')));
    assert.equal(readInstalled(home).components.preview, undefined);
    assert.equal(fs.readFileSync(path.join(home, 'kcm', 'preview', 'data', 'history'), 'utf8'), 'preserved');

    const emptyHome = path.join(root, 'fresh-home');
    fs.mkdirSync(path.join(emptyHome, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(emptyHome, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: {} }));
    assert.equal(PANEL_MANIFEST.defaultEnabled, true);
    runCtl(emptyHome, source, registry, ['install', 'panel', '--app', app, '--json']);
    assert.deepEqual(readInstalled(emptyHome).components.panel, { version: PANEL_MANIFEST.version, enabled: true });
    assert.ok(fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kcm/loader.js'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('首次迁移保留面板、关闭宠物与关闭预览的真实状态，面板卸载联动清理宠物与素材', async () => {
  const root = tempDir('kcm-panel-pet-component-');
  try {
    const home = path.join(root, 'home');
    const app = makeApp(root);
    makePetHome(home, false);
    const source = await makeAdapters(root);
    runCtl(home, source, '', ['migrate', '--app', app]);
    const migrated = readInstalled(home);
    assert.equal(migrated.components.skill.version, LOCAL_SKILL_VERSION);
    assert.deepEqual(migrated.components.panel, { version: PANEL_MANIFEST.version, enabled: true });
    assert.deepEqual(migrated.components.pet, { version: PET_MANIFEST.version, enabled: false });
    assert.ok(fs.existsSync(path.join(home, 'kcm', 'pets', 'assets', 'pet-demo.webp')));

    fs.rmSync(path.join(home, 'kcm', 'installed.json'));
    runCtl(home, source, '', ['disable', 'panel', '--app', app]);
    fs.rmSync(path.join(home, 'kcm', 'installed.json'));
    runCtl(home, source, '', ['migrate', '--app', app]);
    assert.equal(readInstalled(home).components.panel.enabled, false);

    const status = JSON.parse(runCtl(home, source, '', ['status', '--offline', '--json']));
    assert.equal(status.components.skill.ok, true);
    assert.equal(status.components.skill.actual.version, LOCAL_SKILL_VERSION);
    runCtl(home, source, '', ['uninstall', 'panel', '--app', app]);
    assert.ok(!fs.existsSync(path.join(home, 'kcm', 'pets')));
    assert.ok(!fs.existsSync(path.join(app, 'kcm')));
    const installed = readInstalled(home).components;
    assert.equal(installed.panel, undefined);
    assert.equal(installed.pet, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('适配器优先级：开发覆盖 > 匹配 installed.json 版本的缓存 > 技能引导适配器', async () => {
  const root = tempDir('kcm-adapter-priority-');
  try {
    const home = path.join(root, 'home');
    const logFile = path.join(root, 'calls.jsonl');
    const adapters = await makeAdapters(root);
    const bundle = makeSkillBundle(root, { adaptersSource: adapters });
    const bootstrapCtl = path.join(bundle, 'scripts', 'kcmctl.mjs');
    const { resolveAdapterDir: resolveBundleAdapter } = await import(pathToFileURL(bootstrapCtl).href);
    const cachedDir = path.join(home, 'kcm', 'demo', 'adapter');
    writeGenericAdapter(path.join(bundle, 'adapters', 'demo'), { version: '1.0.0', logFile });
    writeGenericAdapter(cachedDir, { version: '1.0.0', logFile });
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: { demo: { version: '1.0.0', enabled: false } } }));

    const previousSrc = process.env.KCM_COMPONENTS_SRC;
    const previousHome = process.env.KIMI_CODE_HOME;
    try {
      delete process.env.KCM_COMPONENTS_SRC;
      process.env.KIMI_CODE_HOME = home;
      assert.equal(resolveBundleAdapter('demo', '1.0.0'), cachedDir);
      const devDir = writeGenericAdapter(path.join(root, 'dev', 'demo'), { version: '9.9.9', logFile });
      process.env.KCM_COMPONENTS_SRC = path.join(root, 'dev');
      assert.equal(resolveBundleAdapter('demo', '1.0.0'), devDir);
      delete process.env.KCM_COMPONENTS_SRC;

      const bootstrapDir = path.join(bundle, 'adapters', 'demo');
      assert.equal(resolveBundleAdapter('demo', '2.0.0'), bootstrapDir);
    } finally {
      if (previousSrc === undefined) delete process.env.KCM_COMPONENTS_SRC;
      else process.env.KCM_COMPONENTS_SRC = previousSrc;
      if (previousHome === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = previousHome;
    }

    const runBundle = (args) => execFileSync(process.execPath, [bootstrapCtl, ...args], {
      env: ctlEnv(home, '', ''), encoding: 'utf8',
    });
    const status = JSON.parse(runBundle(['status', '--offline', '--json']));
    assert.equal(status.components.demo.ok, true);
    runBundle(['enable', 'demo', '--json']);
    runBundle(['disable', 'demo', '--json']);
    runBundle(['repair', 'demo', '--json']);
    runBundle(['uninstall', 'demo', '--json']);
    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(calls.length >= 5);
    assert.ok(calls.every((call) => call.version === '1.0.0'), JSON.stringify(calls));
    assert.ok(!fs.existsSync(cachedDir));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('版本不匹配缓存回退引导适配器；更新用新适配器，失败回滚用旧适配器', async () => {
  const root = tempDir('kcm-adapter-rollback-');
  try {
    const home = path.join(root, 'home');
    const logFile = path.join(root, 'calls.jsonl');
    const cachedDir = path.join(home, 'kcm', 'demo', 'adapter');
    writeGenericAdapter(cachedDir, { version: '0.8.0', logFile });
    runAdapter('demo', 'install', { dir: cachedDir, home });
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: { demo: { version: '1.0.0', enabled: true } } }));

    const adapters = await makeAdapters(root);
    const bundle = makeSkillBundle(root, { adaptersSource: adapters });
    writeGenericAdapter(path.join(bundle, 'adapters', 'demo'), { version: '0.9.0', logFile });
    const bootstrapCtl = path.join(bundle, 'scripts', 'kcmctl.mjs');
    const runBundle = (args) => spawnSync(process.execPath, [bootstrapCtl, ...args], {
      env: ctlEnv(home, '', ''), encoding: 'utf8',
    });
    const mismatch = JSON.parse(runBundle(['status', '--offline', '--json']).stdout);
    assert.equal(mismatch.components.demo.actual.version, '0.9.0');

    writeGenericAdapter(cachedDir, { version: '1.0.0', logFile });
    runAdapter('demo', 'install', { dir: cachedDir, home });

    const badPkg = writeGenericAdapter(path.join(root, 'pkg-bad', 'demo'), { version: '1.1.0', logFile, failActions: ['status'] });
    const badZip = path.join(root, 'build-bad', 'demo.zip');
    zipDirectory(badPkg, badZip);
    const badRegistry = writeRegistry(path.join(root, 'reg-bad'), [{ id: 'demo', version: '1.1.0', zip: badZip }]);
    fs.rmSync(logFile, { force: true });
    const failed = runCtlResult(home, '', badRegistry, ['update', 'demo', '--json']);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /安装后自检失败/);
    const rollbackCalls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(rollbackCalls.map((c) => `${c.version}:${c.action}`), [
      '1.0.0:snapshot', '1.1.0:install', '1.1.0:status', '1.0.0:restore',
    ]);
    assert.deepEqual(readInstalled(home).components.demo, { version: '1.0.0', enabled: true });
    assert.equal(JSON.parse(fs.readFileSync(path.join(cachedDir, 'component.json'), 'utf8')).version, '1.0.0');
    assert.equal(fs.readFileSync(path.join(cachedDir, 'runtime', 'version'), 'utf8'), '1.0.0');

    const goodPkg = writeGenericAdapter(path.join(root, 'pkg-good', 'demo'), { version: '1.1.0', logFile });
    const goodZip = path.join(root, 'build-good', 'demo.zip');
    zipDirectory(goodPkg, goodZip);
    const goodRegistry = writeRegistry(path.join(root, 'reg-good'), [{ id: 'demo', version: '1.1.0', zip: goodZip }]);
    fs.rmSync(logFile, { force: true });
    runCtl(home, '', goodRegistry, ['update', 'demo', '--json']);
    assert.deepEqual(readInstalled(home).components.demo, { version: '1.1.0', enabled: true });
    assert.equal(JSON.parse(fs.readFileSync(path.join(cachedDir, 'component.json'), 'utf8')).version, '1.1.0');

    fs.rmSync(logFile, { force: true });
    runBundle(['status', '--offline', '--json']);
    runBundle(['disable', 'demo', '--json']);
    runBundle(['repair', 'demo', '--json']);
    const updatedCalls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(updatedCalls.length >= 4);
    assert.ok(updatedCalls.every((call) => call.version === '1.1.0'), JSON.stringify(updatedCalls));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('缓存暂存复制或替换失败时恢复原缓存并调用旧适配器 restore', async () => {
  const root = tempDir('kcm-cache-fault-');
  const savedEnv = {
    KIMI_CODE_HOME: process.env.KIMI_CODE_HOME,
    KCM_REGISTRY_FILE: process.env.KCM_REGISTRY_FILE,
    KCM_PACKAGE_ROOT: process.env.KCM_PACKAGE_ROOT,
    KCM_COMPONENTS_SRC: process.env.KCM_COMPONENTS_SRC,
  };
  try {
    const home = path.join(root, 'home');
    const logFile = path.join(root, 'calls.jsonl');
    const cachedDir = path.join(home, 'kcm', 'demo', 'adapter');
    writeGenericAdapter(cachedDir, { version: '1.0.0', logFile });
    runAdapter('demo', 'install', { dir: cachedDir, home });
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: { demo: { version: '1.0.0', enabled: true } } }));
    const pkg = writeGenericAdapter(path.join(root, 'pkg', 'demo'), { version: '1.1.0', logFile });
    const zip = path.join(root, 'build', 'demo.zip');
    zipDirectory(pkg, zip);
    const registry = writeRegistry(root, [{ id: 'demo', version: '1.1.0', zip }]);
    process.env.KIMI_CODE_HOME = home;
    process.env.KCM_REGISTRY_FILE = registry;
    process.env.KCM_PACKAGE_ROOT = path.dirname(registry);
    delete process.env.KCM_COMPONENTS_SRC;

    const assertRolledBack = () => {
      assert.equal(JSON.parse(fs.readFileSync(path.join(cachedDir, 'component.json'), 'utf8')).version, '1.0.0');
      assert.equal(fs.readFileSync(path.join(cachedDir, 'runtime', 'version'), 'utf8'), '1.0.0');
      assert.equal(fs.existsSync(path.join(cachedDir, 'partial.txt')), false);
      assert.deepEqual(fs.readdirSync(path.dirname(cachedDir)).filter((name) => name.startsWith('.adapter-')), []);
      assert.deepEqual(readInstalled(home).components.demo, { version: '1.0.0', enabled: true });
      const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual(calls.map((c) => `${c.version}:${c.action}`), [
        '1.0.0:snapshot', '1.1.0:install', '1.1.0:status', '1.0.0:restore',
      ]);
    };

    fs.rmSync(logFile, { force: true });
    await assert.rejects(
      installOrUpdate('demo', '', {
        fsImpl: {
          ...fs,
          cpSync(source, destination, options) {
            if (path.basename(destination).startsWith('.adapter-next-')) {
              fs.mkdirSync(destination, { recursive: true });
              fs.writeFileSync(path.join(destination, 'partial.txt'), 'partial');
              throw new Error('injected staged cache copy failure');
            }
            return fs.cpSync(source, destination, options);
          },
        },
      }),
      /injected staged cache copy failure/,
    );
    assertRolledBack();

    fs.rmSync(logFile, { force: true });
    let observedRemovedCache = false;
    await assert.rejects(
      installOrUpdate('demo', '', {
        fsImpl: {
          ...fs,
          renameSync(source, destination) {
            if (destination === cachedDir && path.basename(source).startsWith('.adapter-next-')) {
              observedRemovedCache = !fs.existsSync(cachedDir);
              throw new Error('injected cache swap failure');
            }
            return fs.renameSync(source, destination);
          },
        },
      }),
      /injected cache swap failure/,
    );
    assert.equal(observedRemovedCache, true);
    assertRolledBack();
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('内置技能生命周期：状态/启用/修复/更新可用，关闭与卸载明确拒绝', () => {
  const root = tempDir('kcm-builtin-skill-');
  try {
    const home = path.join(root, 'home');
    const app = makeApp(root);
    const bundle = makeSkillBundle(root);
    const ctl = path.join(bundle, 'scripts', 'kcmctl.mjs');
    const run = (args) => spawnSync(process.execPath, [ctl, ...args], {
      env: ctlEnv(home, '', ''), encoding: 'utf8',
    });

    const status = JSON.parse(run(['status', '--offline', '--json', '--app', app]).stdout);
    assert.equal(status.components.skill.actual.enabled, true);
    assert.equal(status.components.skill.actual.version, LOCAL_SKILL_VERSION);

    const enable = JSON.parse(run(['enable', 'skill', '--json']).stdout);
    assert.deepEqual(enable, { ok: true, id: 'skill', enabled: true, alreadyEnabled: true, uninstalled: false });
    const repair = JSON.parse(run(['repair', 'skill', '--json']).stdout);
    assert.equal(repair.ok, true);
    assert.equal(repair.enabled, true);

    for (const action of ['disable', 'uninstall']) {
      const refused = run([action, 'skill', '--json']);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /内置管理技能/);
      assert.doesNotMatch(refused.stderr, /缺少适配器/);
    }
    assert.equal(readInstalled(home).components.skill.enabled, true);

    const nextVersion = '99.0';
    const nextStage = path.join(root, 'next-stage', 'kimi-code-monitor');
    fs.cpSync(bundle, nextStage, { recursive: true });
    fs.writeFileSync(path.join(nextStage, 'MAINTENANCE.md'), `skill-version: ${nextVersion}\npatch-version: ${PACKAGE_VERSION}\n`);
    fs.writeFileSync(path.join(nextStage, 'component.json'), JSON.stringify({ ...SKILL_MANIFEST, version: nextVersion }));
    fs.writeFileSync(path.join(nextStage, 'scripts', 'updated.txt'), 'yes');
    const zip = path.join(root, 'build', 'skill.zip');
    zipDirectory(path.join(root, 'next-stage'), zip);
    const registry = writeRegistry(root, [{ id: 'skill', version: nextVersion, zip }]);
    const updated = spawnSync(process.execPath, [ctl, 'update', 'skill', '--json'], {
      env: ctlEnv(home, '', registry), encoding: 'utf8',
    });
    assert.equal(updated.status, 0, updated.stderr);
    assert.deepEqual(readInstalled(home).components.skill, { version: nextVersion, enabled: true });
    assert.match(fs.readFileSync(path.join(bundle, 'MAINTENANCE.md'), 'utf8'), new RegExp(`^skill-version: ${nextVersion}$`, 'm'));
    assert.equal(fs.readFileSync(path.join(bundle, 'scripts', 'updated.txt'), 'utf8'), 'yes');
    assert.deepEqual(fs.readdirSync(path.join(root, 'skill-bundle')).sort(), ['kimi-code-monitor', 'package.json', 'src']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('update --all 更新技能后重新执行新技能脚本，再更新其余已安装组件', () => {
  const root = tempDir('kcm-skill-reexec-');
  try {
    const home = path.join(root, 'home');
    const bundle = makeSkillBundle(root, { skillVersion: LOCAL_SKILL_VERSION });
    const ctl = path.join(bundle, 'scripts', 'kcmctl.mjs');
    writeGenericAdapter(path.join(home, 'kcm', 'demo', 'adapter'), { version: '1.0.0' });
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({
      schemaVersion: 1,
      components: { skill: { version: LOCAL_SKILL_VERSION, enabled: true }, demo: { version: '1.0.0', enabled: true } },
    }));

    const nextVersion = '99.1';
    const nextStage = path.join(root, 'next-stage', 'kimi-code-monitor');
    fs.cpSync(bundle, nextStage, { recursive: true });
    fs.writeFileSync(path.join(nextStage, 'MAINTENANCE.md'), `skill-version: ${nextVersion}\n`);
    fs.writeFileSync(path.join(nextStage, 'component.json'), JSON.stringify({ ...SKILL_MANIFEST, version: nextVersion }));
    const nextCtl = path.join(nextStage, 'scripts', 'kcmctl.mjs');
    fs.writeFileSync(nextCtl, fs.readFileSync(nextCtl, 'utf8').replace(
      'console.log(JSON.stringify({ ok: true, results }, null, 2));',
      'console.log(JSON.stringify({ ok: true, engine: "updated-skill", results }, null, 2));',
    ));
    const skillZip = path.join(root, 'build', 'skill.zip');
    zipDirectory(path.join(root, 'next-stage'), skillZip);
    const demoZip = path.join(root, 'build', 'demo.zip');
    zipDirectory(writeGenericAdapter(path.join(root, 'pkg-demo', 'demo'), { version: '1.1.0' }), demoZip);
    const registry = writeRegistry(root, [
      { id: 'skill', version: nextVersion, zip: skillZip },
      { id: 'demo', version: '1.1.0', zip: demoZip },
    ]);

    const output = JSON.parse(execFileSync(process.execPath, [ctl, 'update', '--all', '--json'], {
      env: ctlEnv(home, '', registry), encoding: 'utf8',
    }));
    assert.equal(output.engine, 'updated-skill');
    assert.deepEqual(output.results, [{ id: 'demo', version: '1.1.0', enabled: true, previousVersion: '1.0.0' }]);
    assert.deepEqual(readInstalled(home).components, {
      skill: { version: nextVersion, enabled: true },
      demo: { version: '1.1.0', enabled: true },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('install --all 明确拒绝且不安装，update --all 只更新已安装组件', () => {
  const root = tempDir('kcm-batch-semantics-');
  try {
    const home = path.join(root, 'home');
    const source = path.join(root, 'components');
    writeGenericAdapter(path.join(home, 'kcm', 'alpha', 'adapter'), { id: 'alpha', version: '1.0.0' });
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: { alpha: { version: '1.0.0', enabled: true } } }));
    const alphaZip = path.join(root, 'build', 'alpha.zip');
    zipDirectory(writeGenericAdapter(path.join(source, 'alpha'), { id: 'alpha', version: '1.1.0' }), alphaZip);
    const betaZip = path.join(root, 'build', 'beta.zip');
    zipDirectory(writeGenericAdapter(path.join(source, 'beta'), { id: 'beta', version: '2.0.0' }), betaZip);
    const registry = writeRegistry(root, [
      { id: 'alpha', version: '1.1.0', zip: alphaZip },
      { id: 'beta', version: '2.0.0', zip: betaZip },
    ]);

    const installAll = runCtlResult(home, source, registry, ['install', '--all', '--json']);
    assert.notEqual(installAll.status, 0);
    assert.match(installAll.stderr, /不支持 install --all/);
    assert.deepEqual(readInstalled(home).components, { alpha: { version: '1.0.0', enabled: true } });

    const mixed = runCtlResult(home, source, registry, ['install', 'beta', '--all', '--json']);
    assert.notEqual(mixed.status, 0);
    assert.match(mixed.stderr, /不能同时指定/);

    const updateMissing = runCtlResult(home, source, registry, ['update', 'beta', '--json']);
    assert.notEqual(updateMissing.status, 0);
    assert.match(updateMissing.stderr, /尚未安装，请使用 install/);

    const updated = JSON.parse(runCtl(home, source, registry, ['update', '--all', '--json']));
    assert.deepEqual(updated.results, [{ id: 'alpha', version: '1.1.0', enabled: true, previousVersion: '1.0.0' }]);
    assert.deepEqual(readInstalled(home).components, { alpha: { version: '1.1.0', enabled: true } });
    assert.equal(fs.existsSync(path.join(home, 'kcm', 'beta')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('适配器执行超时通过 SIGKILL 终止挂起进程', () => {
  const root = tempDir('kcm-adapter-timeout-');
  const previousTimeout = process.env.KCM_ADAPTER_TIMEOUT_MS;
  try {
    const dir = path.join(root, 'hang');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'component.json'), JSON.stringify({ id: 'hang', version: '1.0.0', adapter: { runtime: 'node', entry: 'adapter.mjs' } }));
    fs.writeFileSync(path.join(dir, 'adapter.mjs'), 'setInterval(() => {}, 1000);\n');
    process.env.KCM_ADAPTER_TIMEOUT_MS = '150';
    let caught;
    try {
      runAdapter('hang', 'status', { dir });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, 'expected hanging adapter to time out');
    assert.equal(caught.code, 'ETIMEDOUT');
    assert.equal(caught.signal, 'SIGKILL');
  } finally {
    if (previousTimeout === undefined) delete process.env.KCM_ADAPTER_TIMEOUT_MS;
    else process.env.KCM_ADAPTER_TIMEOUT_MS = previousTimeout;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('流式下载逐块读取并在超过大小限制时立即中止连接', async () => {
  const totalChunks = 64;
  const chunkSize = 64 * 1024;
  let chunksSent = 0;
  let abortedEarly = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/declared') {
      res.writeHead(200, { 'Content-Length': String(10 * 1024 * 1024) });
      res.on('close', () => { abortedEarly = true; });
      res.write(Buffer.alloc(chunkSize));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    const chunk = Buffer.alloc(chunkSize, 7);
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer);
        if (chunksSent < totalChunks) abortedEarly = true;
        return;
      }
      chunksSent += 1;
      res.write(chunk);
      if (chunksSent >= totalChunks) res.end();
    }, 5);
    res.on('close', () => {
      clearInterval(timer);
      if (chunksSent < totalChunks) abortedEarly = true;
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(fetchBytes(`${base}/stream`, 100 * 1024), /超过大小限制/);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(abortedEarly, true);
    assert.ok(chunksSent < totalChunks, `expected early abort, sent ${chunksSent}/${totalChunks}`);

    const okServer = http.createServer((req, res) => res.end(Buffer.alloc(3 * 1024, 1)));
    await new Promise((resolve) => okServer.listen(0, '127.0.0.1', resolve));
    try {
      const bytes = await fetchBytes(`http://127.0.0.1:${okServer.address().port}/ok`, 3 * 1024);
      assert.equal(bytes.byteLength, 3 * 1024);
    } finally {
      okServer.closeAllConnections?.();
      await new Promise((resolve) => okServer.close(resolve));
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('组件包缺清单、危险路径或越界适配器入口时拒绝', async () => {
  const root = tempDir('kcm-package-guard-');
  try {
    fs.writeFileSync(path.join(root, 'README'), 'no manifest');
    const missing = path.join(root, 'missing.zip');
    zipDirectory(root, missing);
    await assert.rejects(extractPackage(fs.readFileSync(missing), path.join(root, 'out-missing')), /缺少 component.json/);

    const badEntry = path.join(root, 'bad-entry');
    fs.mkdirSync(badEntry, { recursive: true });
    fs.writeFileSync(path.join(badEntry, 'component.json'), JSON.stringify({ id: 'demo', version: '1.0.0', adapter: { runtime: 'node', entry: '../../escape.mjs' } }));
    const entryZip = path.join(root, 'entry.zip');
    zipDirectory(badEntry, entryZip);
    await assert.rejects(extractPackage(fs.readFileSync(entryZip), path.join(root, 'out-entry')), /入口路径无效/);

    const evilDir = path.join(root, 'evil');
    fs.mkdirSync(path.join(evilDir, 'xx'), { recursive: true });
    fs.writeFileSync(path.join(evilDir, 'component.json'), JSON.stringify({ id: 'demo', version: '1.0.0', adapter: { runtime: 'node', entry: 'adapter.mjs' } }));
    fs.writeFileSync(path.join(evilDir, 'adapter.mjs'), 'console.log("{}")');
    fs.writeFileSync(path.join(evilDir, 'xx', 'escape.txt'), 'escape');
    const evilZip = path.join(root, 'evil.zip');
    zipDirectory(evilDir, evilZip);
    rewriteZipEntryName(evilZip, 'xx/escape.txt', '..\\escape.txt');
    await assert.rejects(extractPackage(fs.readFileSync(evilZip), path.join(root, 'out-evil')), /不合法|不合法|路径/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('组件包保留 ZIP 可执行权限并为脚本补齐安全权限', async () => {
  const root = tempDir('kcm-package-modes-');
  try {
    const pkg = path.join(root, 'pkg');
    fs.mkdirSync(path.join(pkg, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'component.json'), JSON.stringify({ id: 'demo', version: '1.0.0', adapter: { runtime: 'node', entry: 'adapter.mjs' } }));
    fs.writeFileSync(path.join(pkg, 'adapter.mjs'), '#!/usr/bin/env node\nconsole.log("{}");\n');
    fs.chmodSync(path.join(pkg, 'adapter.mjs'), 0o755);
    fs.writeFileSync(path.join(pkg, 'scripts', 'install.sh'), '#!/bin/sh\necho ok\n');
    fs.chmodSync(path.join(pkg, 'scripts', 'install.sh'), 0o644);
    fs.writeFileSync(path.join(pkg, 'data.json'), '{}\n');
    fs.chmodSync(path.join(pkg, 'data.json'), 0o644);
    const zip = path.join(root, 'modes.zip');
    zipDirectory(pkg, zip);
    const out = path.join(root, 'out');
    await extractPackage(fs.readFileSync(zip), out);
    assert.equal(fs.statSync(path.join(out, 'adapter.mjs')).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(out, 'scripts', 'install.sh')).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(out, 'data.json')).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
