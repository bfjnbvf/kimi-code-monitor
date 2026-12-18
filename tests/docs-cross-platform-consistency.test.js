import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseRegistry, readInstalled } from '../src/component-registry.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const maintenance = read('skill', 'MAINTENANCE.md');
const field = (name) => maintenance.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1].trim();

function assertCurrentAssetVersions(text, label) {
  const references = text.match(/kimi-code-monitor-(?:web|desktop|cli|skill)-v\d+\.\d+\.\d+\.zip/g) || [];
  assert.ok(references.length > 0, `${label} 应引用版本化发行资产`);
  for (const asset of references) {
    assert.ok(asset.endsWith(`-v${manifest.version}.zip`), `${label} 存在过期资产版本：${asset}`);
  }
}

test('DESKTOP-PATCH、SKILL-INSTALL 与 CLI-HUD 的资产版本和下载地址与当前清单一致', () => {
  const desktop = read('docs', 'DESKTOP-PATCH.md');
  const skillInstall = read('docs', 'SKILL-INSTALL.md');
  const cliHud = read('docs', 'CLI-HUD.md');

  assertCurrentAssetVersions(desktop, 'docs/DESKTOP-PATCH.md');
  assertCurrentAssetVersions(skillInstall, 'docs/SKILL-INSTALL.md');
  assertCurrentAssetVersions(cliHud, 'docs/CLI-HUD.md');

  const desktopAsset = `kimi-code-monitor-desktop-v${manifest.version}.zip`;
  const skillAsset = `kimi-code-monitor-skill-v${manifest.version}.zip`;
  const cliAsset = `kimi-code-monitor-cli-v${manifest.version}.zip`;
  const expectedDesktopUrl = `https://github.com/bfjnbvf/kimi-code-monitor/releases/latest/download/${desktopAsset}`;
  const expectedSkillUrl = `https://github.com/bfjnbvf/kimi-code-monitor/releases/latest/download/${skillAsset}`;

  assert.ok(desktop.includes(expectedDesktopUrl));
  assert.equal(path.basename(new URL(field('patch-download')).pathname), desktopAsset);
  assert.ok(skillInstall.includes(expectedSkillUrl));
  assert.equal(path.basename(new URL(field('skill-download')).pathname), skillAsset);
  assert.ok(cliHud.includes(cliAsset));

  for (const [label, text] of [['docs/DESKTOP-PATCH.md', desktop], ['docs/SKILL-INSTALL.md', skillInstall], ['docs/CLI-HUD.md', cliHud]]) {
    assert.ok(text.includes('SHA256SUMS'), `${label} 缺少 SHA256SUMS 校验说明`);
  }
  assert.match(desktop, /install\.sh --uninstall/);
  assert.match(desktop, /install\.cmd --uninstall/);
  assert.ok(desktop.includes('kcm/pets/'), 'docs/DESKTOP-PATCH.md 应说明裸补丁卸载不删除长期宠物库');
});

test('组件文档与注册表一致：不可变 Release 资产地址、完整 SHA256SUMS 规则', () => {
  const registry = parseRegistry(read('releases', 'registry.json'));
  for (const [id, entry] of Object.entries(registry.components)) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, entry.payload))).digest('hex');
    assert.equal(actual, entry.sha256, `${id} 组件包 SHA-256 与注册表不一致`);
  }

  const componentsDoc = read('docs', 'COMPONENTS.md');
  const skillComponents = read('skill', 'references', 'components.md');
  for (const [label, text] of [['docs/COMPONENTS.md', componentsDoc], ['skill/references/components.md', skillComponents]]) {
    assert.ok(text.includes('releases/registry.json'), `${label} 缺少 registry.json`);
    assert.ok(text.includes('installed.json'), `${label} 缺少 installed.json`);
    assert.ok(text.includes('releases/download/<tag>/<asset>'), `${label} 缺少不可变 Release 资产地址规则`);
    assert.ok(text.includes('SHA256SUMS'), `${label} 缺少 SHA256SUMS 规则`);
    for (const asset of [
      'kimi-code-monitor-web-', 'kimi-code-monitor-desktop-', 'kimi-code-monitor-cli-', 'kimi-code-monitor-skill-',
      'kcm-skill-', 'kcm-panel-', 'kcm-pet-', 'kcm-preview-',
    ]) assert.ok(text.includes(asset), `${label} 的 SHA256SUMS 未覆盖 ${asset}`);
  }
  assert.ok(componentsDoc.includes('releases/download/v3.9.0/kcm-search-v0.1.0.zip'));
  assert.match(componentsDoc, /"tag":\s*"v3\.9\.0"/);
  assert.match(componentsDoc, /"asset":\s*"kcm-search-v0\.1\.0\.zip"/);
  assert.match(componentsDoc, /按路径排序/);
  assert.match(componentsDoc, /不得清空或覆盖其他资产与组件条目/);
});

test('宠物删除与面板联动清理作为用户数据默认保留的明确例外写入文档，且与清单和代码一致', () => {
  const petManifest = JSON.parse(read('components', 'pet', 'component.json'));
  assert.equal(petManifest.bundledWith, 'panel');
  assert.equal(petManifest.uninstall, 'assets-only');

  const componentsDoc = read('docs', 'COMPONENTS.md');
  const skillComponents = read('skill', 'references', 'components.md');
  for (const [label, text] of [['docs/COMPONENTS.md', componentsDoc], ['skill/references/components.md', skillComponents]]) {
    assert.ok(text.includes('用户数据默认保留'), `${label} 缺少默认保留原则`);
    assert.ok(text.includes('例外'), `${label} 未将宠物删除标为明确例外`);
    assert.ok(text.includes('$KIMI_CODE_HOME/kcm/pets/'), `${label} 缺少长期宠物库路径`);
    assert.ok(text.includes('desktop-dist/kcm/pet/'), `${label} 缺少宠物运行副本路径`);
    assert.match(text, /uninstall pet[\s\S]*?关闭[\s\S]*?删除/);
    assert.match(text, /uninstall panel[\s\S]*?先[\s\S]*?宠物/);
  }

  const ctl = read('skill', 'scripts', 'kcmctl.mjs');
  const petAdapter = read('components', 'pet', 'adapter.mjs');
  assert.ok(ctl.indexOf("runAdapter('pet', 'uninstall'") < ctl.indexOf("runAdapter(id, 'uninstall'"), '面板卸载必须先清理宠物');
  assert.ok(petAdapter.includes("managePet('disable'"), '宠物卸载必须先关闭功能');
  assert.ok(petAdapter.includes("path.join(distDirOf(root), 'kcm', 'pet')"), '宠物卸载必须删除客户端运行副本');
});

test('临时目录中单独卸载宠物会关闭并删除素材与运行副本，同时保留面板程序与登记', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-doc-pet-uninstall-'));
  try {
    const home = path.join(root, 'home');
    const pets = path.join(home, 'kcm', 'pets');
    const app = path.join(root, 'desktop-dist');
    fs.mkdirSync(path.join(pets, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(pets, 'config.json'), JSON.stringify({ enabled: true, activeId: 'pet-demo', scale: 100, revision: 1 }));
    fs.writeFileSync(path.join(pets, 'pets.json'), JSON.stringify([{ id: 'pet-demo', name: 'Demo' }]));
    fs.writeFileSync(path.join(pets, 'assets', 'pet-demo.webp'), 'pet');
    fs.mkdirSync(path.join(app, 'kcm', 'pet'), { recursive: true });
    fs.writeFileSync(path.join(app, 'index.html'), '<html><head><script src="/kcm/loader.js?v=abc"></script></head></html>');
    fs.writeFileSync(path.join(app, 'index.html.bak-kcm'), '<html><head></head></html>');
    fs.writeFileSync(path.join(app, 'kcm', 'VERSION'), `${manifest.version}\n`);
    fs.writeFileSync(path.join(app, 'kcm', 'loader.js'), '// panel');
    fs.writeFileSync(path.join(app, 'kcm', 'pet', 'active.webp'), 'pet');
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({
      schemaVersion: 1,
      components: { panel: { version: manifest.version, enabled: true }, pet: { version: petVersion(), enabled: true } },
    }));

    const source = path.join(root, 'components');
    const petDir = path.join(source, 'pet');
    fs.mkdirSync(petDir, { recursive: true });
    for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components', 'pet', name), path.join(petDir, name));
    fs.copyFileSync(path.join(ROOT, 'src', 'client-app.mjs'), path.join(petDir, 'client-app.mjs'));
    await build({
      entryPoints: [path.join(ROOT, 'skill', 'scripts', 'pet-manager.mjs')],
      bundle: true, platform: 'node', format: 'esm', target: 'node18', logLevel: 'silent',
      outfile: path.join(petDir, 'pet-manager.mjs'),
    });

    const output = execFileSync(process.execPath, [path.join(ROOT, 'skill', 'scripts', 'kcmctl.mjs'), 'uninstall', 'pet', '--app', app, '--json'], {
      cwd: ROOT,
      env: { ...process.env, KIMI_CODE_HOME: home, KCM_COMPONENTS_SRC: source },
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(output).ok, true);
    assert.equal(fs.existsSync(pets), false, '长期宠物素材库应被删除');
    assert.equal(fs.existsSync(path.join(app, 'kcm', 'pet')), false, '客户端宠物运行副本应被删除');
    assert.equal(fs.existsSync(path.join(app, 'kcm', 'loader.js')), true, '面板代码应保留');
    const installed = readInstalled(home).components;
    assert.equal(installed.pet, undefined);
    assert.deepEqual(installed.panel, { version: manifest.version, enabled: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function petVersion() {
  return JSON.parse(read('components', 'pet', 'component.json')).version;
}
