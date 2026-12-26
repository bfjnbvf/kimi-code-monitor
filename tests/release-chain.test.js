// 发行链回归测试：全部在临时目录与临时 git 仓库中执行，不依赖系统 zip/unzip，不触碰真实客户端或 ~/.kimi-code。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  zipDirectory,
  readZip,
  createZip,
} from '../scripts/lib/zip.mjs';
import {
  expectedReleaseAssets,
  parseSha256Sums,
  sha256File,
  updateSha256Sums,
  verifySha256Sums,
} from '../scripts/lib/sha256sums.mjs';
import { ensurePreviewBuilt } from '../scripts/lib/preview.mjs';
import { recentChangelog } from '../scripts/lib/changelog.mjs';
import { packWeb, isAllowedWebEntry } from '../scripts/pack-web.mjs';
import { packCliHud, CLI_EXPECTED_FILES } from '../scripts/pack-cli-hud.mjs';
import { buildComponents } from '../scripts/build-components.mjs';
import { packRelease } from '../scripts/lib/pack-release.mjs';
import { packageUrl, parseRegistry } from '../src/component-registry.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIRS = ['scripts', 'src', 'skill', 'rive', 'rules', 'icons'];
const FIXTURE_FILES = [
  'manifest.json',
  'package.json',
  'package-lock.json',
  'content.css',
  'popup.css',
  'popup.html',
  'README.md',
  'LICENSE',
  'docs/CLI-HUD.md',
  'release/bridge.json',
];
const COMPONENT_IDS = ['skill', 'panel', 'pet', 'preview', 'search'];

function sabotageSystemZip(dir) {
  const binDir = path.join(dir, '.test-bin');
  const marker = path.join(dir, '.system-zip-invoked');
  fs.mkdirSync(binDir, { recursive: true });
  const shim = `#!/bin/sh\necho called > ${JSON.stringify(marker)}\nexit 42\n`;
  fs.writeFileSync(path.join(binDir, 'zip'), shim, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'zip.cmd'), `@echo off\r\necho called> "${marker}"\r\nexit /b 42\r\n`);
  const separator = process.platform === 'win32' ? ';' : ':';
  return { env: { ...process.env, PATH: `${binDir}${separator}${process.env.PATH || ''}` }, marker };
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function linkDir(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

async function makeFixture(t, { installPreviewDeps = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-release-chain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const relative of FIXTURE_DIRS) {
    fs.cpSync(path.join(ROOT, relative), path.join(dir, relative), { recursive: true });
  }
  for (const relative of FIXTURE_FILES) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(ROOT, relative), target);
  }
  for (const id of [...COMPONENT_IDS, 'web', 'cli']) {
    fs.cpSync(path.join(ROOT, 'components', id), path.join(dir, 'components', id), {
      recursive: true,
      filter: (source) => !['node_modules', 'dist'].includes(path.basename(source)),
    });
  }
  linkDir(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const previewModules = path.join(ROOT, 'components', 'preview', 'node_modules');
  if (installPreviewDeps && fs.existsSync(previewModules)) {
    linkDir(previewModules, path.join(dir, 'components', 'preview', 'node_modules'));
  }
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.email=release@test.local', '-c', 'user.name=release-test', 'commit', '-qm', 'parent source']);
  git(dir, ['branch', '-M', 'main']);
  return dir;
}

function createLocalhostCertificate() {
  const len = (n) => {
    if (n < 128) return Buffer.from([n]);
    const bytes = [];
    let value = n;
    while (value > 0) {
      bytes.unshift(value & 255);
      value >>>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part))));
    return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
  };
  const seq = (...parts) => der(0x30, ...parts);
  const oid = (bytes) => der(0x06, Buffer.from(bytes));
  const octet = (bytes) => der(0x04, bytes);
  const bitstr = (bytes) => der(0x03, Buffer.concat([Buffer.from([0]), bytes]));
  const int = (n) => der(0x02, [n]);
  const utc = (date) => der(0x17, Buffer.from(date.toISOString().slice(2, 19).replace(/[-:T]/g, '') + 'Z'));
  const ctx = (n, ...parts) => der(0xa0 + n, ...parts);

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const alg = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), der(0x05));
  const name = seq(der(0x31, seq(oid([0x55, 0x04, 0x03]), der(0x0c, Buffer.from('localhost')))));
  const now = Date.now();
  const validity = seq(utc(new Date(now - 86_400_000)), utc(new Date(now + 86_400_000)));
  const basic = seq(oid([0x55, 0x1d, 0x13]), der(0x01, [0xff]), octet(seq(der(0x01, [0xff]))));
  const keyUsage = seq(oid([0x55, 0x1d, 0x0f]), der(0x01, [0xff]), octet(der(0x03, [0x05, 0xa0])));
  const eku = seq(oid([0x55, 0x1d, 0x25]), octet(seq(oid([0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01]))));
  const san = seq(oid([0x55, 0x1d, 0x11]), octet(seq(
    der(0x82, Buffer.from('localhost')),
    der(0x87, Buffer.from([127, 0, 0, 1])),
  )));
  const tbs = seq(ctx(0, int(2)), int(1), alg, name, validity, name, spki, ctx(3, seq(basic, keyUsage, eku, san)));
  const certDer = seq(tbs, alg, bitstr(crypto.sign('sha256', tbs, privateKey)));
  const cert = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { cert, key };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

test('注册表 changelog 只保留最新 10 个版本，完整历史仍留在组件 CHANGELOG.md', () => {
  const entries = Array.from({ length: 12 }, (_, index) => `## v${12 - index}.0（2026-12-18）\n\n- 第 ${12 - index} 版`);
  const full = `# 更新记录\n\n${entries.join('\n\n')}`;
  const trimmed = recentChangelog(full);
  assert.equal((trimmed.match(/^## v/gm) || []).length, 10);
  assert.ok(trimmed.includes('## v12.0'));
  assert.ok(trimmed.includes('## v3.0'));
  assert.ok(!trimmed.includes('## v2.0'));
  assert.ok(trimmed.startsWith('# 更新记录'));
  assert.equal(recentChangelog('# X\n\n## v1.0（2026-12-18）\n- a').trim(), '# X\n\n## v1.0（2026-12-18）\n- a');
});

test('Node ZIP：确定性构建、保留可执行权限、排除 .DS_Store，并拒绝损坏与路径穿越', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-zip-test-'));
  try {
    const source = path.join(dir, 'src');
    fs.mkdirSync(path.join(source, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(source, 'run.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.writeFileSync(path.join(source, 'run.cmd'), '@echo off\r\n');
    fs.writeFileSync(path.join(source, 'empty.txt'), '');
    fs.writeFileSync(path.join(source, 'nested', '数据.txt'), '中文内容\n'.repeat(200));
    fs.writeFileSync(path.join(source, '.DS_Store'), 'junk');

    const first = path.join(dir, 'a.zip');
    const second = path.join(dir, 'b.zip');
    zipDirectory(source, first);
    zipDirectory(source, second);
    assert.equal(sha256File(first), sha256File(second), '相同输入必须产出相同 SHA-256');

    const entries = readZip(fs.readFileSync(first));
    assert.deepEqual([...entries.keys()], ['empty.txt', 'nested/', 'nested/数据.txt', 'run.cmd', 'run.sh']);
    assert.equal(entries.get('run.sh').mode & 0o777, 0o755);
    assert.equal(entries.get('run.cmd').mode & 0o777, 0o644);
    assert.equal(entries.get('nested/数据.txt').data.toString('utf8'), '中文内容\n'.repeat(200));

    const corrupted = Buffer.from(fs.readFileSync(first));
    const scriptEntry = entries.get('run.sh');
    const eocd = corrupted.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(eocd > 0);
    const cdOffset = corrupted.readUInt32LE(eocd + 16);
    assert.ok(cdOffset > 0 && scriptEntry.crc > 0);
    corrupted[cdOffset - 1] ^= 0xff;
    assert.throws(() => readZip(corrupted));

    assert.throws(() => createZip([{ name: '../escape.txt', data: Buffer.from('x') }]), /非法 ZIP 条目路径/);
    assert.throws(() => createZip([{ name: 'a.txt', data: Buffer.from('1') }, { name: 'a.txt', data: Buffer.from('2') }]), /重复/);
    assert.throws(() => readZip(fs.readFileSync(first).subarray(0, 40)), /不是有效的 ZIP/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Node ZIP：拒绝符号链接、FIFO 等非普通文件/目录模式（createZip 与 readZip）', () => {
  assert.throws(
    () => createZip([{ name: 'link', data: Buffer.from('target'), mode: 0o120777 }]),
    /ZIP 不接受符号链接：link/,
  );
  assert.throws(
    () => createZip([{ name: 'fifo', data: Buffer.from('x'), mode: 0o010644 }]),
    /ZIP 不接受特殊文件：fifo/,
  );
  assert.throws(
    () => createZip([{ name: 'socket', data: Buffer.from('x'), mode: 0o140644 }]),
    /ZIP 不接受特殊文件：socket/,
  );
  assert.throws(
    () => createZip([{ name: 'dir/', data: Buffer.alloc(0), mode: 0o100644 }]),
    /ZIP 不接受特殊文件：dir\//,
  );
  assert.throws(
    () => createZip([{ name: 'file', data: Buffer.from('x'), mode: 0o40755 }]),
    /ZIP 不接受特殊文件：file/,
  );

  // 手工篡改 central directory 的 externalAttrs，模拟外部 ZIP 携带符号链接/特殊文件模式
  const base = createZip([{ name: 'link', data: Buffer.from('target'), mode: 0o100644 }]);
  const eocd = base.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd > 0);
  const cdOffset = base.readUInt32LE(eocd + 16);
  const forgedLink = Buffer.from(base);
  forgedLink.writeUInt32LE((0o120777 << 16) >>> 0, cdOffset + 38);
  assert.throws(() => readZip(forgedLink), /ZIP 不接受符号链接：link/);

  const forgedFifo = Buffer.from(base);
  forgedFifo.writeUInt32LE((0o010644 << 16) >>> 0, cdOffset + 38);
  assert.throws(() => readZip(forgedFifo), /ZIP 不接受特殊文件：link/);

  // 即使 versionMadeBy 标记为非 Unix，声称特殊类型的 upper mode 也拒绝
  const forgedNonUnix = Buffer.from(base);
  forgedNonUnix.writeUInt16LE(20, cdOffset + 4);
  forgedNonUnix.writeUInt32LE((0o120777 << 16) >>> 0, cdOffset + 38);
  assert.throws(() => readZip(forgedNonUnix), /ZIP 不接受符号链接：link/);
});

test('Web ZIP：显式允许清单排除 hud.cjs、quota-worker.cjs、panel-app.js 与其他非 Web 文件', async (t) => {
  const dir = await makeFixture(t);
  await packCliHud({ root: dir });
  fs.writeFileSync(path.join(dir, 'dist', 'panel-app.js'), '// desktop only');
  fs.writeFileSync(path.join(dir, 'dist', 'stray.js'), '// stray');
  fs.writeFileSync(path.join(dir, 'dist', 'content.js.map'), '{}');
  fs.writeFileSync(path.join(dir, 'hud.cjs'), '// root stray');

  const webZip = await packWeb({ root: dir });
  const entries = readZip(fs.readFileSync(webZip));
  for (const required of [
    'manifest.json',
    'content.css',
    'popup.css',
    'popup.html',
    'dist/background.js',
    'dist/content.js',
    'dist/popup.js',
    'rive/rive.js',
    'rive/rive.wasm',
    'rules/csp_relax.json',
    'icons/icon128.png',
  ]) assert.ok(entries.has(required), `缺少 ${required}`);

  for (const forbidden of ['dist/hud.cjs', 'dist/quota-worker.cjs', 'dist/panel-app.js', 'dist/stray.js', 'dist/content.js.map', 'hud.cjs']) {
    assert.ok(!entries.has(forbidden), `不应包含 ${forbidden}`);
    assert.equal(isAllowedWebEntry(forbidden), false);
  }
  for (const name of entries.keys()) assert.ok(isAllowedWebEntry(name), `越界条目 ${name}`);
});

test('CLI HUD ZIP：只包含 CLI 运行时、安装器与文档', async (t) => {
  const dir = await makeFixture(t);
  const cliZip = await packCliHud({ root: dir });
  const entries = readZip(fs.readFileSync(cliZip));
  const actual = [...entries.values()].filter((entry) => !entry.isDirectory).map((entry) => entry.name).sort();
  assert.deepEqual(actual, [...CLI_EXPECTED_FILES].sort());
  assert.ok(entries.get('dist/hud.cjs').data.length > 0);
  assert.ok(entries.get('dist/quota-worker.cjs').data.length > 0);
  assert.equal(entries.has('manifest.json'), false);
  assert.equal(entries.has('dist/content.js'), false);
});

test('panel 两用包：不调用系统 zip，install.sh 与 component.json/adapter.mjs 共存且与注册表包同字节', async (t) => {
  const dir = await makeFixture(t);
  const panelVersion = JSON.parse(fs.readFileSync(path.join(dir, 'components', 'panel', 'component.json'), 'utf8')).version;
  const { env, marker } = sabotageSystemZip(dir);

  const { stdout } = await execFileAsync('npm', ['run', 'pack:desktop'], { cwd: dir, env });
  assert.match(stdout, /已生成 kcm-panel-/);
  assert.equal(fs.existsSync(marker), false, 'panel 两用包不应调用系统 zip');

  const panelZip = path.join(dir, `kcm-panel-v${panelVersion}.zip`);
  const entries = readZip(fs.readFileSync(panelZip));
  const files = [...entries.values()].filter((entry) => !entry.isDirectory).map((entry) => entry.name).sort();
  assert.deepEqual(files, [
    'adapter.mjs',
    'client-app.mjs',
    'component.json',
    'fetch-wallet.mjs',
    'html.js',
    'install.cmd',
    'install.mjs',
    'install.sh',
    'kcm/VERSION',
    'kcm/content.css',
    'kcm/loader.js',
    'kcm/panel-app.js',
    'kcm/pet/config.js',
    'kcm/rive/kimi_avatar_default-srYjF2HV.riv',
    'kcm/rive/kimi_avatar_web-PnsTWI-X.riv',
    'kcm/rive/rive.js',
    'kcm/rive/rive.wasm',
    'payload.js',
    'scan.mjs',
  ]);
  assert.equal(entries.get('install.sh').mode & 0o777, 0o755, 'install.sh 必须保留可执行权限');
  assert.equal(entries.get('install.mjs').mode & 0o777, 0o644);
  assert.equal(entries.get('kcm/loader.js').mode & 0o777, 0o644);
  const cmdText = entries.get('install.cmd').data.toString('utf8');
  assert.ok(cmdText.includes('\r\n') && !/(?<!\r)\n/.test(cmdText), 'install.cmd 必须全为 CRLF');
  assert.equal(entries.get('kcm/VERSION').data.toString('utf8'), `${panelVersion}\n`);
  assert.equal(JSON.parse(entries.get('component.json').data.toString('utf8')).version, panelVersion);
  assert.ok(entries.get('scan.mjs').data.length > 0 && entries.get('kcm/panel-app.js').data.length > 0);

  const sums = parseSha256Sums(fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'));
  const relativePanel = `kcm-panel-v${panelVersion}.zip`;
  assert.equal(sums.get(relativePanel), sha256File(panelZip));

  // 根两用包与 releases/panel 组件包字节完全一致
  await buildComponents({ root: dir });
  const registryPanelZip = path.join(dir, 'releases', 'panel', `kcm-panel-v${panelVersion}.zip`);
  assert.equal(sha256File(panelZip), sha256File(registryPanelZip), '两用根包与注册表包应为同一字节');

  // 重复构建确定性一致
  const firstHash = sha256File(panelZip);
  await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build-patch.mjs')], { cwd: dir, env });
  assert.equal(sha256File(panelZip), firstHash);
  assert.equal(fs.existsSync(marker), false);
});

test('pack:components：无预存技能 ZIP 或 dist-patch 也可独立运行，preview 组件包独立构建 kfp.js，技能包不内嵌插件', async (t) => {
  const dir = await makeFixture(t);
  const bridge = JSON.parse(fs.readFileSync(path.join(dir, 'release', 'bridge.json'), 'utf8'));
  const skillVersion = JSON.parse(fs.readFileSync(path.join(dir, 'components', 'skill', 'component.json'), 'utf8')).version;
  const stalePath = path.join(dir, 'components', 'preview', 'dist', 'kfp.js');
  fs.mkdirSync(path.dirname(stalePath), { recursive: true });
  fs.writeFileSync(stalePath, '// stale preview bundle');

  const { stdout } = await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build-components.mjs')], { cwd: dir });
  assert.match(stdout, /已生成组件注册表/);
  assert.notEqual(fs.readFileSync(stalePath, 'utf8'), '// stale preview bundle', '必须先重新构建 preview');

  const skillMainZip = path.join(dir, bridge.skillAsset);
  const skillComponentZip = path.join(dir, 'releases', 'skill', `kcm-skill-v${skillVersion}.zip`);
  const previewZip = path.join(dir, 'releases', 'preview', `kcm-preview-v${JSON.parse(fs.readFileSync(path.join(dir, 'components/preview/component.json'), 'utf8')).version}.zip`);
  const searchZip = path.join(dir, 'releases', 'search', `kcm-search-v${JSON.parse(fs.readFileSync(path.join(dir, 'components/search/component.json'), 'utf8')).version}.zip`);
  for (const file of [skillMainZip, skillComponentZip, previewZip, searchZip]) assert.ok(fs.existsSync(file), file);

  const builtKfp = fs.readFileSync(stalePath);
  const skillEntries = readZip(fs.readFileSync(skillComponentZip));
  const previewEntries = readZip(fs.readFileSync(previewZip));
  const invalidSkillComponents = [...skillEntries.keys()].filter((name) => !name.endsWith('/')
    && name.startsWith('kimi-code-monitor/components/')
    && !/^kimi-code-monitor\/components\/[a-z][a-z0-9-]*\/reference\.md$/.test(name));
  assert.deepEqual(invalidSkillComponents, [], '技能包只允许携带插件 reference 说明文档，不得内嵌插件程序文件');
  assert.ok(skillEntries.has('kimi-code-monitor/SKILL.md'));
  assert.ok(skillEntries.has('kimi-code-monitor/components/preview/reference.md'));
  assert.ok(skillEntries.has('kimi-code-monitor/components/search/reference.md'));
  assert.ok(previewEntries.get('kfp.js').data.equals(builtKfp));
  assert.equal(sha256File(skillMainZip), sha256File(skillComponentZip));

  const registryText = fs.readFileSync(path.join(dir, 'releases', 'registry.json'), 'utf8');
  assert.ok(!registryText.includes('/releases/download/'));
  assert.ok(registryText.includes('https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/'));
  const registry = parseRegistry(registryText);
  for (const [id, component] of Object.entries(registry.components)) {
    assert.match(component.url, new RegExp(`^https://raw\\.githubusercontent\\.com/bfjnbvf/kimi-code-monitor/main/releases/${id}/kcm-${id}-v`));
    assert.equal(typeof component.changelog, 'string');
    assert.ok(component.changelog.length > 0);
    assert.equal(packageUrl(registry, id), component.url);
  }
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.component-')), []);
});

test('pack:components：preview 依赖缺失时触发 npm ci 并构建 kfp.js（本地缓存模拟，不访问外网）', async (t) => {
  const dir = await makeFixture(t, { installPreviewDeps: false });
  const cacheModules = path.join(ROOT, 'components', 'preview', 'node_modules');
  const fakeNpm = path.join(dir, 'fake-npm.mjs');
  fs.writeFileSync(fakeNpm, `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    if (args[0] !== 'ci' && args[0] !== 'install') { console.error('unexpected npm args', args); process.exit(1); }
    fs.cpSync(${JSON.stringify(cacheModules)}, path.join(process.cwd(), 'node_modules'), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (source) => !source.includes('.cache'),
    });
    console.log('fake npm restored preview deps');
  `);
  const previous = process.env.npm_execpath;
  process.env.npm_execpath = fakeNpm;
  t.after(() => {
    if (previous === undefined) delete process.env.npm_execpath;
    else process.env.npm_execpath = previous;
  });

  const artifact = await ensurePreviewBuilt({ root: dir, force: true });
  assert.ok(artifact.kfp.length > 0);
  assert.ok(fs.existsSync(path.join(dir, 'components', 'preview', 'node_modules', 'docxodus', 'dist', 'wasm')));
});

test('SHA256SUMS：完整打包生成 9 项清单，后续单项重打不覆盖其他条目且清理旧版本', async (t) => {
  const dir = await makeFixture(t);
  await packWeb({ root: dir });
  await packCliHud({ root: dir });
  const panelVersion = JSON.parse(fs.readFileSync(path.join(dir, 'components', 'panel', 'component.json'), 'utf8')).version;
  const panelZip = path.join(dir, `kcm-panel-v${panelVersion}.zip`);
  await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build-patch.mjs')], { cwd: dir });
  await buildComponents({ root: dir });
  updateSha256Sums({ root: dir, requireAll: true });

  const output = path.join(dir, 'SHA256SUMS');
  const expected = expectedReleaseAssets(dir);
  assert.equal(expected.length, 9);
  const initial = verifySha256Sums({ root: dir });
  assert.deepEqual([...initial.keys()], expected);
  for (const [file, hash] of initial) assert.equal(sha256File(path.join(dir, file)), hash);

  // 模拟后续单独重打 Web 与组件，以及 build-patch.mjs 的单文件更新调用
  await packWeb({ root: dir });
  await buildComponents({ root: dir });
  execFileSync(process.execPath, [path.join(dir, 'scripts', 'update-sha256sums.mjs'), panelZip], { cwd: dir });
  assert.deepEqual([...parseSha256Sums(fs.readFileSync(output, 'utf8')).keys()], expected);

  // 旧版本残留必须被清理，篡改与缺件必须被 --check / --all 拒绝
  fs.appendFileSync(output, `${'0'.repeat(64)}  kcm-web-v0.0.1.zip\n${'0'.repeat(64)}  releases/pet/kcm-pet-v0.0.1.zip\n`);
  updateSha256Sums({ root: dir });
  assert.deepEqual([...parseSha256Sums(fs.readFileSync(output, 'utf8')).keys()], expected);

  // 作用域局部更新：只替换指定目录的行，不碰其他行，也不重算其他文件哈希
  const beforeScope = parseSha256Sums(fs.readFileSync(output, 'utf8'));
  fs.appendFileSync(output, `${'0'.repeat(64)}  releases/pet/kcm-pet-v0.0.0.zip\n`);
  const petVersion = JSON.parse(fs.readFileSync(path.join(dir, 'components', 'pet', 'component.json'), 'utf8')).version;
  fs.appendFileSync(path.join(dir, 'releases', 'pet', `kcm-pet-v${petVersion}.zip`), 'new-bytes-for-scope-test');
  updateSha256Sums({ root: dir, scope: ['releases/pet/'] });
  const afterScope = parseSha256Sums(fs.readFileSync(output, 'utf8'));
  assert.equal(afterScope.has('releases/pet/kcm-pet-v0.0.0.zip'), false);
  for (const [file, hash] of beforeScope) {
    if (file.startsWith('releases/pet/')) continue;
    assert.equal(afterScope.get(file), hash, `作用域更新不应改动 ${file}`);
  }

  const petZip = path.join(dir, 'releases', 'pet', `kcm-pet-v${JSON.parse(fs.readFileSync(path.join(dir, 'components/pet/component.json'), 'utf8')).version}.zip`);
  const savedPet = fs.readFileSync(petZip);
  fs.appendFileSync(petZip, 'tamper');
  assert.throws(() => verifySha256Sums({ root: dir }), /SHA256 不匹配/);
  fs.writeFileSync(petZip, savedPet);
  verifySha256Sums({ root: dir });

  fs.rmSync(panelZip);
  assert.throws(() => updateSha256Sums({ root: dir, requireAll: true }), /缺少发行资产/);
});

test('完整 packRelease：产出全部 9 个本地资产并通过校验，且不改动 releases/ 入库包、registry 与 releases/SHA256SUMS', async (t) => {
  const dir = await makeFixture(t);
  fs.cpSync(path.join(ROOT, 'releases'), path.join(dir, 'releases'), { recursive: true });
  const registryBefore = sha256File(path.join(dir, 'releases', 'registry.json'));
  const sumsBefore = fs.readFileSync(path.join(dir, 'releases', 'SHA256SUMS'), 'utf8');
  const result = await packRelease({ root: dir });
  assert.equal(result.checksums.size, 9);
  assert.deepEqual([...result.checksums.keys()], expectedReleaseAssets(dir));
  assert.equal(sha256File(path.join(dir, 'releases', 'registry.json')), registryBefore, 'packRelease 不改入库 registry.json');
  assert.equal(fs.readFileSync(path.join(dir, 'releases', 'SHA256SUMS'), 'utf8'), sumsBefore, 'packRelease 不改入库 releases/SHA256SUMS');
});

test('模拟仓库 raw HTTP(S) 下载 + SHA256：注册表地址可直接下载校验，无需 GitHub Release', async (t) => {
  const dir = await makeFixture(t);
  const parentRef = git(dir, ['rev-parse', 'HEAD']);
  for (const id of COMPONENT_IDS) {
    assert.throws(() => git(dir, ['cat-file', '-e', `${parentRef}:releases/${id}/kcm-${id}-v0.0.0.zip`]));
  }

  await packWeb({ root: dir });
  await packCliHud({ root: dir });
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build-patch.mjs')], { cwd: dir });
  const { registry } = await buildComponents({ root: dir });
  updateSha256Sums({ root: dir, requireAll: true });
  const sums = verifySha256Sums({ root: dir });

  // 模拟发布：把注册表与 releases/ 下的组件 ZIP 一并提交到 main
  git(dir, ['add', 'releases']);
  git(dir, ['-c', 'user.email=release@test.local', '-c', 'user.name=release-test', 'commit', '-qm', 'release assets and registry']);
  const registryCommit = git(dir, ['rev-parse', 'HEAD']);
  assert.notEqual(registryCommit, parentRef);
  assert.equal(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');

  const requestLog = [];
  const githubHandler = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requestLog.push(url.pathname);
    const rawMatch = /^\/raw\/bfjnbvf\/kimi-code-monitor\/main\/(.+)$/.exec(url.pathname);
    if (rawMatch) {
      if (url.searchParams.get('tamper') === '1') {
        res.writeHead(200);
        res.end(Buffer.from('tampered payload'));
        return;
      }
      const filePath = rawMatch[1];
      try {
        const bytes = execFileSync('git', ['show', `main:${filePath}`], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
        res.writeHead(200);
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end('not in main');
      }
      return;
    }
    res.writeHead(404);
    res.end('not found');
  };

  const httpServer = http.createServer(githubHandler);
  const httpPort = await listen(httpServer);
  const { cert, key } = createLocalhostCertificate();
  const httpsServer = https.createServer({ cert, key }, githubHandler);
  const httpsPort = await listen(httpsServer);
  const tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-test-ca-'));
  const caFile = path.join(tlsDir, 'ca.pem');
  fs.writeFileSync(caFile, cert);
  t.after(async () => {
    await closeServer(httpServer);
    await closeServer(httpsServer);
    fs.rmSync(tlsDir, { recursive: true, force: true });
  });

  const mockFetch = async (input) => {
    const original = new URL(String(input));
    assert.equal(original.hostname, 'raw.githubusercontent.com');
    const response = await fetch(`http://127.0.0.1:${httpPort}/raw${original.pathname}${original.search}`);
    return response;
  };

  for (const [id, component] of Object.entries(registry.components)) {
    assert.ok(component.url.startsWith(`https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/${id}/`));
    assert.ok(component.url.endsWith('.zip'));
    assert.equal(packageUrl(registry, id), component.url);

    const response = await mockFetch(component.url);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(sha256(bytes), component.sha256);
    const relative = new URL(component.url).pathname.split('/main/')[1];
    assert.equal(sums.get(relative), component.sha256);

    const tampered = await mockFetch(`${component.url}?tamper=1`);
    assert.notEqual(sha256(Buffer.from(await tampered.arrayBuffer())), component.sha256);
  }

  const httpsScript = `
    const crypto = require('node:crypto');
    (async () => {
      for (const [url, expected] of JSON.parse(process.argv[1])) {
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
        const hash = crypto.createHash('sha256').update(Buffer.from(await res.arrayBuffer())).digest('hex');
        if (hash !== expected) throw new Error('SHA256 mismatch for ' + url);
      }
      console.log('https-verified');
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  const targets = Object.values(registry.components).map((component) => [
    `https://127.0.0.1:${httpsPort}/raw${new URL(component.url).pathname}`,
    component.sha256,
  ]);
  const { stdout } = await execFileAsync(process.execPath, ['-e', httpsScript, JSON.stringify(targets)], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: caFile },
  });
  assert.match(stdout, /https-verified/);
  assert.ok(requestLog.filter((pathname) => pathname.startsWith('/raw/bfjnbvf/kimi-code-monitor/main/releases/')).length >= 9);
});

test('面板构建中途失败时保留已有技能包和注册表', async (t) => {
  const dir = await makeFixture(t);
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'components/skill/component.json')));
  const folder = path.join(dir, 'releases');
  const before = [path.join(folder, 'skill', `kcm-skill-v${version}.zip`), path.join(folder, 'registry.json')];
  fs.mkdirSync(path.join(folder, 'skill'), { recursive: true });
  for (const file of before) fs.writeFileSync(file, 'original');
  fs.renameSync(path.join(dir, 'content.css'), path.join(dir, 'content.css.omitted'));
  await assert.rejects(buildComponents({ root: dir }), /content\.css/);
  for (const file of before) assert.equal(fs.readFileSync(file, 'utf8'), 'original');
});
