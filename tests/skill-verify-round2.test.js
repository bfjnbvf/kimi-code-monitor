import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zipDirectory } from '../scripts/lib/zip.mjs';
import { distDirOf } from '../src/client-app.mjs';
import { payloadHash } from '../skill/scripts/doctor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KCMCTL = path.join(ROOT, 'skill/scripts/kcmctl.mjs');
const DOCTOR = path.join(ROOT, 'skill/scripts/doctor.mjs');
const REFRESH_STATS = path.join(ROOT, 'skill/scripts/refresh-stats.mjs');

function makeWork(t, prefix = 'kcm-verify-round2-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function isolatedEnv(home, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    KIMI_CODE_HOME: path.join(home, '.kimi-code'),
    ...extra,
  };
  for (const key of ['KCM_COMPONENTS_SRC', 'KCM_REGISTRY_FILE', 'KCM_PACKAGE_ROOT', 'KCM_SKILL_UPDATED_REEXEC', 'KCM_NO_MIGRATE']) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

function runNode(script, args, env) {
  return spawnSync(process.execPath, [script, ...args], { cwd: ROOT, env, encoding: 'utf8' });
}

function writeInstalledFile(home, components) {
  const file = path.join(home, 'kcm', 'installed.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, components }, null, 2));
  return file;
}

function readInstalledFile(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'kcm', 'installed.json'), 'utf8'));
}

function makeClientBundle(root, { enabled = true, version = '4.0.1' } = {}) {
  const app = path.join(root, 'KimiCode.app');
  const dist = distDirOf(app);
  const kcm = path.join(dist, 'kcm');
  fs.mkdirSync(path.join(kcm, 'rive'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html.bak-kcm'), '<html><head></head><body>Kimi</body></html>\n');
  for (const rel of ['loader.js', 'panel-app.js', 'content.css', 'rive/rive.js', 'rive/rive.wasm']) {
    fs.writeFileSync(path.join(kcm, rel), `// ${rel}\n`);
  }
  fs.writeFileSync(path.join(kcm, 'VERSION'), `${version}\n`);
  fs.writeFileSync(path.join(kcm, 'usage-daily.js'), 'window.__kcmUsageDaily = {};\n');
  const html = enabled
    ? `<html><head><script src="/kcm/loader.js?v=${payloadHash(kcm)}"></script></head><body>Kimi</body></html>\n`
    : '<html><head></head><body>Kimi</body></html>\n';
  fs.writeFileSync(path.join(dist, 'index.html'), html);
  return { app, dist, kcm };
}

async function startMockKap(t, home) {
  const serverId = 'mock-kap-server-round2';
  const dir = path.join(home, 'mock-kap');
  fs.mkdirSync(dir, { recursive: true });
  const portFile = path.join(dir, 'port.txt');
  const script = path.join(dir, 'kimi-mock-kap.mjs');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    "import http from 'node:http';",
    `const serverId = ${JSON.stringify(serverId)};`,
    "const server = http.createServer((req, res) => {",
    "  if (req.url === '/api/v1/meta') {",
    "    res.writeHead(200, { 'content-type': 'application/json' });",
    "    res.end(JSON.stringify({ data: { server_id: serverId } }));",
    '    return;',
    '  }',
    "  res.writeHead(200, { 'content-type': 'application/json' });",
    "  res.end('{}');",
    '});',
    "server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[2], String(server.address().port)));",
  ].join('\n'));
  const child = spawn(process.execPath, [script, portFile], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already exited */ } });
  let port = 0;
  for (let i = 0; i < 100; i += 1) {
    if (fs.existsSync(portFile)) { port = Number(fs.readFileSync(portFile, 'utf8')); break; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(port > 0, 'mock kap server should listen');
  const instancesDir = path.join(home, '.kimi-code', 'server', 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.writeFileSync(path.join(instancesDir, `${serverId}.json`), JSON.stringify({
    port, pid: child.pid, heartbeat_at: Date.now(), server_id: serverId,
  }));
  return { child, port };
}

function writeSimpleAdapter(dir, { id, version, body }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'component.json'), JSON.stringify({ id, version, adapter: { runtime: 'node', entry: 'adapter.mjs' } }));
  fs.writeFileSync(path.join(dir, 'adapter.mjs'), body);
  return dir;
}

function makeZipAndRegistry(work, id, version, sourceDir) {
  const rel = `releases/${id}/kcm-${id}-v${version}.zip`;
  const zipPath = path.join(work, rel);
  zipDirectory(sourceDir, zipPath);
  const registry = {
    schemaVersion: 1,
    repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
    components: {
      [id]: {
        version,
        url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/${rel}`,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex'),
        changelog: `# v${version}`,
      },
    },
  };
  const regFile = path.join(work, `registry-${id}-${version}.json`);
  fs.writeFileSync(regFile, JSON.stringify(registry, null, 2));
  return { regFile, pkgRoot: work };
}

test('P1-1 uninstall panel 失败回滚宠物库、运行副本、pet 缓存与账本；成功后才清理', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClientBundle(path.join(work, 'client'));
  const source = path.join(work, 'components');

  writeSimpleAdapter(path.join(source, 'pet'), {
    id: 'pet', version: '1.0.0',
    body: [
      "import fs from 'node:fs';import path from 'node:path';",
      "const pets = path.join(process.env.KIMI_CODE_HOME, 'kcm', 'pets');",
      "if (process.argv[2] === 'uninstall') fs.rmSync(pets, { recursive: true, force: true });",
      "console.log(JSON.stringify({ ok: true, installed: fs.existsSync(pets), enabled: false, status: fs.existsSync(pets) ? 'enabled' : 'not-installed' }));",
    ].join('\n'),
  });
  writeSimpleAdapter(path.join(source, 'panel'), {
    id: 'panel', version: '1.0.0',
    body: [
      "import fs from 'node:fs';import path from 'node:path';",
      `const kcmDir = ${JSON.stringify(path.join(dist, 'kcm'))};`,
      "const action = process.argv[2];",
      "if (action === 'uninstall') { if (process.env.PANEL_FAIL === '1') { console.error('panel boom'); process.exit(1); } fs.rmSync(kcmDir, { recursive: true, force: true }); }",
      "console.log(JSON.stringify({ ok: true, installed: fs.existsSync(kcmDir), enabled: true, status: 'enabled' }));",
    ].join('\n'),
  });
  for (const id of ['pet', 'panel']) {
    fs.cpSync(path.join(source, id), path.join(home, 'kcm', id, 'adapter'), { recursive: true });
  }
  const petsDir = path.join(home, 'kcm', 'pets');
  fs.mkdirSync(path.join(petsDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(petsDir, 'config.json'), JSON.stringify({ enabled: true, activeId: 'p1', revision: 5 }));
  fs.writeFileSync(path.join(petsDir, 'assets', 'p1.webp'), 'pet-image-bytes');
  const panelCacheMarker = path.join(home, 'kcm', 'panel', 'adapter', 'component.json');
  const installedBefore = writeInstalledFile(home, {
    panel: { version: '1.0.0', status: 'enabled' },
    pet: { version: '1.0.0', status: 'enabled' },
  });
  const ledgerBytesBefore = fs.readFileSync(installedBefore, 'utf8');

  const failed = runNode(KCMCTL, ['uninstall', 'panel', '--app', app, '--json'], isolatedEnv(home, { PANEL_FAIL: '1', KIMI_CODE_HOME: home }));
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(fs.readFileSync(path.join(petsDir, 'assets', 'p1.webp'), 'utf8'), 'pet-image-bytes');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(petsDir, 'config.json'), 'utf8')), { enabled: true, activeId: 'p1', revision: 5 });
  assert.equal(fs.readFileSync(installedBefore, 'utf8'), ledgerBytesBefore, '账本字节应原样恢复');
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'pet', 'adapter', 'adapter.mjs')), true, 'pet 适配器缓存保留');
  assert.equal(fs.existsSync(panelCacheMarker), true, 'panel 适配器缓存保留');
  assert.equal(fs.existsSync(path.join(dist, 'kcm', 'loader.js')), true);

  const okRun = runNode(KCMCTL, ['uninstall', 'panel', '--app', app, '--json'], isolatedEnv(home, { PANEL_FAIL: '0', KIMI_CODE_HOME: home }));
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(JSON.parse(okRun.stdout).ok, true);
  assert.equal(fs.existsSync(petsDir), false);
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'pet', 'adapter')), false);
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'panel', 'adapter')), false);
  const after = readInstalledFile(home).components;
  assert.equal(after.pet, undefined);
  assert.equal(after.panel, undefined);
});

test('P1-2 migrate 后无缓存适配器健康组件 status ok:true，doctor 不报 FAIL 且退出码 0', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app } = makeClientBundle(path.join(work, 'client'), { enabled: true, version: '4.0.1' });
  const env = isolatedEnv(home);
  await startMockKap(t, home);

  const mig = runNode(KCMCTL, ['migrate', '--app', app], env);
  assert.equal(mig.status, 0, mig.stderr);
  assert.equal(fs.existsSync(path.join(home, '.kimi-code', 'kcm', 'panel', 'adapter')), false);

  const st = runNode(KCMCTL, ['status', '--offline', '--json', '--app', app], env);
  assert.equal(st.status, 0, st.stderr);
  const panel = JSON.parse(st.stdout).components.panel;
  assert.equal(panel.ok, true);
  assert.equal(panel.cacheMissing, true);
  assert.equal(panel.actual.status, 'unverified');

  const doc = runNode(DOCTOR, ['--app', app], env);
  assert.equal(doc.status, 0, `${doc.stderr}\n${doc.stdout}`);
  assert.doesNotMatch(doc.stdout, /FAIL\s+组件 panel/);
  assert.doesNotMatch(doc.stdout, /^FAIL/m);
  assert.match(doc.stdout, /INFO\s+组件 panel/);
});

test('P2-1 disable 后（以及账本缺失但实际关闭时）面板无注入标签不报 FAIL，doctor 退出码 0', async (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const { app, dist } = makeClientBundle(path.join(work, 'client'), { enabled: false, version: '4.0.1' });
  const env = isolatedEnv(home);
  await startMockKap(t, home);

  const mig = runNode(KCMCTL, ['migrate', '--app', app], env);
  assert.equal(mig.status, 0, mig.stderr);
  assert.equal(readInstalledFile(path.join(home, '.kimi-code')).components.panel.status, 'disabled');

  const docDisabled = runNode(DOCTOR, ['--app', app], env);
  assert.equal(docDisabled.status, 0, `${docDisabled.stderr}\n${docDisabled.stdout}`);
  assert.doesNotMatch(docDisabled.stdout, /无 loader 注入标签——补丁未生效/);
  assert.doesNotMatch(docDisabled.stdout, /^FAIL/m);

  // 账本删除后，使用报告 disabled 的缓存适配器回退判定关闭态
  fs.rmSync(path.join(home, '.kimi-code', 'kcm', 'installed.json'));
  const cachedPanel = path.join(home, '.kimi-code', 'kcm', 'panel', 'adapter');
  writeSimpleAdapter(cachedPanel, {
    id: 'panel', version: '4.0.1',
    body: `import fs from 'node:fs';\nconst html = fs.readFileSync(${JSON.stringify(path.join(dist, 'index.html'))}, 'utf8');\nconst enabled = html.includes('/kcm/loader.js');\nconsole.log(JSON.stringify({ ok: true, installed: true, enabled, status: enabled ? 'enabled' : 'disabled' }));\n`,
  });
  const docFallback = runNode(DOCTOR, ['--app', app], env);
  assert.equal(docFallback.status, 0, `${docFallback.stderr}\n${docFallback.stdout}`);
  assert.doesNotMatch(docFallback.stdout, /无 loader 注入标签——补丁未生效/);
  assert.doesNotMatch(docFallback.stdout, /^FAIL/m);
});

test('P2-2 skill 替换后写账本失败回滚旧目录（update 与首装 install），成功后清理备份', async (t) => {
  const work = makeWork(t);
  const bundleRoot = path.join(work, 'bundle');
  const skillDir = path.join(bundleRoot, 'kimi-code-monitor');
  fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(bundleRoot, 'src', 'pet'), { recursive: true });
  for (const rel of ['src/component-registry.mjs', 'src/client-app.mjs', 'src/pet/install.js']) {
    fs.copyFileSync(path.join(ROOT, rel), path.join(bundleRoot, rel));
  }
  fs.writeFileSync(path.join(bundleRoot, 'package.json'), '{"type":"module"}');
  fs.copyFileSync(KCMCTL, path.join(skillDir, 'scripts', 'kcmctl.mjs'));
  fs.writeFileSync(path.join(skillDir, 'MAINTENANCE.md'), 'skill-version: 1.0\n');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), 'old-skill-content');
  fs.writeFileSync(path.join(skillDir, 'component.json'), JSON.stringify({ id: 'skill', version: '1.0', adapter: { entry: 'builtin:skill' } }));

  const stage = path.join(work, 'pkg-stage', 'kimi-code-monitor');
  fs.mkdirSync(path.join(stage, 'scripts'), { recursive: true });
  fs.copyFileSync(KCMCTL, path.join(stage, 'scripts', 'kcmctl.mjs'));
  fs.writeFileSync(path.join(stage, 'MAINTENANCE.md'), 'skill-version: 2.0\n');
  fs.writeFileSync(path.join(stage, 'SKILL.md'), 'new-skill-content');
  fs.writeFileSync(path.join(stage, 'component.json'), JSON.stringify({ id: 'skill', version: '2.0', adapter: { entry: 'builtin:skill' } }));
  const { regFile, pkgRoot } = makeZipAndRegistry(path.join(work, 'pkgs'), 'skill', '2.0', path.join(work, 'pkg-stage'));

  const home = path.join(work, 'home');
  writeInstalledFile(home, { skill: { version: '1.0', status: 'enabled' } });
  const ctlModule = await import(pathToFileURL(path.join(skillDir, 'scripts', 'kcmctl.mjs')).href);
  const prevEnv = { ...process.env };
  const applyEnv = (h) => {
    process.env.KIMI_CODE_HOME = h;
    process.env.KCM_REGISTRY_FILE = regFile;
    process.env.KCM_PACKAGE_ROOT = pkgRoot;
    process.env.HOME = h;
    delete process.env.KCM_COMPONENTS_SRC;
  };
  try {
    applyEnv(home);
    // writeInstalled 临时文件路径被目录占用 → 账本写入抛 EISDIR
    const ledgerDir = path.join(home, 'kcm');
    const blockedTmp = path.join(ledgerDir, `installed.json.tmp-${process.pid}`);
    fs.mkdirSync(blockedTmp, { recursive: true });
    await assert.rejects(ctlModule.updateComponent('skill', ''), /EISDIR|directory/i);
    assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), 'old-skill-content', '账本失败应恢复旧技能目录');
    assert.equal(readInstalledFile(home).components.skill.version, '1.0');
    assert.deepEqual(fs.readdirSync(bundleRoot).sort(), ['kimi-code-monitor', 'package.json', 'src'], '不得残留 .bak 或 .kcm-skill-next 临时目录');

    fs.rmSync(blockedTmp, { recursive: true, force: true });
    const okRes = await ctlModule.updateComponent('skill', '');
    assert.equal(okRes.version, '2.0');
    assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), 'new-skill-content');
    assert.equal(readInstalledFile(home).components.skill.version, '2.0');
    assert.deepEqual(fs.readdirSync(bundleRoot).sort(), ['kimi-code-monitor', 'package.json', 'src']);

    // 首装 install（targetRoot 原本不存在）写账本失败 → 回滚为不存在
    const freshHome = path.join(work, 'fresh-home');
    writeInstalledFile(freshHome, {});
    applyEnv(freshHome);
    fs.rmSync(skillDir, { recursive: true, force: true });
    const blockedFresh = path.join(freshHome, 'kcm', `installed.json.tmp-${process.pid}`);
    fs.mkdirSync(blockedFresh, { recursive: true });
    await assert.rejects(ctlModule.installComponent('skill', ''), /EISDIR|directory/i);
    assert.equal(fs.existsSync(skillDir), false, '首装失败回滚后目标技能目录应不存在');
    assert.deepEqual(fs.readdirSync(bundleRoot).sort(), ['package.json', 'src']);
  } finally {
    for (const key of ['KIMI_CODE_HOME', 'KCM_REGISTRY_FILE', 'KCM_PACKAGE_ROOT', 'HOME']) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
  }
});

test('P2-3 单 ID update 不降级 ahead 组件，同版本 update 仍按原流程执行', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const app = path.join(work, 'app');
  const source = path.join(work, 'src-1');
  const cachedDir = path.join(home, 'kcm', 'demo', 'adapter');
  writeSimpleAdapter(source, {
    id: 'demo', version: '1.0.0',
    body: `import fs from 'node:fs';import path from 'node:path';\nconst dir = path.join(${JSON.stringify(app)}, 'state');\nfs.mkdirSync(dir, { recursive: true });\nfs.writeFileSync(path.join(dir, 'version'), '1.0.0');\nconsole.log(JSON.stringify({ ok: true, installed: true, enabled: true, status: 'enabled', version: '1.0.0' }));\n`,
  });
  writeSimpleAdapter(cachedDir, {
    id: 'demo', version: '99.0.0',
    body: `console.log(JSON.stringify({ ok: true, installed: true, enabled: true, status: 'enabled', version: '99.0.0' }));\n`,
  });
  const { regFile, pkgRoot } = makeZipAndRegistry(path.join(work, 'pkgs'), 'demo', '1.0.0', source);
  writeInstalledFile(home, { demo: { version: '99.0.0', status: 'enabled' } });
  const env = isolatedEnv(home, { KCM_REGISTRY_FILE: regFile, KCM_PACKAGE_ROOT: pkgRoot, KIMI_CODE_HOME: home });

  const run = runNode(KCMCTL, ['update', 'demo', '--app', app, '--json'], env);
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.results[0].version, '99.0.0');
  assert.equal(out.results[0].ahead, true);
  assert.equal(out.results[0].alreadyUpToDate, true);
  assert.equal(readInstalledFile(home).components.demo.version, '99.0.0');
  assert.equal(fs.existsSync(path.join(app, 'state', 'version')), false, 'ahead 降级分支不得执行远端 1.0.0 安装');

  // 同版本仍允许幂等重装
  const sameVerHome = path.join(work, 'home-same');
  writeInstalledFile(sameVerHome, { demo: { version: '1.0.0', status: 'enabled' } });
  const same = runNode(KCMCTL, ['update', 'demo', '--app', app, '--json'], isolatedEnv(sameVerHome, { KCM_REGISTRY_FILE: regFile, KCM_PACKAGE_ROOT: pkgRoot, KIMI_CODE_HOME: sameVerHome }));
  assert.equal(same.status, 0, same.stderr);
  assert.equal(JSON.parse(same.stdout).results[0].version, '1.0.0');
  assert.equal(readInstalledFile(sameVerHome).components.demo.version, '1.0.0');
});

test('P3-1 reexec 子进程输出半截 JSON 后 SIGKILL：stdout 不写脏内容，exit=1，父进程不续跑', (t) => {
  const work = makeWork(t);
  const bundleRoot = path.join(work, 'bundle');
  const skillDir = path.join(bundleRoot, 'kimi-code-monitor');
  fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(bundleRoot, 'src', 'pet'), { recursive: true });
  for (const rel of ['src/component-registry.mjs', 'src/client-app.mjs', 'src/pet/install.js']) {
    fs.copyFileSync(path.join(ROOT, rel), path.join(bundleRoot, rel));
  }
  fs.writeFileSync(path.join(bundleRoot, 'package.json'), '{"type":"module"}');
  fs.copyFileSync(KCMCTL, path.join(skillDir, 'scripts', 'kcmctl.mjs'));
  fs.writeFileSync(path.join(skillDir, 'MAINTENANCE.md'), 'skill-version: 1.0\n');
  fs.writeFileSync(path.join(skillDir, 'component.json'), JSON.stringify({ id: 'skill', version: '1.0', adapter: { entry: 'builtin:skill' } }));

  // 新技能脚本：被 reexec 调用时输出半截 JSON、写 stderr 后自杀
  const stage = path.join(work, 'stage', 'kimi-code-monitor');
  fs.mkdirSync(path.join(stage, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'MAINTENANCE.md'), 'skill-version: 2.0\n');
  fs.writeFileSync(path.join(stage, 'component.json'), JSON.stringify({ id: 'skill', version: '2.0', adapter: { entry: 'builtin:skill' } }));
  fs.writeFileSync(path.join(stage, 'scripts', 'kcmctl.mjs'), [
    "process.stdout.write('{\"ok\":');",
    "process.stderr.write('child fatal before json complete\\n');",
    "process.kill(process.pid, 'SIGKILL');",
  ].join('\n'));

  const demoAdapter = writeSimpleAdapter(path.join(work, 'demo-pkg'), {
    id: 'demo', version: '2.0.0',
    body: "console.log(JSON.stringify({ ok: true, installed: true, enabled: true, status: 'enabled' }));",
  });
  const relDemo = 'releases/demo/kcm-demo-v2.0.0.zip';
  zipDirectory(demoAdapter, path.join(work, relDemo));
  const skillZip = zipDirectory(path.join(work, 'stage'), path.join(work, 'releases', 'skill', 'kcm-skill-v2.0.zip'));
  const reg = {
    schemaVersion: 1,
    repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
    components: {
      skill: { version: '2.0', url: 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/skill/kcm-skill-v2.0.zip', sha256: crypto.createHash('sha256').update(fs.readFileSync(skillZip)).digest('hex'), changelog: '# 2.0' },
      demo: { version: '2.0.0', url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/${relDemo}`, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(work, relDemo))).digest('hex'), changelog: '# 2.0.0' },
    },
  };
  const regFile = path.join(work, 'registry.json');
  fs.writeFileSync(regFile, JSON.stringify(reg, null, 2));
  const home = path.join(work, 'home');
  writeInstalledFile(home, {
    skill: { version: '1.0', status: 'enabled' },
    demo: { version: '1.0.0', status: 'enabled' },
  });
  const run = spawnSync(process.execPath, [path.join(skillDir, 'scripts', 'kcmctl.mjs'), 'update', '--all', '--json'], {
    env: isolatedEnv(home, {
      KIMI_CODE_HOME: home,
      KCM_REGISTRY_FILE: regFile,
      KCM_PACKAGE_ROOT: work,
      KCM_ALLOW_DEV_SKILL_REPLACE: '1',
    }),
    encoding: 'utf8',
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '', `stdout 不应包含半截 JSON：${run.stdout}`);
  assert.match(run.stderr, /SIGKILL/);
  assert.match(run.stderr, /child fatal before json complete/);
  assert.equal(readInstalledFile(home).components.demo.version, '1.0.0', '父进程不得用旧脚本继续更新剩余组件');
});

test('P3-2 refresh-stats 显式 --app 缺 scan.mjs 退出码 1，装有 scan.mjs 但无会话目录退出码 2', (t) => {
  const work = makeWork(t);
  const home = path.join(work, 'home');
  const env = isolatedEnv(home);
  const appRoot = path.join(work, 'fake-client');
  const dist = distDirOf(appRoot);
  fs.mkdirSync(path.join(dist, 'kcm'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html></html>');

  const missing = runNode(REFRESH_STATS, ['--app', appRoot], env);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /未找到已装补丁/);
  assert.doesNotMatch(missing.stderr, /没有会话日志目录/);

  fs.writeFileSync(path.join(dist, 'kcm', 'scan.mjs'), "import fs from 'node:fs';\nconst i = process.argv.indexOf('--out');\nfs.writeFileSync(process.argv[i + 1], 'window.__kcmUsageDaily = {};\\n');\nconsole.log('[scan] mock');\n");
  const noSessions = runNode(REFRESH_STATS, ['--app', appRoot], env);
  assert.equal(noSessions.status, 2);
  assert.match(noSessions.stderr, /没有会话日志目录/);

  fs.mkdirSync(path.join(home, '.kimi-code', 'sessions'), { recursive: true });
  const okRun = runNode(REFRESH_STATS, ['--app', appRoot], env);
  assert.equal(okRun.status, 0, okRun.stderr);
});
