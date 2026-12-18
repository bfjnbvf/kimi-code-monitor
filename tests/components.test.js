import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  decideComponents,
  extractChangelog,
  extractPackage,
  packageUrl,
  parseRegistry,
  readInstalled,
} from '../src/component-registry.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REF = 'a'.repeat(40);

function registryFor(id, version, zip) {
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
      },
    },
  };
}

function zipDirectory(source, destination) {
  execFileSync('zip', ['-rq', '-X', destination, '.'], { cwd: source });
}

function makeApp(root) {
  const dist = path.join(root, 'desktop-dist');
  fs.mkdirSync(path.join(dist, 'kcm', 'pet'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html><head><script src="/kcm/loader.js?v=abc"></script></head></html>');
  fs.writeFileSync(path.join(dist, 'index.html.bak-kcm'), '<html><head></head></html>');
  fs.writeFileSync(path.join(dist, 'kcm', 'VERSION'), '3.9.0\n');
  fs.writeFileSync(path.join(dist, 'kcm', 'loader.js'), '// panel');
  fs.writeFileSync(path.join(dist, 'kcm', 'pet', 'active.webp'), 'pet');
  return dist;
}

function makePetHome(home) {
  const pets = path.join(home, 'kcm', 'pets');
  fs.mkdirSync(path.join(pets, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(pets, 'config.json'), JSON.stringify({ enabled: true, activeId: 'pet-demo', scale: 100, revision: 1 }));
  fs.writeFileSync(path.join(pets, 'pets.json'), JSON.stringify([{ id: 'pet-demo', name: 'Demo' }]));
  fs.writeFileSync(path.join(pets, 'assets', 'pet-demo.webp'), 'pet');
}

async function makeAdapters(root) {
  const source = path.join(root, 'components');
  const panel = path.join(source, 'panel');
  fs.mkdirSync(panel, { recursive: true });
  for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/panel', name), path.join(panel, name));
  for (const name of ['install.mjs', 'html.js', 'payload.js']) fs.copyFileSync(path.join(ROOT, 'src/panel-app/patch', name), path.join(panel, name));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(panel, 'client-app.mjs'));
  const pet = path.join(source, 'pet');
  fs.mkdirSync(pet, { recursive: true });
  for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/pet', name), path.join(pet, name));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(pet, 'client-app.mjs'));
  await build({
    entryPoints: [path.join(ROOT, 'skill/scripts/pet-manager.mjs')],
    bundle: true, platform: 'node', format: 'esm', target: 'node18', logLevel: 'silent',
    outfile: path.join(pet, 'pet-manager.mjs'),
  });
  return source;
}

function runCtl(home, source, registry, args) {
  return execFileSync(process.execPath, [path.join(ROOT, 'skill/scripts/kcmctl.mjs'), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      KIMI_CODE_HOME: home,
      KCM_COMPONENTS_SRC: source,
      ...(registry ? { KCM_REGISTRY_FILE: registry } : {}),
      ...(registry ? { KCM_PACKAGE_ROOT: path.dirname(registry) } : {}),
    },
    encoding: 'utf8',
  });
}

test('注册表遍历状态、包地址与版本区间更新说明', () => {
  const zip = path.join(os.tmpdir(), 'component-test.zip');
  fs.writeFileSync(zip, 'test');
  const registry = registryFor('search', '1.2.0', zip);
  fs.rmSync(zip, { force: true });
  assert.equal(parseRegistry(registry).components.search.version, '1.2.0');
  assert.equal(packageUrl(registry, 'search'), `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/${REF}/releases/search/kcm-search-v1.2.0.zip`);
  const statuses = decideComponents(registry, { components: { search: { version: '1.0.0', enabled: false } } });
  assert.equal(statuses.search.status, 'update');
  assert.equal(statuses.search.enabled, false);
  const notes = '# X\n## v1.0.0（old）\nold\n## v1.1.0（new）\nnew\n## v1.2.0（latest）\nlatest';
  assert.deepEqual(extractChangelog(notes, '1.0.0', '1.2.0'), ['## v1.1.0（new）\nnew', '## v1.2.0（latest）\nlatest']);
});

test('注册表拒绝非法 commit、路径和哈希', () => {
  const zip = path.join(os.tmpdir(), 'component-test.zip');
  fs.writeFileSync(zip, 'test');
  const valid = registryFor('search', '1.0.0', zip);
  fs.rmSync(zip, { force: true });
  assert.throws(() => parseRegistry({ ...valid, components: { search: { ...valid.components.search, ref: 'abc' } } }), /完整 commit/);
  assert.throws(() => parseRegistry({ ...valid, components: { search: { ...valid.components.search, payload: '../x.zip' } } }), /ZIP 路径/);
  assert.throws(() => parseRegistry({ ...valid, components: { search: { ...valid.components.search, sha256: 'bad' } } }), /sha256/);
});

test('通用组件更新保持关闭，卸载保留用户数据', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-generic-component-'));
  try {
    const home = path.join(root, 'home');
    const source = path.join(root, 'components');
    const cached = path.join(home, 'kcm', 'demo', 'adapter');
    fs.mkdirSync(cached, { recursive: true });
    const adapter = `import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));const runtime=path.join(here,'runtime');const data=path.join(process.env.KIMI_CODE_HOME,'kcm','demo','data');
const args=process.argv.slice(2);const action=args[0];const snapshot=args.includes('--snapshot')?args[args.indexOf('--snapshot')+1]:'';
const manifest=JSON.parse(fs.readFileSync(path.join(here,'component.json'),'utf8'));
if(action==='install'){fs.mkdirSync(runtime,{recursive:true});fs.writeFileSync(path.join(runtime,'version'),manifest.version);fs.writeFileSync(path.join(runtime,'enabled'),'true');fs.mkdirSync(data,{recursive:true});fs.writeFileSync(path.join(data,'keep'),'yes');}
else if(action==='enable'||action==='disable')fs.writeFileSync(path.join(runtime,'enabled'),String(action==='enable'));
else if(action==='uninstall')fs.rmSync(runtime,{recursive:true,force:true});
else if(action==='snapshot'){fs.mkdirSync(snapshot,{recursive:true});if(fs.existsSync(runtime))fs.cpSync(runtime,path.join(snapshot,'runtime'),{recursive:true});}
else if(action==='restore'){fs.rmSync(runtime,{recursive:true,force:true});if(fs.existsSync(path.join(snapshot,'runtime')))fs.cpSync(path.join(snapshot,'runtime'),runtime,{recursive:true});}
const installed=fs.existsSync(path.join(runtime,'version'));const enabled=installed&&fs.readFileSync(path.join(runtime,'enabled'),'utf8')==='true';
console.log(JSON.stringify({ok:true,installed,enabled,status:!installed?'not-installed':enabled?'enabled':'disabled',version:installed?fs.readFileSync(path.join(runtime,'version'),'utf8'):manifest.version}));`;
    fs.writeFileSync(path.join(cached, 'adapter.mjs'), adapter);
    fs.writeFileSync(path.join(cached, 'component.json'), JSON.stringify({ id: 'demo', version: '1.0.0', adapter: { runtime: 'node', entry: 'adapter.mjs' } }));
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: { demo: { version: '1.0.0', enabled: false } } }));
    const pkg = path.join(source, 'demo');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'adapter.mjs'), adapter);
    fs.writeFileSync(path.join(pkg, 'component.json'), JSON.stringify({ id: 'demo', version: '1.1.0', adapter: { runtime: 'node', entry: 'adapter.mjs' } }));
    const zip = path.join(root, 'releases', 'demo', 'kcm-demo-v1.1.0.zip');
    fs.mkdirSync(path.dirname(zip), { recursive: true });
    zipDirectory(pkg, zip);
    const registry = path.join(root, 'registry.json');
    fs.writeFileSync(registry, JSON.stringify(registryFor('demo', '1.1.0', zip)));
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

test('首次迁移读取真实状态，面板卸载联动清理宠物与素材', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-panel-pet-component-'));
  try {
    const home = path.join(root, 'home');
    const app = makeApp(root);
    makePetHome(home);
    const source = await makeAdapters(root);
    runCtl(home, source, '', ['migrate', '--app', app]);
    const migrated = readInstalled(home);
    assert.equal(migrated.components.panel.version, '3.9.0');
    assert.equal(migrated.components.panel.enabled, true);
    assert.equal(migrated.components.pet.enabled, true);
    assert.ok(fs.existsSync(path.join(home, 'kcm', 'pets', 'assets', 'pet-demo.webp')));
    const status = JSON.parse(runCtl(home, source, '', ['status', '--offline', '--json']));
    assert.equal(status.components.skill.ok, true);
    assert.equal(status.components.skill.actual.version, '15.0');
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

test('组件包缺清单或危险路径时拒绝', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-package-guard-'));
  try {
    fs.writeFileSync(path.join(root, 'README'), 'no manifest');
    const zip = path.join(root, 'bad.zip');
    zipDirectory(root, zip);
    await assert.rejects(extractPackage(fs.readFileSync(zip), path.join(root, 'out')), /缺少 component.json/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('预览组件独立安装、关闭、开启和卸载，保留其他组件与用户数据', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-preview-component-'));
  try {
    const home = path.join(root, 'home');
    const app = path.join(root, 'desktop-dist');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, 'index.html'), '<html><head><script src="/kcm/loader.js?v=panel"></script></head></html>');
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({ schemaVersion: 1, components: {} }));
    const source = path.join(root, 'components');
    const preview = path.join(source, 'preview');
    fs.mkdirSync(preview, { recursive: true });
    for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/preview', name), path.join(preview, name));
    fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(preview, 'client-app.mjs'));
    fs.writeFileSync(path.join(preview, 'kfp.js'), '// preview');
    fs.mkdirSync(path.join(preview, 'wasm'), { recursive: true });
    fs.writeFileSync(path.join(preview, 'wasm', 'module.wasm'), 'wasm');
    const zip = path.join(root, 'releases', 'preview', 'kcm-preview-v0.4.2.zip');
    fs.mkdirSync(path.dirname(zip), { recursive: true });
    zipDirectory(preview, zip);
    const registry = path.join(root, 'registry.json');
    fs.writeFileSync(registry, JSON.stringify(registryFor('preview', '0.4.2', zip)));

    runCtl(home, source, registry, ['install', 'preview', '--app', app, '--json']);
    assert.deepEqual(readInstalled(home).components.preview, { version: '0.4.2', enabled: true });
    assert.equal(fs.readFileSync(path.join(app, 'kfp', 'VERSION'), 'utf8').trim(), '0.4.2');
    assert.ok(fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kfp/kfp.js'));
    assert.ok(fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kcm/loader.js'));

    runCtl(home, source, registry, ['disable', 'preview', '--app', app, '--json']);
    assert.equal(readInstalled(home).components.preview.enabled, false);
    assert.ok(fs.existsSync(path.join(app, 'kfp')));
    assert.ok(!fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kfp/kfp.js'));

    runCtl(home, source, registry, ['enable', 'preview', '--app', app, '--json']);
    assert.ok(fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kfp/kfp.js'));
    fs.mkdirSync(path.join(home, 'kcm', 'preview', 'data'), { recursive: true });
    fs.writeFileSync(path.join(home, 'kcm', 'preview', 'data', 'history'), 'preserved');
    runCtl(home, source, registry, ['uninstall', 'preview', '--app', app, '--json']);
    assert.ok(!fs.existsSync(path.join(app, 'kfp')));
    assert.equal(readInstalled(home).components.preview, undefined);
    assert.ok(fs.readFileSync(path.join(app, 'index.html'), 'utf8').includes('/kcm/loader.js'));
    assert.equal(fs.readFileSync(path.join(home, 'kcm', 'preview', 'data', 'history'), 'utf8'), 'preserved');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
