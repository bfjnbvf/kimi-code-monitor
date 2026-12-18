import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { install, kimiVersionCommand } from '../scripts/install-cli-hud.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const samplePayload = JSON.stringify({ model: 'Kimi HUD', cwd: 'C:/work/中文项目', permissionMode: 'manual', contextUsage: 0.42 });

test('Windows kimi launcher prefers .exe and routes .cmd/.bat through ComSpec with verbatim quoting', () => {
  const npmDir = 'C:\\Users\\dev\\AppData\\Roaming\\npm';
  const cmdPath = `${npmDir}\\kimi.cmd`;
  const exists = (file) => new Set([
    cmdPath,
    'C:\\Tools\\kimi.exe',
    'C:\\Tools\\kimi.cmd',
    'C:\\Program Files (x86)\\Kimi & Co\\kimi.cmd',
  ]).has(file);

  const resolvedCmd = kimiVersionCommand('kimi', {
    platform: 'win32',
    env: { PATH: `C:\\Missing;"${npmDir}";;`, ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    exists,
  });
  assert.equal(resolvedCmd.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(resolvedCmd.args, ['/d', '/s', '/c', `""${cmdPath}" --version"`]);
  assert.deepEqual(resolvedCmd.options, { windowsVerbatimArguments: true });

  const preferredExe = kimiVersionCommand('kimi', {
    platform: 'win32',
    env: { PATH: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    exists,
  });
  assert.deepEqual(preferredExe, { file: 'C:\\Tools\\kimi.exe', args: ['--version'] });

  const explicitQuoted = kimiVersionCommand('"C:\\Program Files (x86)\\Kimi & Co\\kimi.cmd"', {
    platform: 'win32',
    env: {},
    exists,
  });
  assert.equal(explicitQuoted.file, 'cmd.exe');
  assert.deepEqual(explicitQuoted.args, ['/d', '/s', '/c', '""C:\\Program Files (x86)\\Kimi & Co\\kimi.cmd" --version"']);

  assert.deepEqual(kimiVersionCommand('C:\\Tools\\kimi.exe', { platform: 'win32', env: {}, exists }), {
    file: 'C:\\Tools\\kimi.exe', args: ['--version'],
  });
  assert.deepEqual(kimiVersionCommand('C:\\Tools\\kimi', { platform: 'win32', env: {}, exists }), {
    file: 'C:\\Tools\\kimi.exe', args: ['--version'],
  });
  assert.deepEqual(kimiVersionCommand('kimi', { platform: 'win32', env: { PATH: 'C:\\Missing' }, exists: () => false }), {
    file: 'kimi', args: ['--version'],
  });
  assert.deepEqual(kimiVersionCommand('/usr/local/bin/kimi', {
    platform: 'darwin',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    exists,
  }), { file: '/usr/local/bin/kimi', args: ['--version'] });
  assert.throws(() => kimiVersionCommand('C:\\bad"name\\kimi.cmd', { platform: 'win32', env: {}, exists: () => true }), /Invalid double quote/);
  assert.throws(() => kimiVersionCommand('C:\\npm\\kimi.ps1', { platform: 'win32', env: {}, exists }), /kimi\.cmd or kimi\.exe/);
});

test('simulated Windows ComSpec executes temporary kimi.cmd with spaces and Chinese through install and uninstall', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm win 启动器 '));
  try {
    const home = path.join(root, 'home');
    const bin = path.join(root, 'npm 全局 bin');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    const original = '# keep\ntheme = "light"\n[status_line]\ncommand = \'old command\'\n[future]\na = 1\n';
    fs.writeFileSync(path.join(home, 'tui.toml'), original);

    const kimiCmd = path.join(bin, 'kimi.cmd');
    fs.writeFileSync(kimiCmd, '#!/bin/sh\n[ "$1" = "--version" ] || exit 9\nprintf \'%s\\n\' \'kimi 2.4.1\'\n');
    fs.chmodSync(kimiCmd, 0o755);

    const callsFile = path.join(root, 'comspec-calls.jsonl');
    const fakeComSpec = path.join(root, 'fake-cmd.mjs');
    fs.writeFileSync(fakeComSpec, `#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
if (args.length !== 4 || args[0] !== '/d' || args[1] !== '/s' || args[2] !== '/c') process.exit(8);
const raw = args[3];
if (!raw.startsWith('"') || !raw.endsWith('"')) process.exit(7);
const result = spawnSync('/bin/sh', ['-c', raw.slice(1, -1).replaceAll('\\\\', '/')], { encoding: 'utf8' });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
process.exit(result.status ?? 1);
`);
    fs.chmodSync(fakeComSpec, 0o755);
    const env = { ...process.env, PATH: bin, ComSpec: fakeComSpec };
    const exists = (file) => fs.existsSync(file.replaceAll('\\', '/'));
    const expectedInvocation = path.win32.join(bin, 'kimi.cmd');

    const receipt = await install({ home, kimi: 'kimi', platform: 'win32', env, exists });
    assert.equal(receipt.kimiVersion, 'kimi 2.4.1');
    const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(calls, [['/d', '/s', '/c', `""${expectedInvocation}" --version"`]]);
    const configured = fs.readFileSync(path.join(home, 'tui.toml'), 'utf8');
    assert.match(configured, /\[status_line\]\ncommand = /);
    assert.match(configured, /\[future\]\na = 1/);

    const rendered = spawnSync('sh', ['-c', `${receipt.command} --no-quota --plain`], {
      cwd: ROOT, input: samplePayload, encoding: 'utf8',
    });
    assert.equal(rendered.status, 0, rendered.stderr);
    assert.match(rendered.stdout, /Kimi HUD/);

    const uninstalled = await install({ home, kimi: 'kimi', platform: 'win32', env, exists, uninstall: true });
    assert.equal(uninstalled.uninstalled, true);
    assert.equal(fs.readFileSync(path.join(home, 'tui.toml'), 'utf8'), original);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('macOS default install still executes a temporary kimi binary directly without ComSpec', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm mac kimi '));
  try {
    const original = 'theme = "dark"\n\n';
    fs.writeFileSync(path.join(home, 'tui.toml'), original);
    const kimi = path.join(home, 'fake kimi');
    fs.writeFileSync(kimi, '#!/bin/sh\nprintf \'%s\\n\' \'kimi 2.3.0\'\n');
    fs.chmodSync(kimi, 0o755);
    const receipt = await install({ home, kimi });
    assert.equal(receipt.kimiVersion, 'kimi 2.3.0');
    assert.match(fs.readFileSync(path.join(home, 'tui.toml'), 'utf8'), /\[status_line\]/);
    await install({ home, kimi, uninstall: true });
    const restored = fs.readFileSync(path.join(home, 'tui.toml'), 'utf8');
    assert.equal(restored.trimEnd(), original.trimEnd());
    assert.doesNotMatch(restored, /\[status_line\]/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
