import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { distDirOf } from '../src/client-app.mjs';
import { payloadHash } from '../skill/scripts/doctor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KCMCTL = path.join(ROOT, 'skill/scripts/kcmctl.mjs');
const DOCTOR = path.join(ROOT, 'skill/scripts/doctor.mjs');
const PET_ADAPTER = path.join(ROOT, 'components/pet/adapter.mjs');

function makeWork(t, prefix = 'kcm-r4-') {
  fs.mkdirSync('/tmp', { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', prefix)));
  t.after(() => {
    try { fs.chmodSync(path.join(root, 'home', '.kimi-code', 'kcm'), 0o755); } catch { /* already writable */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function isolatedEnv(work, extra = {}) {
  const home = path.join(work, 'home');
  const tmpDir = path.join(work, 'tmp');
  const kimiHome = path.join(home, '.kimi-code');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(kimiHome, { recursive: true });
  const registryFile = path.join(work, 'registry.json');
  if (!fs.existsSync(registryFile)) {
    fs.writeFileSync(registryFile, JSON.stringify({ schemaVersion: 1, components: {} }));
  }
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    KIMI_CODE_HOME: kimiHome,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    KCM_REGISTRY_FILE: registryFile,
    KCM_NO_MIGRATE: '1',
    ...extra,
  };
  for (const key of ['KCM_COMPONENTS_SRC', 'KCM_PACKAGE_ROOT', 'KCM_SKILL_UPDATED_REEXEC']) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

function runNode(script, args, env) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function makeClient(root) {
  const app = path.join(root, 'KimiCode.app');
  const dist = distDirOf(app);
  const kcmDir = path.join(dist, 'kcm');
  fs.mkdirSync(kcmDir, { recursive: true });
  const originalHtml = '<html><head></head><body>Kimi</body></html>\n';
  fs.writeFileSync(path.join(dist, 'index.html.bak-kcm'), originalHtml);
  fs.writeFileSync(path.join(dist, 'index.html'), originalHtml.replace('</head>', '<script src="/kcm/loader.js?v=abc12345"></script></head>'));
  fs.writeFileSync(path.join(kcmDir, 'loader.js'), '// loader\n');
  fs.writeFileSync(path.join(kcmDir, 'panel-app.js'), '// panel app\n');
  fs.writeFileSync(path.join(kcmDir, 'VERSION'), '4.0.1\n');
  return { app, dist, kcmDir, indexFile: path.join(dist, 'index.html'), bakFile: path.join(dist, 'index.html.bak-kcm') };
}

function makePetFixture(work) {
  const kimiHome = path.join(work, 'home', '.kimi-code');
  const petsDir = path.join(kimiHome, 'kcm', 'pets');
  fs.mkdirSync(path.join(petsDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(petsDir, 'config.json'), `${JSON.stringify({ enabled: true, activeId: 'p1', scale: 110, revision: 7 }, null, 2)}\n`);
  fs.writeFileSync(path.join(petsDir, 'pets.json'), `${JSON.stringify([{ id: 'p1', name: 'P1', assetExt: 'webp' }], null, 2)}\n`);
  fs.writeFileSync(path.join(petsDir, 'assets', 'p1.webp'), 'pet-asset-original');
  return petsDir;
}

function makePetRuntime(kcmDir) {
  const runtimeDir = path.join(kcmDir, 'pet');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, 'active.webp'), 'runtime-active-bytes');
  fs.writeFileSync(path.join(runtimeDir, 'config.js'), 'window.__kcmPetConfig = {"enabled":true,"activeId":"p1","scale":110};\n');
  return runtimeDir;
}

function writeInstalledFile(kimiHome, components) {
  const file = path.join(kimiHome, 'kcm', 'installed.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ schemaVersion: 2, components }, null, 2)}\n`);
  return file;
}

function writeSimpleAdapter(dir, { id, version = '1.0.0', body }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'component.json'), JSON.stringify({
    id, version, adapter: { runtime: 'node', entry: 'adapter.mjs' },
  }));
  fs.writeFileSync(path.join(dir, 'adapter.mjs'), body);
  return dir;
}

function cacheAdapter(kimiHome, id, body) {
  return writeSimpleAdapter(path.join(kimiHome, 'kcm', id, 'adapter'), { id, body });
}

function listMatching(dir, prefix) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith(prefix));
}

test('P1 pet 适配器在父目录 kcm 不可写时改名失败即退出，库目录、素材与 config 原封不动', (t) => {
  const work = makeWork(t);
  const env = isolatedEnv(work);
  const { kcmDir } = makeClient(path.join(work, 'client'));
  const petsDir = makePetFixture(work);
  makePetRuntime(kcmDir);
  const parent = path.dirname(petsDir);
  const configBefore = fs.readFileSync(path.join(petsDir, 'config.json'));
  const assetBefore = fs.readFileSync(path.join(petsDir, 'assets', 'p1.webp'));

  fs.chmodSync(parent, 0o555);
  try {
    const res = runNode(PET_ADAPTER, ['uninstall', '--app', work + '/client/KimiCode.app', '--yes'], env);
    assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.match(res.stderr, /EACCES|EPERM|permission/i);
    assert.equal(fs.existsSync(petsDir), true);
    assert.deepEqual(fs.readFileSync(path.join(petsDir, 'config.json')), configBefore, '失败时 config.json 不得被改成关闭态');
    assert.deepEqual(fs.readFileSync(path.join(petsDir, 'assets', 'p1.webp')), assetBefore);
    assert.deepEqual(listMatching(parent, '.pets-removing-'), []);
  } finally {
    fs.chmodSync(parent, 0o755);
  }
});

test('P1 kcmctl 回滚兜底在父目录不可写且 pet restore 也失败时向现存 pets 目录 merge 回拷', (t) => {
  const work = makeWork(t);
  const env = isolatedEnv(work);
  const { app, kcmDir } = makeClient(path.join(work, 'client'));
  const petsDir = makePetFixture(work);
  const kimiHome = env.KIMI_CODE_HOME;
  const configBefore = fs.readFileSync(path.join(petsDir, 'config.json'));
  const assetBefore = fs.readFileSync(path.join(petsDir, 'assets', 'p1.webp'));

  cacheAdapter(kimiHome, 'pet', [
    "import fs from 'node:fs';import path from 'node:path';",
    "const action = process.argv[2];",
    "const opt = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : ''; };",
    "const snapshot = opt('--snapshot');",
    "const pets = path.join(process.env.KIMI_CODE_HOME, 'kcm', 'pets');",
    "if (action === 'snapshot') { fs.mkdirSync(snapshot, { recursive: true }); fs.cpSync(pets, path.join(snapshot, 'pets'), { recursive: true }); }",
    "else if (action === 'uninstall') { fs.rmSync(path.join(pets, 'assets'), { recursive: true, force: true }); fs.rmSync(path.join(pets, 'config.json'), { force: true }); console.error('simulated partial delete EACCES'); process.exit(1); }",
    "else if (action === 'restore') { fs.cpSync(path.join(snapshot, 'pets'), path.join(path.dirname(pets), 'pets.restore-' + process.pid), { recursive: true }); }",
    "console.log(JSON.stringify({ ok: true, installed: fs.existsSync(pets), enabled: true, status: 'enabled' }));",
  ].join('\n'));
  cacheAdapter(kimiHome, 'panel', "console.log(JSON.stringify({ ok: true, installed: true, enabled: true, status: 'enabled' }));\n");
  const ledgerFile = writeInstalledFile(kimiHome, {
    panel: { version: '1.0.0', status: 'enabled' },
    pet: { version: '1.0.0', status: 'enabled' },
  });
  const ledgerBefore = fs.readFileSync(ledgerFile);

  const parent = path.dirname(petsDir);
  fs.chmodSync(parent, 0o555);
  try {
    const res = runNode(KCMCTL, ['uninstall', 'panel', '--app', app, '--json'], env);
    assert.equal(res.status, 1);
    assert.equal(fs.existsSync(petsDir), true, 'pets 目录项仍在');
    assert.deepEqual(fs.readFileSync(path.join(petsDir, 'config.json')), configBefore, 'merge 兜底必须恢复被删的 config.json');
    assert.deepEqual(fs.readFileSync(path.join(petsDir, 'assets', 'p1.webp')), assetBefore, 'merge 兜底必须恢复被删的素材');
    assert.deepEqual(fs.readFileSync(ledgerFile), ledgerBefore);
    assert.equal(fs.existsSync(path.join(kcmDir, 'loader.js')), true);
  } finally {
    fs.chmodSync(parent, 0o755);
  }
});

test('P2-1 pet uninstall 删除库、运行目录与自身缓存后成功，panel uninstall 删载荷失败仍全量回滚', (t) => {
  const work = makeWork(t);
  const env = isolatedEnv(work);
  const { app, kcmDir } = makeClient(path.join(work, 'client'));
  const petsDir = makePetFixture(work);
  const runtimeDir = makePetRuntime(kcmDir);
  const kimiHome = env.KIMI_CODE_HOME;
  const petCacheDir = path.join(kimiHome, 'kcm', 'pet', 'adapter');

  cacheAdapter(kimiHome, 'pet', [
    "import fs from 'node:fs';import path from 'node:path';",
    "const action = process.argv[2];",
    `const pets = ${JSON.stringify(petsDir)};const runtime = ${JSON.stringify(runtimeDir)};const ownCache = ${JSON.stringify(petCacheDir)};`,
    "const opt = (n) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : ''; };",
    "if (action === 'snapshot') fs.mkdirSync(opt('--snapshot'), { recursive: true });",
    "else if (action === 'uninstall') { fs.rmSync(pets, { recursive: true, force: true }); fs.rmSync(runtime, { recursive: true, force: true }); fs.rmSync(ownCache, { recursive: true, force: true }); }",
    "else if (action === 'restore') { /* 故意空操作：验证目录级兜底 */ }",
    "console.log(JSON.stringify({ ok: true, installed: fs.existsSync(pets), enabled: false, status: 'disabled' }));",
  ].join('\n'));
  cacheAdapter(kimiHome, 'panel', [
    "import fs from 'node:fs';",
    `const kcmDir = ${JSON.stringify(kcmDir)};`,
    "if (process.argv[2] === 'uninstall') { fs.rmSync(kcmDir, { recursive: true, force: true }); console.error('panel failed after deleting kcm'); process.exit(1); }",
    "console.log(JSON.stringify({ ok: true, installed: true, enabled: true, status: 'enabled' }));",
  ].join('\n'));
  const ledgerFile = writeInstalledFile(kimiHome, {
    panel: { version: '1.0.0', status: 'enabled' },
    pet: { version: '1.0.0', status: 'enabled' },
  });
  const ledgerBefore = fs.readFileSync(ledgerFile);
  const configJsBefore = fs.readFileSync(path.join(runtimeDir, 'config.js'));

  const res = runNode(KCMCTL, ['uninstall', 'panel', '--app', app, '--json'], env);
  assert.equal(res.status, 1, `${res.stderr}\n${res.stdout}`);
  assert.equal(fs.readFileSync(path.join(petsDir, 'assets', 'p1.webp'), 'utf8'), 'pet-asset-original');
  assert.equal(JSON.parse(fs.readFileSync(path.join(petsDir, 'config.json'), 'utf8')).enabled, true);
  assert.equal(fs.existsSync(path.join(petCacheDir, 'adapter.mjs')), true, 'pet 适配器缓存已恢复');
  assert.equal(fs.readFileSync(path.join(petCacheDir, 'component.json'), 'utf8').includes('"pet"'), true);
  assert.equal(fs.readFileSync(path.join(runtimeDir, 'active.webp'), 'utf8'), 'runtime-active-bytes', '运行素材回拷恢复');
  assert.deepEqual(fs.readFileSync(path.join(runtimeDir, 'config.js')), configJsBefore, '运行 config.js 回拷恢复');
  assert.equal(fs.existsSync(path.join(kcmDir, 'loader.js')), true, 'panel 载荷由目录兜底恢复');
  assert.deepEqual(fs.readFileSync(ledgerFile), ledgerBefore);
  assert.deepEqual(listMatching(path.join(work, 'tmp'), 'kcm-uninstall-panel-'), [], '回滚临时目录已清理');
});

test('P2-2 panel uninstall 成功后写账本 EISDIR：快照与兜底恢复面板文件/标签，账本与磁盘一致', (t) => {
  const work = makeWork(t);
  const env = isolatedEnv(work);
  const { app, kcmDir, indexFile, bakFile } = makeClient(path.join(work, 'client'));
  const petsDir = makePetFixture(work);
  const kimiHome = env.KIMI_CODE_HOME;

  cacheAdapter(kimiHome, 'pet', [
    "import fs from 'node:fs';import path from 'node:path';",
    "const action = process.argv[2];const opt = (n) => process.argv[process.argv.indexOf(n) + 1] || '';",
    `const pets = ${JSON.stringify(petsDir)};const snapshot = opt('--snapshot');`,
    "if (action === 'snapshot') { fs.mkdirSync(snapshot, { recursive: true }); fs.cpSync(pets, path.join(snapshot, 'pets'), { recursive: true }); }",
    "else if (action === 'uninstall') fs.rmSync(pets, { recursive: true, force: true });",
    "else if (action === 'restore') { fs.rmSync(pets, { recursive: true, force: true }); fs.cpSync(path.join(snapshot, 'pets'), pets, { recursive: true }); }",
    "console.log(JSON.stringify({ ok: true, installed: fs.existsSync(pets), enabled: true, status: 'enabled' }));",
  ].join('\n'));
  cacheAdapter(kimiHome, 'panel', [
    "import fs from 'node:fs';import path from 'node:path';",
    "const action = process.argv[2];const opt = (n) => process.argv[process.argv.indexOf(n) + 1] || '';",
    `const kcmDir = ${JSON.stringify(kcmDir)};const indexFile = ${JSON.stringify(indexFile)};const bakFile = ${JSON.stringify(bakFile)};`,
    "if (action === 'snapshot') { const s = opt('--snapshot'); fs.mkdirSync(s, { recursive: true }); fs.cpSync(kcmDir, path.join(s, 'kcm'), { recursive: true }); fs.copyFileSync(indexFile, path.join(s, 'index.html')); fs.copyFileSync(bakFile, path.join(s, 'index.html.bak-kcm')); }",
    "else if (action === 'uninstall') { const html = fs.readFileSync(indexFile, 'utf8').replace(/<script[^>]*\\/kcm\\/loader\\.js[^>]*><\\/script>/g, ''); fs.writeFileSync(indexFile, html); fs.rmSync(kcmDir, { recursive: true, force: true }); fs.mkdirSync(path.join(process.env.KIMI_CODE_HOME, 'kcm', 'installed.json.tmp-' + process.ppid)); }",
    "else if (action === 'restore') { const s = opt('--snapshot'); fs.rmSync(kcmDir, { recursive: true, force: true }); fs.cpSync(path.join(s, 'kcm'), kcmDir, { recursive: true }); fs.copyFileSync(path.join(s, 'index.html'), indexFile); fs.copyFileSync(path.join(s, 'index.html.bak-kcm'), bakFile); }",
    "console.log(JSON.stringify({ ok: true, installed: fs.existsSync(kcmDir), enabled: true, status: 'enabled' }));",
  ].join('\n'));
  const ledgerFile = writeInstalledFile(kimiHome, {
    panel: { version: '1.0.0', status: 'enabled' },
    pet: { version: '1.0.0', status: 'enabled' },
  });
  const ledgerBefore = fs.readFileSync(ledgerFile);
  const htmlBefore = fs.readFileSync(indexFile);
  const loaderBefore = fs.readFileSync(path.join(kcmDir, 'loader.js'));

  const res = runNode(KCMCTL, ['uninstall', 'panel', '--app', app, '--json'], env);
  assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stderr, /EISDIR/);
  assert.doesNotMatch(res.stderr, /卸载回滚异常/, `所有回滚步骤应成功：${res.stderr}`);
  assert.equal(fs.existsSync(path.join(kcmDir, 'loader.js')), true);
  assert.deepEqual(fs.readFileSync(path.join(kcmDir, 'loader.js')), loaderBefore);
  assert.deepEqual(fs.readFileSync(indexFile), htmlBefore, 'index.html 与 loader 注入标签恢复');
  assert.deepEqual(fs.readFileSync(ledgerFile), ledgerBefore, '账本恢复为 panel/pet 仍安装且与磁盘一致');
  assert.equal(fs.readFileSync(path.join(petsDir, 'assets', 'p1.webp'), 'utf8'), 'pet-asset-original');
});

test('正常 uninstall panel 成功路径清理两组件、账本记录与全部临时备份目录', (t) => {
  const work = makeWork(t);
  const env = isolatedEnv(work, { KCM_COMPONENTS_SRC: path.join(ROOT, 'components') });
  const { app, kcmDir, indexFile } = makeClient(path.join(work, 'client'));
  const petsDir = makePetFixture(work);
  makePetRuntime(kcmDir);
  const kimiHome = env.KIMI_CODE_HOME;
  const panelVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'components/panel/component.json'), 'utf8')).version;
  const petVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'components/pet/component.json'), 'utf8')).version;
  writeInstalledFile(kimiHome, {
    panel: { version: panelVersion, status: 'enabled' },
    pet: { version: petVersion, status: 'enabled' },
  });

  const res = runNode(KCMCTL, ['uninstall', 'panel', '--app', app, '--json'], env);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.equal(fs.existsSync(petsDir), false);
  assert.equal(fs.existsSync(kcmDir), false);
  assert.equal(fs.readFileSync(indexFile, 'utf8').includes('/kcm/loader.js'), false);
  const ledger = JSON.parse(fs.readFileSync(path.join(kimiHome, 'kcm', 'installed.json'), 'utf8'));
  assert.equal(ledger.components.panel, undefined);
  assert.equal(ledger.components.pet, undefined);
  assert.deepEqual(listMatching(path.join(kimiHome, 'kcm'), '.pets-removing-'), []);
  assert.deepEqual(listMatching(path.join(work, 'tmp'), 'kcm-uninstall-panel-'), []);
});

function makeDoctorClient(work) {
  const { app, dist, kcmDir } = makeClient(path.join(work, 'client'));
  for (const rel of ['content.css', 'rive/rive.js', 'rive/rive.wasm']) {
    const target = path.join(kcmDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `// ${rel}\n`);
  }
  fs.writeFileSync(path.join(kcmDir, 'usage-daily.js'), 'window.__kcmUsageDaily = {};\n');
  fs.writeFileSync(path.join(dist, 'index.html'), `<html><head><script src="/kcm/loader.js?v=${payloadHash(kcmDir)}"></script></head><body>Kimi</body></html>\n`);
  return { app, dist, kcmDir };
}

test('P2-3 doctor 的 kcmctl status 超时被 SIGKILL 限制并记录诊断，后续独立检查与汇总照常完成', (t) => {
  const work = makeWork(t);
  const { app, kcmDir } = makeDoctorClient(work);
  const kimiHome = path.join(work, 'home', '.kimi-code');
  cacheAdapter(kimiHome, 'panel', "setTimeout(() => console.log(JSON.stringify({ ok: true, installed: true, enabled: true, status: 'enabled' })), 3000);\n");
  writeInstalledFile(kimiHome, { panel: { version: '1.0.0', status: 'enabled' } });
  const env = isolatedEnv(work, { KCM_DOCTOR_STATUS_TIMEOUT_MS: '400' });

  const start = Date.now();
  const doc = runNode(DOCTOR, ['--app', app], env);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 2500, `doctor 应在短超时内返回，实际 ${elapsed}ms`);
  assert.equal(doc.status, 1);
  assert.equal(fs.existsSync(path.join(kcmDir, 'loader.js')), true);
  assert.match(doc.stdout, /PASS  文件存在：loader\.js/);
  assert.match(doc.stdout, /本地服务不可达/, '第 5 节本地服务检查已执行');
  assert.match(doc.stdout, /FAIL  组件状态检查失败：/);
  assert.match(doc.stdout, /结论：PASS=\d+ FAIL=\d+ WARN=\d+/);
  assert.doesNotMatch(doc.stderr, /Error:.*ENOENT/);
});

test('P2-3 补丁目录缺失时 doctor 不提前 return 也不因残留 loader 标签崩溃，且输出组件状态错误', (t) => {
  const work = makeWork(t);
  const { app, kcmDir } = makeDoctorClient(work);
  const kimiHome = path.join(work, 'home', '.kimi-code');
  cacheAdapter(kimiHome, 'panel', "setTimeout(() => console.log(JSON.stringify({ ok: true, installed: true, enabled: true, status: 'enabled' })), 3000);\n");
  writeInstalledFile(kimiHome, { panel: { version: '1.0.0', status: 'enabled' } });
  fs.rmSync(kcmDir, { recursive: true, force: true });
  const env = isolatedEnv(work, { KCM_DOCTOR_STATUS_TIMEOUT_MS: '300' });

  const doc = runNode(DOCTOR, ['--app', app], env);
  assert.equal(doc.status, 1);
  assert.match(doc.stdout, /补丁目录不存在/);
  assert.match(doc.stdout, /本地服务不可达/, '补丁目录缺失后仍完成后续本地服务检查');
  assert.match(doc.stdout, /FAIL  组件状态检查失败：/, '补丁目录缺失不漏输出 componentStatusError');
  assert.match(doc.stdout, /结论：PASS=\d+ FAIL=\d+ WARN=\d+/);
  assert.equal(doc.stderr, '', `不应有未捕获异常堆栈：${doc.stderr}`);
});
