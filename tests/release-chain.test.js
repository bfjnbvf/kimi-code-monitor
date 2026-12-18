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
import {
  normalizeReleaseTag,
  validateReleaseAsset,
  releaseAssetUrl,
} from '../scripts/lib/release-urls.mjs';
import { ensurePreviewBuilt } from '../scripts/lib/preview.mjs';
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
];
const COMPONENT_IDS = ['skill', 'panel', 'pet', 'preview'];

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
  for (const id of COMPONENT_IDS) {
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
  return new Promise((resolve) => server.close(() => resolve()));
}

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

test('pack:desktop：不调用系统 zip，桌面补丁包内容完整、install.sh 保留 0755 且 install.cmd 为 CRLF', async (t) => {
  const dir = await makeFixture(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const { env, marker } = sabotageSystemZip(dir);

  const { stdout } = await execFileAsync('npm', ['run', 'pack:desktop'], { cwd: dir, env });
  assert.match(stdout, /已生成 kimi-code-monitor-desktop-/);
  assert.equal(fs.existsSync(marker), false, 'pack:desktop 不应调用系统 zip');

  const desktopZip = path.join(dir, `kimi-code-monitor-desktop-v${manifest.version}.zip`);
  const entries = readZip(fs.readFileSync(desktopZip));
  const files = [...entries.values()].filter((entry) => !entry.isDirectory).map((entry) => entry.name).sort();
  assert.deepEqual(files, [
    'client-app.mjs',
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
  assert.equal(entries.get('kcm/VERSION').data.toString('utf8'), `${manifest.version}\n`);
  assert.ok(entries.get('scan.mjs').data.length > 0 && entries.get('kcm/panel-app.js').data.length > 0);

  const sums = parseSha256Sums(fs.readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'));
  const relativeDesktop = `kimi-code-monitor-desktop-v${manifest.version}.zip`;
  assert.equal(sums.get(relativeDesktop), sha256File(desktopZip));

  // 与 panel 组件包共享同一套面板载荷字节
  await buildComponents({ root: dir });
  const panelEntries = readZip(fs.readFileSync(path.join(dir, 'releases', 'panel', `kcm-panel-v${manifest.version}.zip`)));
  for (const shared of ['install.mjs', 'install.sh', 'install.cmd', 'scan.mjs', 'fetch-wallet.mjs', 'html.js', 'payload.js', 'client-app.mjs', 'kcm/loader.js', 'kcm/panel-app.js', 'kcm/VERSION']) {
    assert.ok(entries.get(shared).data.equals(panelEntries.get(shared).data), `桌面补丁与面板组件的 ${shared} 应一致`);
  }
  assert.equal(panelEntries.get('install.sh').mode & 0o777, 0o755);

  // 重复构建确定性一致
  const firstHash = sha256File(desktopZip);
  await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build-patch.mjs')], { cwd: dir, env });
  assert.equal(sha256File(desktopZip), firstHash);
  assert.equal(fs.existsSync(marker), false);
});

test('pack:components：无预存技能 ZIP 或 dist-patch 也可独立运行，preview 先构建且与技能包共用同一 kfp.js', async (t) => {
  const dir = await makeFixture(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const stalePath = path.join(dir, 'components', 'preview', 'dist', 'kfp.js');
  fs.mkdirSync(path.dirname(stalePath), { recursive: true });
  fs.writeFileSync(stalePath, '// stale preview bundle');

  const { stdout } = await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build-components.mjs')], { cwd: dir });
  assert.match(stdout, /已生成组件注册表/);
  assert.notEqual(fs.readFileSync(stalePath, 'utf8'), '// stale preview bundle', '必须先重新构建 preview');

  const skillMainZip = path.join(dir, `kimi-code-monitor-skill-v${manifest.version}.zip`);
  const skillComponentZip = path.join(dir, 'releases', 'skill', `kcm-skill-v${manifest.version}.zip`);
  const previewZip = path.join(dir, 'releases', 'preview', `kcm-preview-v${JSON.parse(fs.readFileSync(path.join(dir, 'components/preview/component.json'), 'utf8')).version}.zip`);
  for (const file of [skillMainZip, skillComponentZip, previewZip]) assert.ok(fs.existsSync(file), file);

  const builtKfp = fs.readFileSync(stalePath);
  const skillEntries = readZip(fs.readFileSync(skillComponentZip));
  const previewEntries = readZip(fs.readFileSync(previewZip));
  assert.ok(skillEntries.get('kimi-code-monitor/adapters/preview/kfp.js').data.equals(builtKfp));
  assert.ok(previewEntries.get('kfp.js').data.equals(builtKfp));
  assert.equal(sha256File(skillMainZip), sha256File(skillComponentZip));

  const registryText = fs.readFileSync(path.join(dir, 'releases', 'registry.json'), 'utf8');
  assert.ok(!registryText.includes('raw.githubusercontent.com'));
  const registry = parseRegistry(registryText);
  const head = git(dir, ['rev-parse', 'HEAD']);
  for (const component of Object.values(registry.components)) {
    assert.equal(component.ref, head);
    assert.equal(component.tag, `v${manifest.version}`);
    assert.equal(component.asset, path.basename(component.payload));
    assert.equal(
      releaseAssetUrl(registry.repo, component.tag, component.asset),
      `https://github.com/bfjnbvf/kimi-code-monitor/releases/download/v${manifest.version}/${component.asset}`,
    );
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

test('SHA256SUMS：完整打包生成 8 项清单，后续单项重打不覆盖其他条目且清理旧版本', async (t) => {
  const dir = await makeFixture(t);
  await packWeb({ root: dir });
  await packCliHud({ root: dir });
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const desktopZip = path.join(dir, `kimi-code-monitor-desktop-v${manifest.version}.zip`);
  await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build-patch.mjs')], { cwd: dir });
  await buildComponents({ root: dir });
  updateSha256Sums({ root: dir, requireAll: true });

  const output = path.join(dir, 'SHA256SUMS');
  const expected = expectedReleaseAssets(dir);
  assert.equal(expected.length, 8);
  const initial = verifySha256Sums({ root: dir });
  assert.deepEqual([...initial.keys()], expected);
  for (const [file, hash] of initial) assert.equal(sha256File(path.join(dir, file)), hash);

  // 模拟后续单独重打 Web 与组件，以及 build-patch.mjs 的单文件更新调用
  await packWeb({ root: dir });
  await buildComponents({ root: dir });
  execFileSync(process.execPath, [path.join(dir, 'scripts', 'update-sha256sums.mjs'), desktopZip], { cwd: dir });
  assert.deepEqual([...parseSha256Sums(fs.readFileSync(output, 'utf8')).keys()], expected);

  // 旧版本残留必须被清理，篡改与缺件必须被 --check / --all 拒绝
  fs.appendFileSync(output, `${'0'.repeat(64)}  kimi-code-monitor-web-v0.0.1.zip\n${'0'.repeat(64)}  releases/pet/kcm-pet-v0.0.1.zip\n`);
  updateSha256Sums({ root: dir });
  assert.deepEqual([...parseSha256Sums(fs.readFileSync(output, 'utf8')).keys()], expected);

  const petZip = path.join(dir, 'releases', 'pet', `kcm-pet-v${JSON.parse(fs.readFileSync(path.join(dir, 'components/pet/component.json'), 'utf8')).version}.zip`);
  const savedPet = fs.readFileSync(petZip);
  fs.appendFileSync(petZip, 'tamper');
  assert.throws(() => verifySha256Sums({ root: dir }), /SHA256 不匹配/);
  fs.writeFileSync(petZip, savedPet);
  verifySha256Sums({ root: dir });

  fs.rmSync(desktopZip);
  assert.throws(() => updateSha256Sums({ root: dir, requireAll: true }), /缺少发行资产/);
});

test('完整 packRelease：一次产出全部 8 个资产并通过完整 SHA256SUMS 校验', async (t) => {
  const dir = await makeFixture(t);
  const result = await packRelease({ root: dir });
  assert.equal(result.checksums.size, 8);
  assert.deepEqual([...result.checksums.keys()], expectedReleaseAssets(dir));
});

test('Release tag 与 asset 校验拒绝路径穿越、分隔符与非 ZIP 资产', () => {
  assert.equal(normalizeReleaseTag('', '3.9.0'), 'v3.9.0');
  assert.equal(normalizeReleaseTag('v3.9.0-rc.1', '3.9.0'), 'v3.9.0-rc.1');
  for (const bad of ['../v1', 'a/b', 'a\\b', '.hidden', 'v1.', 'v1..2', 'v1?x', 'v1#x', 'v1%x', '']) {
    if (bad === '') continue;
    assert.throws(() => normalizeReleaseTag(bad, '3.9.0'), /非法 Release tag/, bad);
  }
  for (const bad of ['../a.zip', 'a/b.zip', 'a.zip.exe', 'a%2fb.zip', 'a..b.zip']) {
    assert.throws(() => validateReleaseAsset(bad), /非法 Release 资产名/, bad);
  }
  assert.throws(() => releaseAssetUrl('https://example.com/bfjnbvf/kimi-code-monitor', 'v3.9.0', 'a.zip'), /GitHub/);
});

test('模拟 GitHub HTTP(S) 下载 + SHA256：Release 资产可下载校验，绝不指向不存在的父提交且无需发布', async (t) => {
  const dir = await makeFixture(t);
  const parentRef = git(dir, ['rev-parse', 'HEAD']);
  for (const id of COMPONENT_IDS) {
    assert.throws(() => git(dir, ['cat-file', '-e', `${parentRef}:releases/${id}/kcm-${id}-v0.0.0.zip`]));
  }

  // 1. 在父提交源码上构建全部资产与 registry.json（ref 记录父提交，仅作溯源）
  await packWeb({ root: dir });
  await packCliHud({ root: dir });
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  await execFileAsync(process.execPath, [path.join(dir, 'scripts', 'build-patch.mjs')], { cwd: dir });
  const { registry } = await buildComponents({ root: dir });
  updateSha256Sums({ root: dir, requireAll: true });
  const sums = verifySha256Sums({ root: dir });

  // 2. 模拟维护者发布流程：打 tag -> 上传 Release 资产（内存模拟，不访问外网）-> 提交 registry 更新
  const tag = `v${manifest.version}`;
  git(dir, ['tag', tag, parentRef]);
  const releaseAssets = new Map();
  for (const relative of sums.keys()) {
    const asset = path.basename(relative);
    assert.ok(!releaseAssets.has(`${tag}/${asset}`), '同一 tag 下资产名不可重复');
    releaseAssets.set(`${tag}/${asset}`, fs.readFileSync(path.join(dir, relative)));
  }
  git(dir, ['add', 'releases/registry.json']);
  git(dir, ['-c', 'user.email=release@test.local', '-c', 'user.name=release-test', 'commit', '-qm', 'registry update']);
  const registryCommit = git(dir, ['rev-parse', 'HEAD']);
  assert.notEqual(registryCommit, parentRef);

  // 3. 本地模拟 GitHub：Release 下载走资产库；raw 下载严格按 git 提交树取文件
  const requestLog = [];
  const githubHandler = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requestLog.push(url.pathname);
    const releaseMatch = /^\/bfjnbvf\/kimi-code-monitor\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (releaseMatch) {
      const key = `${releaseMatch[1]}/${releaseMatch[2]}`;
      if (url.searchParams.get('tamper') === '1') {
        res.writeHead(200);
        res.end(Buffer.from('tampered payload'));
        return;
      }
      const bytes = releaseAssets.get(key);
      if (!bytes) {
        res.writeHead(404);
        res.end('release asset not found');
        return;
      }
      res.writeHead(200, { 'content-length': bytes.length });
      res.end(bytes);
      return;
    }
    const rawMatch = /^\/raw\/bfjnbvf\/kimi-code-monitor\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (rawMatch) {
      const [, ref, filePath] = rawMatch;
      try {
        const bytes = execFileSync('git', ['show', `${ref}:${filePath}`], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
        res.writeHead(200);
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end('not in commit');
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

  // 模拟 fetch：把 https://github.com 与 raw.githubusercontent.com 映射到本地模拟服务，走真实 TCP HTTP
  const mockFetch = async (input) => {
    const original = new URL(String(input));
    const isRaw = original.hostname === 'raw.githubusercontent.com';
    const localPath = isRaw ? `/raw${original.pathname}` : original.pathname;
    const response = await fetch(`http://127.0.0.1:${httpPort}${localPath}${original.search}`);
    return response;
  };

  for (const [id, component] of Object.entries(registry.components)) {
    assert.equal(component.ref, parentRef);
    const downloadUrl = releaseAssetUrl(registry.repo, component.tag, component.asset);
    assert.ok(downloadUrl.startsWith(`https://github.com/bfjnbvf/kimi-code-monitor/releases/download/${tag}/`));
    assert.ok(!downloadUrl.includes(parentRef));

    // core-worker 合并后 packageUrl 应与本模块推导完全一致；合并前保持向后兼容
    const resolved = packageUrl(registry, id);
    if (resolved.includes('/releases/download/')) assert.equal(resolved, downloadUrl);

    // 旧方案：父提交 raw 地址必然 404，证明不能再用 commit ref 下载未提交 ZIP
    const legacyUrl = `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/${component.ref}/${component.payload}`;
    const legacyResponse = await mockFetch(legacyUrl);
    assert.equal(legacyResponse.status, 404, `${id} 父提交不应包含新构建 ZIP`);

    // 新方案：不可变 Release 资产真实 HTTP 下载，SHA256 同时匹配 registry 与 SHA256SUMS
    const response = await mockFetch(downloadUrl);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(sha256(bytes), component.sha256);
    assert.equal(sums.get(component.payload), component.sha256);

    // 篡改资产必须被 SHA256 校验拒绝
    const tampered = await mockFetch(`${downloadUrl}?tamper=1`);
    assert.notEqual(sha256(Buffer.from(await tampered.arrayBuffer())), component.sha256);
  }

  // 4. 真实 TLS HTTPS 下载（子进程 NODE_EXTRA_CA_CERTS 信任临时自签 CA，走 https.createServer）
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
    `https://127.0.0.1:${httpsPort}/bfjnbvf/kimi-code-monitor/releases/download/${component.tag}/${component.asset}`,
    component.sha256,
  ]);
  const { stdout } = await execFileAsync(process.execPath, ['-e', httpsScript, JSON.stringify(targets)], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: caFile },
  });
  assert.match(stdout, /https-verified/);
  assert.ok(requestLog.filter((pathname) => pathname.includes('/releases/download/')).length >= 8);
});
