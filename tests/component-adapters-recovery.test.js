import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { distDirOf } from '../src/client-app.mjs';
import { zipDirectory } from '../scripts/lib/zip.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KCMCTL = path.join(ROOT, 'skill/scripts/kcmctl.mjs');
const REF = 'b'.repeat(40);
const ORIGINAL_HTML = '<!DOCTYPE html>\n<html>\n<head>\n  <title>Kimi Code</title>\n</head>\n<body>\n  <div id="app"></div>\n</body>\n</html>\n';

function makeWork(t, prefix = 'kcm-adapter-recovery-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeClient(root, html = ORIGINAL_HTML) {
  const dist = distDirOf(root);
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), html);
  return { app: root, dist, index: path.join(dist, 'index.html') };
}

function makePetLibrary(kimiHome, { enabled = true, scale = 100 } = {}) {
  const home = path.join(kimiHome, 'kcm', 'pets');
  fs.mkdirSync(path.join(home, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config.json'), `${JSON.stringify({ enabled, activeId: 'pet-demo', scale, revision: 7 }, null, 2)}\n`);
  fs.writeFileSync(path.join(home, 'pets.json'), `${JSON.stringify([{ id: 'pet-demo', name: 'Demo', assetExt: 'webp' }], null, 2)}\n`);
  fs.writeFileSync(path.join(home, 'assets', 'pet-demo.webp'), 'real-pet-asset-bytes');
  return home;
}

function makePetRuntime(dist, { enabled = true } = {}) {
  const runtime = path.join(dist, 'kcm', 'pet');
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, 'active.webp'), 'real-pet-asset-bytes');
  fs.writeFileSync(path.join(runtime, 'config.js'), `window.__kcmPetConfig = ${JSON.stringify({ enabled, activeId: 'pet-demo', scale: 100, revision: 7, assetExt: 'webp' })};\n`);
  return runtime;
}

function installPanelFixture(dist, version = '3.8.0') {
  const kcm = path.join(dist, 'kcm');
  fs.mkdirSync(path.join(kcm, 'rive'), { recursive: true });
  fs.writeFileSync(path.join(kcm, 'loader.js'), '// old panel loader\n');
  fs.writeFileSync(path.join(kcm, 'VERSION'), `${version}\n`);
  fs.writeFileSync(path.join(kcm, 'rive', 'rive.js'), '// old rive\n');
  const index = path.join(dist, 'index.html');
  const html = fs.readFileSync(index, 'utf8');
  if (!fs.existsSync(`${index}.bak-kcm`)) fs.writeFileSync(`${index}.bak-kcm`, html.replace(/\s*<script\b[^>]*src=(["'])\/kcm\/loader\.js[^>]*><\/script>/g, ''));
  if (!html.includes('/kcm/loader.js')) {
    fs.writeFileSync(index, html.replace('</head>', '      <script src="/kcm/loader.js?v=old12345"></script>\n</head>'));
  }
}

function runAdapter(adapter, action, { app, snapshot, home, extra = [], env = {} } = {}) {
  const args = [adapter, action];
  if (app) args.push('--app', app);
  if (snapshot) args.push('--snapshot', snapshot);
  args.push(...extra);
  const output = execFileSync(process.execPath, args, {
    env: { ...process.env, KIMI_CODE_HOME: home, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = output.trim().split('\n').filter(Boolean);
  return JSON.parse(lines.at(-1));
}

function runAdapterFailure(adapter, action, options = {}) {
  const args = [adapter, action];
  if (options.app) args.push('--app', options.app);
  if (options.snapshot) args.push('--snapshot', options.snapshot);
  args.push(...(options.extra || []));
  assert.throws(
    () => execFileSync(process.execPath, args, {
      env: { ...process.env, KIMI_CODE_HOME: options.home, ...options.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
    (error) => {
      assert.equal(error.status, 1);
      assert.match(String(error.stderr), /FAIL\s+/);
      return true;
    },
  );
}

function makeSourceTree(root) {
  const components = path.join(root, 'components');
  for (const id of ['panel', 'preview', 'pet']) {
    const dir = path.join(components, id);
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ['adapter.mjs', 'component.json']) {
      fs.copyFileSync(path.join(ROOT, 'components', id, name), path.join(dir, name));
    }
    if (id === 'pet') {
      fs.copyFileSync(path.join(ROOT, 'components', 'pet', 'pet-manager.mjs'), path.join(dir, 'pet-manager.mjs'));
    }
  }
  fs.mkdirSync(path.join(root, 'src', 'panel-app', 'patch'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'pet'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(root, 'src/client-app.mjs'));
  fs.copyFileSync(path.join(ROOT, 'src/pet/install.js'), path.join(root, 'src/pet/install.js'));
  for (const name of ['install.mjs', 'html.js', 'payload.js', 'scan.mjs', 'fetch-wallet.mjs']) {
    fs.copyFileSync(path.join(ROOT, 'src/panel-app/patch', name), path.join(root, 'src/panel-app/patch', name));
  }
  fs.copyFileSync(path.join(ROOT, 'src/panel-app/patch/client-app.mjs'), path.join(root, 'src/panel-app/patch/client-app.mjs'));
  fs.mkdirSync(path.join(root, 'src/panel-app/patch/kcm/rive'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/panel-app/patch/kcm/loader.js'), '// source panel loader\n');
  fs.writeFileSync(path.join(root, 'src/panel-app/patch/kcm/VERSION'), '3.9.0\n');
  fs.writeFileSync(path.join(root, 'src/panel-app/patch/kcm/rive/rive.js'), '// source rive\n');

  fs.mkdirSync(path.join(components, 'preview/dist'), { recursive: true });
  fs.writeFileSync(path.join(components, 'preview/dist/kfp.js'), '// source preview bundle\n');
  fs.mkdirSync(path.join(components, 'preview/node_modules/docxodus/dist/wasm'), { recursive: true });
  fs.writeFileSync(path.join(components, 'preview/node_modules/docxodus/dist/wasm/module.wasm'), 'source-wasm');

  return components;
}

async function makePackagedDir(root, id) {
  const dir = path.join(root, 'packages', id);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['adapter.mjs', 'component.json']) {
    fs.copyFileSync(path.join(ROOT, 'components', id, name), path.join(dir, name));
  }
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(dir, 'client-app.mjs'));
  if (id === 'panel') {
    for (const name of ['install.mjs', 'html.js', 'payload.js']) {
      fs.copyFileSync(path.join(ROOT, 'src/panel-app/patch', name), path.join(dir, name));
    }
    fs.mkdirSync(path.join(dir, 'kcm'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'kcm/loader.js'), '// packaged panel loader\n');
    fs.writeFileSync(path.join(dir, 'kcm/VERSION'), '3.9.0\n');
  } else if (id === 'preview') {
    fs.writeFileSync(path.join(dir, 'kfp.js'), '// packaged preview bundle\n');
    fs.mkdirSync(path.join(dir, 'wasm'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'wasm/module.wasm'), 'packaged-wasm');
  } else if (id === 'pet') {
    await build({
      entryPoints: [path.join(ROOT, 'components/pet/pet-manager.mjs')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node18',
      logLevel: 'silent',
      outfile: path.join(dir, 'pet-manager.mjs'),
    });
  }
  return dir;
}

function writeRegistry(root, id, version, zip) {
  const registry = path.join(root, 'registry.json');
  const relative = `releases/${id}/kcm-${id}-v${version}.zip`;
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (path.resolve(zip) !== path.resolve(target)) fs.copyFileSync(zip, target);
  fs.writeFileSync(registry, JSON.stringify({
    schemaVersion: 1,
    repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
    components: {
      [id]: {
        version,
        url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/${relative}`,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'),
        changelog: `# 更新记录\n\n## v${version}（2026-12-18）\n\n- 组件更新。`,
      },
    },
  }));
  return registry;
}

function runCtl(home, source, registry, args) {
  return execFileSync(process.execPath, [KCMCTL, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      KIMI_CODE_HOME: home,
      KCM_COMPONENTS_SRC: source,
      KCM_REGISTRY_FILE: registry,
      KCM_PACKAGE_ROOT: path.dirname(registry),
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('源码布局：仓库内 panel/preview/pet 适配器可直接运行，临时源码树支持完整安装与独立开关', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist, index } = makeClient(path.join(work, 'client'));

  for (const id of ['panel', 'preview', 'pet']) {
    const adapter = path.join(ROOT, 'components', id, 'adapter.mjs');
    const status = runAdapter(adapter, 'status', { app, home });
    assert.equal(status.ok, true, `${id} 源码适配器应直接运行`);
    assert.equal(status.installed, false);
  }

  const source = makeSourceTree(path.join(work, 'repo'));
  const panel = path.join(source, 'panel', 'adapter.mjs');
  const preview = path.join(source, 'preview', 'adapter.mjs');

  const panelStatus = runAdapter(panel, 'install', { app, home });
  assert.equal(panelStatus.installed, true);
  assert.equal(panelStatus.enabled, true);
  assert.equal(panelStatus.version, '3.9.0');
  assert.equal(fs.readFileSync(path.join(dist, 'kcm', 'loader.js'), 'utf8'), '// source panel loader\n');

  const previewStatus = runAdapter(preview, 'install', { app, home });
  assert.equal(previewStatus.installed, true);
  assert.equal(previewStatus.enabled, true);
  assert.equal(fs.readFileSync(path.join(dist, 'kfp', 'wasm', 'module.wasm'), 'utf8'), 'source-wasm');

  const both = fs.readFileSync(index, 'utf8');
  assert.match(both, /\/kcm\/loader\.js\?v=[a-f0-9]{8}/);
  assert.match(both, /\/kfp\/kfp\.js\?v=[a-f0-9]{8}/);

  runAdapter(panel, 'disable', { app, home });
  const afterPanelDisable = fs.readFileSync(index, 'utf8');
  assert.ok(!afterPanelDisable.includes('/kcm/loader.js'));
  assert.ok(afterPanelDisable.includes('/kfp/kfp.js'), '关闭面板不得移除预览标签');

  runAdapter(preview, 'disable', { app, home });
  const afterPreviewDisable = fs.readFileSync(index, 'utf8');
  assert.ok(!afterPreviewDisable.includes('/kfp/kfp.js'));
  assert.equal(afterPreviewDisable, ORIGINAL_HTML);
});

test('打包布局：扁平目录中的 panel/preview/pet 适配器均可直接运行', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClient(path.join(work, 'client'));
  makePetLibrary(home);

  const panelDir = await makePackagedDir(work, 'panel');
  const previewDir = await makePackagedDir(work, 'preview');
  const petDir = await makePackagedDir(work, 'pet');

  assert.equal(runAdapter(path.join(panelDir, 'adapter.mjs'), 'install', { app, home }).enabled, true);
  assert.equal(runAdapter(path.join(previewDir, 'adapter.mjs'), 'install', { app, home }).enabled, true);

  const petAdapter = path.join(petDir, 'adapter.mjs');
  const petStatus = runAdapter(petAdapter, 'status', { app, home });
  assert.equal(petStatus.installed, true);
  assert.equal(petStatus.pets, 1);
  assert.equal(petStatus.version, JSON.parse(fs.readFileSync(path.join(petDir,'component.json'))).version);
  assert.ok(fs.existsSync(path.join(dist, 'kcm', 'pet')) === false, 'status 不应隐式发布运行副本');

  const snap = path.join(work, 'snap-pet');
  runAdapter(petAdapter, 'snapshot', { app, home, snapshot: snap });
  fs.rmSync(path.join(home, 'kcm', 'pets', 'assets', 'pet-demo.webp'));
  runAdapter(petAdapter, 'restore', { app, home, snapshot: snap });
  assert.equal(fs.readFileSync(path.join(home, 'kcm', 'pets', 'assets', 'pet-demo.webp'), 'utf8'), 'real-pet-asset-bytes');
});

test('面板快照：记录目标存在性，原本未安装时清除失败安装残留，原本已安装时完整还原', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const adapter = path.join(ROOT, 'components', 'panel', 'adapter.mjs');
  const { app, dist, index } = makeClient(path.join(work, 'client'));

  const freshSnap = path.join(work, 'snap-fresh');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: freshSnap });
  const freshMeta = JSON.parse(fs.readFileSync(path.join(freshSnap, 'snapshot.json'), 'utf8'));
  assert.deepEqual(freshMeta.targets, { kcm: false, 'index.html.bak-kcm': false, 'index.html': true });

  fs.mkdirSync(path.join(dist, 'kcm'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'kcm', 'partial.js'), 'partial');
  fs.writeFileSync(`${index}.bak-kcm`, ORIGINAL_HTML);
  fs.writeFileSync(index, ORIGINAL_HTML.replace('</head>', '<script src="/kcm/loader.js?v=partial"></script></head>'));
  runAdapter(adapter, 'restore', { app, home, snapshot: freshSnap });
  assert.ok(!fs.existsSync(path.join(dist, 'kcm')), '原本未安装面板时，回滚必须删除失败安装留下的 kcm 目录');
  assert.ok(!fs.existsSync(`${index}.bak-kcm`), '原本无备份时，回滚必须删除失败安装留下的备份');
  assert.equal(fs.readFileSync(index, 'utf8'), ORIGINAL_HTML);

  installPanelFixture(dist, '3.8.0');
  fs.writeFileSync(path.join(dist, 'kcm', 'usage-daily.js'), 'window.__kcmUsageDaily = {"keep":true};\n');
  const installedSnap = path.join(work, 'snap-installed');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: installedSnap });
  const before = new Map(['index.html', 'index.html.bak-kcm', 'kcm/loader.js', 'kcm/VERSION', 'kcm/usage-daily.js']
    .map((rel) => [rel, fs.readFileSync(path.join(dist, rel), 'utf8')]));

  fs.rmSync(path.join(dist, 'kcm'), { recursive: true, force: true });
  fs.mkdirSync(path.join(dist, 'kcm'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'kcm', 'VERSION'), 'broken\n');
  fs.writeFileSync(index, '<html><head>broken</head></html>');
  runAdapter(adapter, 'restore', { app, home, snapshot: installedSnap });
  for (const [rel, content] of before) {
    assert.equal(fs.readFileSync(path.join(dist, rel), 'utf8'), content, `回滚后 ${rel} 应与快照一致`);
  }
});

test('预览快照：记录目标存在性，原本未安装时清除失败安装残留，原本已安装时完整还原', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const adapter = path.join(ROOT, 'components', 'preview', 'adapter.mjs');
  const { app, dist, index } = makeClient(path.join(work, 'client'));

  const freshSnap = path.join(work, 'snap-fresh');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: freshSnap });
  const freshMeta = JSON.parse(fs.readFileSync(path.join(freshSnap, 'snapshot.json'), 'utf8'));
  assert.deepEqual(freshMeta.targets, { kfp: false, 'index.html.bak-kfp': false, 'index.html': true });

  fs.mkdirSync(path.join(dist, 'kfp'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'kfp', 'kfp.js'), 'partial');
  fs.writeFileSync(`${index}.bak-kfp`, ORIGINAL_HTML);
  fs.writeFileSync(index, ORIGINAL_HTML.replace('</head>', '<script src="/kfp/kfp.js?v=partial"></script></head>'));
  runAdapter(adapter, 'restore', { app, home, snapshot: freshSnap });
  assert.ok(!fs.existsSync(path.join(dist, 'kfp')));
  assert.ok(!fs.existsSync(`${index}.bak-kfp`));
  assert.equal(fs.readFileSync(index, 'utf8'), ORIGINAL_HTML);

  fs.mkdirSync(path.join(dist, 'kfp'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'kfp', 'kfp.js'), '// old preview\n');
  fs.writeFileSync(path.join(dist, 'kfp', 'VERSION'), '0.4.1\n');
  fs.writeFileSync(`${index}.bak-kfp`, ORIGINAL_HTML);
  fs.writeFileSync(index, ORIGINAL_HTML.replace('</head>', '      <script src="/kfp/kfp.js?v=oldprev1"></script></head>'));
  const installedSnap = path.join(work, 'snap-installed');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: installedSnap });
  const beforeIndex = fs.readFileSync(index, 'utf8');

  fs.rmSync(path.join(dist, 'kfp'), { recursive: true, force: true });
  fs.writeFileSync(index, '<html>broken</html>');
  fs.rmSync(`${index}.bak-kfp`);
  runAdapter(adapter, 'restore', { app, home, snapshot: installedSnap });
  assert.equal(fs.readFileSync(path.join(dist, 'kfp', 'VERSION'), 'utf8'), '0.4.1\n');
  assert.equal(fs.readFileSync(index, 'utf8'), beforeIndex);
  assert.equal(fs.readFileSync(`${index}.bak-kfp`, 'utf8'), ORIGINAL_HTML);
});

test('kcmctl 更新失败回滚：客户端升级清空载荷后，面板与预览均清除失败安装的新目标并保留新页面', async (t) => {
  for (const id of ['panel', 'preview']) {
    const work = makeWork(t, `kcm-ctl-rollback-${id}-`);
    const home = path.join(work, 'home');
    const newClientHtml = `<!DOCTYPE html>\n<html>\n<head>\n  <title>New Client ${id}</title>\n  <script src="/assets/new-client.js"></script>\n</head>\n<body></body>\n</html>\n`;
    const { app, dist, index } = makeClient(path.join(work, 'client'), newClientHtml);
    fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
    const oldVersion = id === 'panel' ? '3.8.0' : '0.4.1';
    const newVersion = id === 'panel' ? '3.9.0' : '0.4.2';
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({
      schemaVersion: 2,
      components: { [id]: { version: oldVersion, status: 'enabled' } },
    }));

    const source = makeSourceTree(path.join(work, 'repo'));
    const brokenPkg = path.join(work, `broken-${id}`);
    fs.mkdirSync(brokenPkg, { recursive: true });
    const targetDir = id === 'panel' ? 'kcm' : 'kfp';
    const backupName = id === 'panel' ? 'index.html.bak-kcm' : 'index.html.bak-kfp';
    const tag = id === 'panel' ? '/kcm/loader.js?v=broken' : '/kfp/kfp.js?v=broken';
    fs.writeFileSync(path.join(brokenPkg, 'component.json'), JSON.stringify({
      id, version: newVersion, adapter: { runtime: 'node', entry: 'adapter.mjs' },
    }));
    fs.writeFileSync(path.join(brokenPkg, 'adapter.mjs'), [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const args = process.argv.slice(2);",
      "const dist = args[args.indexOf('--app') + 1];",
      `fs.mkdirSync(path.join(dist, '${targetDir}'), { recursive: true });`,
      `fs.writeFileSync(path.join(dist, '${targetDir}', 'partial.js'), 'partial');`,
      `fs.writeFileSync(path.join(dist, '${backupName}'), ${JSON.stringify(ORIGINAL_HTML)});`,
      `fs.writeFileSync(path.join(dist, 'index.html'), ${JSON.stringify(newClientHtml)}.replace('</head>', '  <script src="${tag}"></script>\\n</head>'));`,
      "console.error('simulated install failure after writing targets');",
      'process.exit(1);',
    ].join('\n'));
    const zip = path.join(work, 'releases', id, `kcm-${id}-v${newVersion}.zip`);
    zipDirectory(brokenPkg, zip);
    const registry = writeRegistry(work, id, newVersion, zip);

    assert.throws(() => runCtl(home, source, registry, ['update', id, '--app', app, '--json']), /Command failed/);
    assert.ok(!fs.existsSync(path.join(dist, targetDir)), `${id} 原本未安装时，更新失败回滚必须删除残留目录`);
    assert.ok(!fs.existsSync(path.join(dist, backupName)), `${id} 原本无备份时，更新失败回滚必须删除残留备份`);
    assert.equal(fs.readFileSync(index, 'utf8'), newClientHtml, `${id} 回滚不得把客户端新页面覆盖成旧备份`);
    const installed = JSON.parse(fs.readFileSync(path.join(home, 'kcm', 'installed.json'), 'utf8'));
    assert.equal(installed.components[id].version, oldVersion, '失败更新不得改动 installed.json 版本');
  }
});

test('宠物快照校验：空快照、损坏快照、跨组件快照或缺失素材的快照一律拒绝且绝不删除真实素材', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const petHome = makePetLibrary(home);
  const { app, dist } = makeClient(path.join(work, 'client'));
  installPanelFixture(dist);
  const runtime = makePetRuntime(dist);
  const adapter = path.join(ROOT, 'components', 'pet', 'adapter.mjs');

  const assertAssetsIntact = () => {
    assert.equal(fs.readFileSync(path.join(petHome, 'assets', 'pet-demo.webp'), 'utf8'), 'real-pet-asset-bytes');
    assert.equal(JSON.parse(fs.readFileSync(path.join(petHome, 'config.json'), 'utf8')).scale, 100);
    assert.equal(fs.readFileSync(path.join(runtime, 'active.webp'), 'utf8'), 'real-pet-asset-bytes');
  };

  const emptyDir = path.join(work, 'empty-snap');
  fs.mkdirSync(emptyDir);
  runAdapterFailure(adapter, 'restore', { app, home, snapshot: emptyDir });
  assertAssetsIntact();

  const corruptDir = path.join(work, 'corrupt-snap');
  fs.mkdirSync(corruptDir);
  fs.writeFileSync(path.join(corruptDir, 'snapshot.json'), '{broken json');
  runAdapterFailure(adapter, 'restore', { app, home, snapshot: corruptDir });
  assertAssetsIntact();

  const panelSnap = path.join(work, 'panel-snap');
  runAdapter(path.join(ROOT, 'components', 'panel', 'adapter.mjs'), 'snapshot', { app, home, snapshot: panelSnap });
  runAdapterFailure(adapter, 'restore', { app, home, snapshot: panelSnap });
  assertAssetsIntact();

  const validSnap = path.join(work, 'valid-pet-snap');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: validSnap });

  const missingPayload = path.join(work, 'missing-payload');
  fs.cpSync(validSnap, missingPayload, { recursive: true });
  fs.rmSync(path.join(missingPayload, 'pets'), { recursive: true, force: true });
  runAdapterFailure(adapter, 'restore', { app, home, snapshot: missingPayload });
  assertAssetsIntact();

  const hollowPayload = path.join(work, 'hollow-payload');
  fs.cpSync(validSnap, hollowPayload, { recursive: true });
  fs.rmSync(path.join(hollowPayload, 'pets'), { recursive: true, force: true });
  fs.mkdirSync(path.join(hollowPayload, 'pets'));
  runAdapterFailure(adapter, 'restore', { app, home, snapshot: hollowPayload });
  assertAssetsIntact();

  const truncatedConfig = path.join(work, 'truncated-config');
  fs.cpSync(validSnap, truncatedConfig, { recursive: true });
  fs.writeFileSync(path.join(truncatedConfig, 'pets', 'config.json'), '{"enabled":');
  runAdapterFailure(adapter, 'restore', { app, home, snapshot: truncatedConfig });
  assertAssetsIntact();
});

test('宠物快照恢复：原本已安装时完整还原素材库与运行副本；原本未安装时清除失败安装残留', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClient(path.join(work, 'client'));
  installPanelFixture(dist);
  const adapter = path.join(ROOT, 'components', 'pet', 'adapter.mjs');

  const absentSnap = path.join(work, 'absent-pet');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: absentSnap });
  const absentMeta = JSON.parse(fs.readFileSync(path.join(absentSnap, 'snapshot.json'), 'utf8'));
  assert.equal(absentMeta.targets.pets, false);
  makePetLibrary(home);
  makePetRuntime(dist);
  runAdapter(adapter, 'restore', { app, home, snapshot: absentSnap });
  assert.ok(!fs.existsSync(path.join(home, 'kcm', 'pets')), '原本未安装宠物时，回滚必须删除失败安装创建的宠物库');
  assert.ok(!fs.existsSync(path.join(dist, 'kcm', 'pet')), '原本未安装宠物时，回滚必须删除运行副本');

  const petHome = makePetLibrary(home);
  const runtime = makePetRuntime(dist);
  const installedSnap = path.join(work, 'installed-pet');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: installedSnap });
  fs.rmSync(path.join(petHome, 'assets', 'pet-demo.webp'));
  fs.writeFileSync(path.join(petHome, 'config.json'), JSON.stringify({ enabled: false, activeId: '', scale: 150, revision: 99 }));
  fs.rmSync(runtime, { recursive: true, force: true });

  const restored = runAdapter(adapter, 'restore', { app, home, snapshot: installedSnap });
  assert.equal(restored.installed, true);
  assert.equal(restored.enabled, true);
  assert.equal(restored.pets, 1);
  assert.equal(fs.readFileSync(path.join(petHome, 'assets', 'pet-demo.webp'), 'utf8'), 'real-pet-asset-bytes');
  assert.equal(JSON.parse(fs.readFileSync(path.join(petHome, 'config.json'), 'utf8')).revision, 7);
  assert.equal(fs.readFileSync(path.join(runtime, 'active.webp'), 'utf8'), 'real-pet-asset-bytes');
});

test('宠物快照校验（评审 P1-1）：仅含素材的现存库面对空快照一律拒绝，适配器自产快照可补齐元数据并还原素材', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClient(path.join(work, 'client'));
  installPanelFixture(dist);
  const adapter = path.join(ROOT, 'components', 'pet', 'adapter.mjs');

  const assetOnlyHome = path.join(home, 'kcm', 'pets');
  fs.mkdirSync(path.join(assetOnlyHome, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(assetOnlyHome, 'assets', 'only-copy.webp'), 'only-copy-asset-bytes');

  const hollowSnap = path.join(work, 'hollow-asset-only-snap');
  fs.mkdirSync(path.join(hollowSnap, 'pets'), { recursive: true });
  fs.writeFileSync(path.join(hollowSnap, 'snapshot.json'), JSON.stringify({
    version: 1, component: 'pet', targets: { pets: true, runtime: false },
  }));
  runAdapterFailure(adapter, 'restore', { app, home, snapshot: hollowSnap });
  assert.equal(fs.readFileSync(path.join(assetOnlyHome, 'assets', 'only-copy.webp'), 'utf8'), 'only-copy-asset-bytes', '空快照不得删除仅存素材');

  const selfSnap = path.join(work, 'self-asset-only-snap');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: selfSnap });
  assert.equal(fs.existsSync(path.join(assetOnlyHome, 'config.json')), false, '快照不得修改现存目录，仅补齐备份副本元数据');
  fs.rmSync(path.join(assetOnlyHome, 'assets', 'only-copy.webp'));
  runAdapter(adapter, 'restore', { app, home, snapshot: selfSnap });
  assert.equal(fs.readFileSync(path.join(assetOnlyHome, 'assets', 'only-copy.webp'), 'utf8'), 'only-copy-asset-bytes', '适配器自产快照应保留并还原仅存素材');
  assert.equal(JSON.parse(fs.readFileSync(path.join(assetOnlyHome, 'config.json'), 'utf8')).enabled, false);
});

test('宠物快照恢复（评审 P1-2）：pets 与 runtime 独立按存在性恢复（false+true 与 true+false）', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClient(path.join(work, 'client'));
  installPanelFixture(dist);
  const adapter = path.join(ROOT, 'components', 'pet', 'adapter.mjs');

  const runtime = makePetRuntime(dist);
  const originalConfigJs = fs.readFileSync(path.join(runtime, 'config.js'), 'utf8');
  const orphanRuntimeSnap = path.join(work, 'snap-pets-false-runtime-true');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: orphanRuntimeSnap });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(orphanRuntimeSnap, 'snapshot.json'), 'utf8')).targets, { pets: false, runtime: true });

  const partialHome = path.join(home, 'kcm', 'pets');
  fs.mkdirSync(path.join(partialHome, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(partialHome, 'config.json'), JSON.stringify({ enabled: true, activeId: 'pet-partial', scale: 100, revision: 1 }));
  fs.writeFileSync(path.join(partialHome, 'pets.json'), '[]');
  fs.writeFileSync(path.join(partialHome, 'assets', 'partial.webp'), 'partial');
  fs.writeFileSync(path.join(runtime, 'active.webp'), 'corrupted-by-failed-install');
  fs.rmSync(path.join(runtime, 'config.js'));

  runAdapter(adapter, 'restore', { app, home, snapshot: orphanRuntimeSnap });
  assert.ok(!fs.existsSync(partialHome), 'pets:false 时回滚必须删除失败安装创建的宠物库');
  assert.equal(fs.readFileSync(path.join(runtime, 'active.webp'), 'utf8'), 'real-pet-asset-bytes', 'runtime:true 时回滚必须还原快照中的既有运行素材');
  assert.equal(fs.readFileSync(path.join(runtime, 'config.js'), 'utf8'), originalConfigJs, 'runtime:true 时回滚必须还原既有运行配置');

  const petHome = makePetLibrary(home);
  fs.rmSync(runtime, { recursive: true, force: true });
  const noRuntimeSnap = path.join(work, 'snap-pets-true-runtime-false');
  runAdapter(adapter, 'snapshot', { app, home, snapshot: noRuntimeSnap });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(noRuntimeSnap, 'snapshot.json'), 'utf8')).targets, { pets: true, runtime: false });

  fs.writeFileSync(path.join(petHome, 'config.json'), JSON.stringify({ enabled: false, activeId: '', scale: 110, revision: 42 }));
  makePetRuntime(dist, { enabled: false });
  runAdapter(adapter, 'restore', { app, home, snapshot: noRuntimeSnap });
  assert.equal(JSON.parse(fs.readFileSync(path.join(petHome, 'config.json'), 'utf8')).revision, 7);
  assert.ok(!fs.existsSync(runtime), 'runtime:false 时回滚必须删除失败安装产生的运行副本');
});

test('kcmctl 宠物更新失败回滚：面板缺失导致发布失败时，素材库与配置完整恢复且保留原版本记录', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const petHome = makePetLibrary(home, { scale: 120 });
  const { app } = makeClient(path.join(work, 'client'));
  fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
  fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({
    schemaVersion: 2,
    components: { pet: { version: '1.0.0', status: 'enabled' } },
  }));
  const source = makeSourceTree(path.join(work, 'repo'));
  const petPkg = path.join(work, 'pet-pkg');
  fs.mkdirSync(petPkg, { recursive: true });
  fs.copyFileSync(path.join(source, 'pet', 'adapter.mjs'), path.join(petPkg, 'adapter.mjs'));
  fs.copyFileSync(path.join(source, 'pet', 'component.json'), path.join(petPkg, 'component.json'));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(petPkg, 'client-app.mjs'));
  fs.copyFileSync(path.join(ROOT, 'components/pet/pet-manager.mjs'), path.join(petPkg, 'pet-manager.mjs'));
  fs.mkdirSync(path.join(petPkg, 'src'), { recursive: true });
  const zip = path.join(work, 'releases', 'pet', 'kcm-pet-v1.0.0.zip');
  zipDirectory(petPkg, zip);
  const registry = writeRegistry(work, 'pet', '1.0.0', zip);

  assert.throws(() => runCtl(home, source, registry, ['update', 'pet', '--app', app, '--json']), /Command failed/);
  assert.equal(fs.readFileSync(path.join(petHome, 'assets', 'pet-demo.webp'), 'utf8'), 'real-pet-asset-bytes');
  const config = JSON.parse(fs.readFileSync(path.join(petHome, 'config.json'), 'utf8'));
  assert.equal(config.scale, 120);
  assert.equal(config.revision, 7, '失败更新触发的 disable/repair 不得篡改快照中的配置修订号');
});

test('客户端升级后卸载不回滚旧备份：面板与预览独立剥离各自标签并清理各自备份', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const oldHtml = '<html>\n<head>\n  <title>Old Client</title>\n</head>\n<body></body>\n</html>\n';
  const { app, dist, index } = makeClient(path.join(work, 'client'));
  installPanelFixture(dist);
  const previewAdapter = path.join(ROOT, 'components', 'preview', 'adapter.mjs');
  const panelAdapter = path.join(ROOT, 'components', 'panel', 'adapter.mjs');
  const previewSource = makeSourceTree(path.join(work, 'repo'));
  runAdapter(path.join(previewSource, 'preview', 'adapter.mjs'), 'install', { app, home });

  const upgradedHtml = '<html>\n<head>\n  <title>New Client 2026</title>\n  <script src="/assets/new-app.js"></script>\n      <script src="/kcm/loader.js?v=newpanel"></script>\n      <script src="/kfp/kfp.js?v=newprev"></script>\n</head>\n<body><div id="new-root"></div></body>\n</html>\n';
  fs.writeFileSync(index, upgradedHtml);
  fs.writeFileSync(`${index}.bak-kcm`, oldHtml);
  fs.writeFileSync(`${index}.bak-kfp`, oldHtml);

  runAdapter(panelAdapter, 'uninstall', { app, home });
  const afterPanel = fs.readFileSync(index, 'utf8');
  assert.ok(afterPanel.includes('<title>New Client 2026</title>'), '面板卸载不得回滚客户端升级后的新标题');
  assert.ok(afterPanel.includes('/assets/new-app.js'));
  assert.ok(afterPanel.includes('/kfp/kfp.js?v=newprev'), '面板卸载不得移除预览标签');
  assert.ok(!afterPanel.includes('/kcm/loader.js'));
  assert.ok(!afterPanel.includes('Old Client'));
  assert.ok(!fs.existsSync(`${index}.bak-kcm`), '面板卸载必须清理 .bak-kcm');
  assert.ok(fs.existsSync(`${index}.bak-kfp`), '面板卸载不得触碰预览备份命名空间');
  assert.ok(!fs.existsSync(path.join(dist, 'kcm')));
  assert.ok(fs.existsSync(path.join(dist, 'kfp')));

  runAdapter(previewAdapter, 'uninstall', { app, home });
  const afterPreview = fs.readFileSync(index, 'utf8');
  assert.ok(afterPreview.includes('<title>New Client 2026</title>'));
  assert.ok(afterPreview.includes('/assets/new-app.js'));
  assert.ok(!afterPreview.includes('/kfp/kfp.js'));
  assert.ok(!afterPreview.includes('Old Client'));
  assert.ok(!fs.existsSync(`${index}.bak-kfp`), '预览卸载必须清理旧版遗留的 .bak-kfp');
  assert.ok(!fs.existsSync(path.join(dist, 'kfp')));

  fs.writeFileSync(`${index}.bak-kfp`, oldHtml);
  runAdapter(previewAdapter, 'uninstall', { app, home });
  assert.ok(!fs.existsSync(`${index}.bak-kfp`), '重复卸载也应清理旧版脚本残留的 .bak-kfp');
  assert.equal(fs.readFileSync(index, 'utf8'), afterPreview);
});

test('未升级的正常安装卸载：先卸预览再卸面板逐字节还原；先卸面板时预览备份不得复活旧面板标签', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const crlfHtml = '<html>\r\n<head>\r\n  <title>CRLF Client</title>\r\n</head>\r\n<body></body>\r\n</html>\r\n';
  const source = makeSourceTree(path.join(work, 'repo'));
  const previewDir = await makePackagedDir(work, 'preview');
  const panelAdapter = path.join(source, 'panel', 'adapter.mjs');
  const previewAdapter = path.join(previewDir, 'adapter.mjs');

  const first = makeClient(path.join(work, 'client-preview-first'), crlfHtml);
  if (process.platform !== 'win32') fs.chmodSync(first.index, 0o600);
  runAdapter(panelAdapter, 'install', { app: first.app, home });
  runAdapter(previewAdapter, 'install', { app: first.app, home });
  runAdapter(previewAdapter, 'uninstall', { app: first.app, home });
  assert.ok(fs.readFileSync(first.index, 'utf8').includes('/kcm/loader.js'), '先卸预览不得移除面板标签');
  runAdapter(panelAdapter, 'uninstall', { app: first.app, home });
  assert.equal(fs.readFileSync(first.index, 'utf8'), crlfHtml, '当前页面恰为备份加本组件注入时应逐字节还原原始页面');
  assert.ok(!fs.existsSync(`${first.index}.bak-kcm`));
  assert.ok(!fs.existsSync(`${first.index}.bak-kfp`));
  if (process.platform !== 'win32') assert.equal(fs.statSync(first.index).mode & 0o777, 0o600);

  const second = makeClient(path.join(work, 'client-panel-first'), crlfHtml);
  runAdapter(panelAdapter, 'install', { app: second.app, home });
  runAdapter(previewAdapter, 'install', { app: second.app, home });
  runAdapter(panelAdapter, 'uninstall', { app: second.app, home });
  const afterPanel = fs.readFileSync(second.index, 'utf8');
  assert.ok(afterPanel.startsWith('<html>\r\n<head>\r\n  <title>CRLF Client</title>'), '面板卸载应保留原始 CRLF 内容');
  assert.ok(afterPanel.includes('/kfp/kfp.js'), '面板卸载后预览标签仍在');

  runAdapter(previewAdapter, 'uninstall', { app: second.app, home });
  const finalHtml = fs.readFileSync(second.index, 'utf8');
  assert.ok(!finalHtml.includes('/kcm/loader.js'), '预览备份中记录的旧面板标签不得在面板卸载后复活');
  assert.equal(finalHtml.replace(/\r\n/g, '\n'), crlfHtml.replace(/\r\n/g, '\n'), '除注入点换行符外应完整还原原始页面');
  assert.ok(!fs.existsSync(`${second.index}.bak-kcm`));
  assert.ok(!fs.existsSync(`${second.index}.bak-kfp`));
});

test('宠物卸载删除素材库并清除运行素材写入关闭配置；客户端升级后面板缺失时卸载面板仍先完成宠物清理', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist, index } = makeClient(path.join(work, 'client'));
  installPanelFixture(dist, '3.9.0');
  makePetLibrary(home);
  makePetRuntime(dist);
  const source = makeSourceTree(path.join(work, 'repo'));
  fs.mkdirSync(path.join(home, 'kcm'), { recursive: true });
  fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({
    schemaVersion: 2,
    components: {
      panel: { version: '3.9.0', status: 'enabled' },
      pet: { version: '1.0.0', status: 'enabled' },
    },
  }));
  const registry = path.join(work, 'registry.json');
  fs.writeFileSync(registry, JSON.stringify({
    schemaVersion: 1,
    repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
    components: {
      panel: {
        version: '3.9.0',
        url: 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/panel/kcm-panel-v3.9.0.zip',
        sha256: '0'.repeat(64),
        changelog: '# 更新记录\n\n## v3.9.0（2026-12-18）\n\n- 面板更新。',
      },
      pet: {
        version: '1.0.0',
        url: 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/pet/kcm-pet-v1.0.0.zip',
        sha256: '0'.repeat(64),
        changelog: '# 更新记录\n\n## v1.0.0（2026-12-18）\n\n- 宠物更新。',
      },
    },
  }));

  runCtl(home, source, registry, ['uninstall', 'pet', '--app', app, '--json']);
  assert.ok(!fs.existsSync(path.join(home, 'kcm', 'pets')), '卸载宠物必须删除已下载素材库');
  assert.ok(!fs.existsSync(path.join(dist, 'kcm', 'pet', 'active.webp')), '卸载宠物必须删除运行素材');
  assert.match(fs.readFileSync(path.join(dist, 'kcm', 'pet', 'config.js'), 'utf8'), /"enabled":false/, '卸载宠物必须写入关闭配置让在线宠物消失');
  const afterPetUninstall = runAdapter(path.join(source, 'pet', 'adapter.mjs'), 'status', { app, home });
  assert.deepEqual(afterPetUninstall.status, 'not-installed');
  assert.equal(afterPetUninstall.enabled, false);
  assert.ok(fs.existsSync(path.join(dist, 'kcm', 'loader.js')), '单独卸载宠物保留面板代码');
  assert.ok(fs.readFileSync(index, 'utf8').includes('/kcm/loader.js'));

  makePetLibrary(home);
  fs.rmSync(path.join(dist, 'kcm'), { recursive: true, force: true });
  const upgraded = '<html><head><title>Upgraded Client Without Panel</title></head><body></body></html>\n';
  fs.writeFileSync(index, upgraded);
  runCtl(home, source, registry, ['uninstall', 'panel', '--app', app, '--json']);
  assert.ok(!fs.existsSync(path.join(home, 'kcm', 'pets')), '客户端升级后面板载荷缺失时，卸载面板仍必须删除宠物素材');
  assert.equal(fs.readFileSync(index, 'utf8'), upgraded);
  const installed = JSON.parse(fs.readFileSync(path.join(home, 'kcm', 'installed.json'), 'utf8'));
  assert.equal(installed.components.panel, undefined);
  assert.equal(installed.components.pet, undefined);
});

test('直接交互式 CLI 卸载需要显式确认：拒绝时保留素材，确认或 --yes 时删除', (t) => {
  if (process.platform === 'win32') return;
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClient(path.join(work, 'client'));
  installPanelFixture(dist);
  const petHome = makePetLibrary(home);
  makePetRuntime(dist);
  const adapter = path.join(ROOT, 'components', 'pet', 'adapter.mjs');

  const runPty = (input) => {
    const inner = `env KIMI_CODE_HOME=${JSON.stringify(home)} ${JSON.stringify(process.execPath)} ${JSON.stringify(adapter)} uninstall --app ${JSON.stringify(app)} 2>&1`;
    // macOS BSD script 语法为 script -q /dev/null <cmd>；Linux util-linux script 需用 -qec "<cmd>" /dev/null（-e 透传退出码）
    const script = process.platform === 'darwin'
      ? `( sleep 0.3; printf '${input}'; sleep 0.3 ) | script -q /dev/null ${inner}`
      : `( sleep 0.3; printf '${input}'; sleep 0.3 ) | script -qec ${JSON.stringify(inner)} /dev/null`;
    try {
      return { status: 0, output: execFileSync('/bin/bash', ['-c', script], { encoding: 'utf8' }) };
    } catch (error) {
      return { status: error.status, output: `${error.stdout || ''}${error.stderr || ''}` };
    }
  };

  const declined = runPty('n\\n');
  assert.equal(declined.status, 1);
  assert.match(declined.output, /确认卸载宠物/);
  assert.ok(fs.existsSync(path.join(petHome, 'assets', 'pet-demo.webp')), '交互确认拒绝时不得删除素材');

  const accepted = runPty('y\\n');
  assert.equal(accepted.status, 0, accepted.output);
  assert.ok(!fs.existsSync(petHome));
  assert.ok(!fs.existsSync(path.join(dist, 'kcm', 'pet', 'active.webp')));
  assert.match(fs.readFileSync(path.join(dist, 'kcm', 'pet', 'config.js'), 'utf8'), /"enabled":false/);

  makePetLibrary(home);
  const forced = runAdapter(adapter, 'uninstall', { app, home, extra: ['--yes'] });
  assert.equal(forced.ok, true);
  assert.ok(!fs.existsSync(petHome));
});

test('旧版预览独立 install.sh / uninstall.sh 已隔离禁用，不再改写客户端任何文件', (t) => {
  const work = makeWork(t);
  const { app, dist, index } = makeClient(path.join(work, 'client'));
  fs.mkdirSync(path.join(dist, 'kfp'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'kfp', 'kfp.js'), '// keep');
  fs.writeFileSync(`${index}.bak-kfp`, ORIGINAL_HTML);

  for (const name of ['install.sh', 'uninstall.sh']) {
    const script = path.join(ROOT, 'components', 'preview', 'scripts', name);
    assert.throws(
      () => execFileSync('bash', [script, '--app', app], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
      (error) => {
        assert.equal(error.status, 1);
        assert.match(String(error.stderr), /已停用/);
        assert.match(String(error.stderr), /adapter\.mjs/);
        return true;
      },
    );
  }
  assert.equal(fs.readFileSync(index, 'utf8'), ORIGINAL_HTML);
  assert.equal(fs.readFileSync(path.join(dist, 'kfp', 'kfp.js'), 'utf8'), '// keep');
  assert.equal(fs.readFileSync(`${index}.bak-kfp`, 'utf8'), ORIGINAL_HTML);
});

test('客户端更新后 wiped 判定与 repair --all：登记组件被清除时报不一致并整体恢复', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist, index } = makeClient(path.join(work, 'client'));
  const source = makeSourceTree(path.join(work, 'repo'));
  const panelVersion = JSON.parse(fs.readFileSync(path.join(source, 'panel', 'component.json'), 'utf8')).version;
  const previewVersion = JSON.parse(fs.readFileSync(path.join(source, 'preview', 'component.json'), 'utf8')).version;

  const panelDir = await makePackagedDir(work, 'panel');
  fs.writeFileSync(path.join(panelDir, 'kcm', 'VERSION'), `${panelVersion}\n`);
  const previewDir = await makePackagedDir(work, 'preview');
  const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const panelZip = path.join(work, 'releases', 'panel', `kcm-panel-v${panelVersion}.zip`);
  const previewZip = path.join(work, 'releases', 'preview', `kcm-preview-v${previewVersion}.zip`);
  zipDirectory(panelDir, panelZip);
  zipDirectory(previewDir, previewZip);
  const registry = path.join(work, 'registry.json');
  fs.writeFileSync(registry, JSON.stringify({
    schemaVersion: 1,
    repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
    components: {
      panel: {
        version: panelVersion,
        url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/panel/kcm-panel-v${panelVersion}.zip`,
        sha256: hash(panelZip),
        changelog: '# 更新记录',
      },
      preview: {
        version: previewVersion,
        url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/preview/kcm-preview-v${previewVersion}.zip`,
        sha256: hash(previewZip),
        changelog: '# 更新记录',
      },
    },
  }));

  runCtl(home, source, registry, ['install', 'panel', '--app', app, '--json']);
  runCtl(home, source, registry, ['install', 'preview', '--app', app, '--json']);

  const statusOf = () => JSON.parse(runCtl(home, source, registry, ['status', '--offline', '--app', app, '--json'])).components;
  let components = statusOf();
  assert.equal(components.panel.actual.status, 'enabled');
  assert.equal(components.preview.actual.status, 'enabled');
  assert.equal(components.panel.ok, true);

  // 模拟客户端更新：载荷清除 + 原始页面还原
  fs.rmSync(path.join(dist, 'kcm'), { recursive: true, force: true });
  fs.rmSync(path.join(dist, 'kfp'), { recursive: true, force: true });
  fs.writeFileSync(index, ORIGINAL_HTML);

  components = statusOf();
  assert.equal(components.panel.registered, true, '登记组件必须带 registered 标记');
  assert.equal(components.panel.actual.status, 'wiped', '客户端在场但程序缺失必须报 wiped');
  assert.equal(components.panel.actual.wiped, true);
  assert.equal(components.panel.ok, false);
  assert.match(components.panel.actual.error, /repair panel/);
  assert.equal(components.preview.actual.status, 'wiped');

  // 登记开启但注入缺失（载荷在场、标签被还原）也判为 wiped，而不是静默的 disabled
  fs.mkdirSync(path.join(dist, 'kfp'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'kfp', 'kfp.js'), '// orphaned payload\n');
  fs.writeFileSync(path.join(dist, 'kfp', 'VERSION'), `${previewVersion}\n`);
  components = statusOf();
  assert.equal(components.preview.actual.status, 'wiped', '注入缺失时应报 wiped 而不是 disabled');
  assert.equal(components.preview.ok, false);

  // repair --all 按登记状态整体恢复（panel 优先，未登记的 pet 不参与）
  const repaired = JSON.parse(runCtl(home, source, registry, ['repair', '--all', '--app', app, '--json']));
  assert.deepEqual(repaired.results.map((r) => r.id), ['panel', 'preview']);
  assert.ok(repaired.results.every((r) => r.enabled === true));

  components = statusOf();
  assert.equal(components.panel.actual.status, 'enabled');
  assert.equal(components.panel.ok, true);
  assert.equal(components.preview.actual.status, 'enabled');
  assert.match(fs.readFileSync(index, 'utf8'), /\/kcm\/loader\.js\?v=[a-f0-9]{8}/);
  assert.match(fs.readFileSync(index, 'utf8'), /\/kfp\/kfp\.js\?v=[a-f0-9]{8}/);

  runCtl(home, source, registry, ['disable', 'preview', '--app', app, '--json']);
  fs.rmSync(path.join(dist, 'kcm'), { recursive: true, force: true });
  fs.rmSync(path.join(dist, 'kfp'), { recursive: true, force: true });
  fs.writeFileSync(index, ORIGINAL_HTML);
  const repairedDisabled = JSON.parse(runCtl(home, source, registry, ['repair', '--all', '--app', app, '--json']));
  assert.equal(repairedDisabled.results.find((r) => r.id === 'panel').enabled, true);
  assert.equal(repairedDisabled.results.find((r) => r.id === 'preview').enabled, false);
  components = statusOf();
  assert.equal(components.panel.actual.status, 'enabled');
  assert.equal(components.preview.actual.status, 'disabled');
  assert.equal(components.preview.ok, true);
});
