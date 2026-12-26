import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { componentPayloadPath, parseRegistry, readInstalled } from '../src/component-registry.mjs';
import { verifyReleasesSha256Sums, parseSha256Sums } from '../scripts/lib/sha256sums.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const panelVersion = JSON.parse(read('components', 'panel', 'component.json')).version;
const webVersion = JSON.parse(read('components', 'web', 'component.json')).version;
const cliHudVersion = JSON.parse(read('components', 'cli', 'component.json')).version;
const maintenance = read('skill', 'MAINTENANCE.md');
const field = (name) => maintenance.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1].trim();

// 每个交付物按自己的 component.json 版本源独立发布；单个文档里同一类资产引用的版本必须自洽。
function assertCurrentAssetVersions(text, label) {
  const references = text.match(/kcm-(?:web|panel|cli)-v\d+(?:\.\d+)+\.zip/g) || [];
  assert.ok(references.length > 0, `${label} 应引用统一命名的版本化发行资产`);
  const byKind = new Map();
  for (const asset of references) {
    const kind = asset.match(/^kcm-([a-z]+)-v/)[1];
    const version = asset.match(/-v(\d+(?:\.\d+)+)\.zip$/)[1];
    if (!byKind.has(kind)) byKind.set(kind, new Set());
    byKind.get(kind).add(version);
  }
  for (const [kind, versions] of byKind) {
    assert.equal(versions.size, 1, `${label} 引用了不一致的 ${kind} 资产版本：${[...versions].join(', ')}`);
  }
  return byKind.values().next().value.values().next().value;
}

test('DESKTOP-PATCH、SKILL-INSTALL 与 CLI-HUD 的资产版本、过渡地址与注册表安装流程一致', () => {
  const desktop = read('docs', 'DESKTOP-PATCH.md');
  const skillInstall = read('docs', 'SKILL-INSTALL.md');
  const cliHud = read('docs', 'CLI-HUD.md');

  const desktopVersion = assertCurrentAssetVersions(desktop, 'docs/DESKTOP-PATCH.md');
  const cliVersion = assertCurrentAssetVersions(cliHud, 'docs/CLI-HUD.md');

  assert.equal(desktopVersion, panelVersion);
  assert.equal(cliVersion, cliHudVersion);
  const desktopAsset = `kcm-panel-v${desktopVersion}.zip`;
  const cliAsset = `kcm-cli-v${cliVersion}.zip`;
  const expectedDesktopUrl = `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/panel/${desktopAsset}`;
  const expectedCliUrl = `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/cli/${cliAsset}`;

  assert.ok(desktop.includes(expectedDesktopUrl), 'DESKTOP-PATCH 应包含当前桌面补丁仓库 raw 直链');
  assert.ok(!desktop.includes('releases/latest/download/'), 'DESKTOP-PATCH 不应使用随 latest 漂移的下载链接');
  assert.ok(cliHud.includes(expectedCliUrl), 'CLI-HUD 应包含当前 CLI 仓库 raw 直链');
  const assertTransitionDownload = (value, kind) => {
    const url = new URL(value);
    const match = url.pathname.match(/^\/bfjnbvf\/kimi-code-monitor\/releases\/download\/v(\d+\.\d+\.\d+)\/kimi-code-monitor-(?:skill|desktop)-v(\d+\.\d+\.\d+)\.zip$/);
    assert.ok(match, `${kind} 下载地址应为官方 Release 资产：${value}`);
    assert.equal(match[1], match[2], `${kind} 下载地址 tag 与文件名版本不一致：${value}`);
  };
  assertTransitionDownload(field('patch-download'), 'patch');
  assert.ok(skillInstall.includes('releases/registry.json'));
  assert.ok(skillInstall.includes('`version`、`url`、`sha256`'));
  assert.ok(skillInstall.includes('releases/skill.json'));
  assert.ok(skillInstall.includes('json.load(response)["components"]["skill"]'));
  assert.ok(skillInstall.includes('urlopen(skill["url"])'));
  assert.ok(skillInstall.includes('hashlib.sha256(data).hexdigest() != skill["sha256"]'));
  assert.doesNotMatch(skillInstall, /releases\/skill\/kcm-skill-v\d+(?:\.\d+)+\.zip/, '安装文档应从注册表读取技能包地址，不写死版本化 URL');
  assertTransitionDownload(field('skill-download'), 'skill');
  assert.ok(cliHud.includes(cliAsset));

  for (const [label, text] of [['docs/DESKTOP-PATCH.md', desktop], ['docs/SKILL-INSTALL.md', skillInstall], ['docs/CLI-HUD.md', cliHud]]) {
    assert.ok(text.includes('SHA256SUMS'), `${label} 缺少 SHA256SUMS 校验说明`);
  }
  assert.match(desktop, /install\.sh --uninstall/);
  assert.match(desktop, /install\.cmd --uninstall/);
  assert.ok(desktop.includes('kcm/pets/'), 'docs/DESKTOP-PATCH.md 应说明裸补丁卸载不删除长期宠物库');
});

test('组件文档与注册表一致：仓库发行目录地址、内嵌 changelog 与 SHA256SUMS 规则', () => {
  const registry = parseRegistry(read('releases', 'registry.json'));
  for (const [id, entry] of Object.entries(registry.components)) {
    const relative = componentPayloadPath(entry.url);
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, relative))).digest('hex');
    assert.equal(actual, entry.sha256, `${id} 组件包 SHA-256 与注册表不一致`);
    assert.ok(entry.changelog.includes('## v'), `${id} 注册表缺少内嵌 changelog`);
  }

  const componentsDoc = read('docs', 'COMPONENTS.md');
  const releaseDoc = read('docs', 'RELEASE.md');
  const skillComponents = read('skill', 'references', 'components.md');
  for (const [label, text] of [['docs/COMPONENTS.md', componentsDoc], ['skill/references/components.md', skillComponents]]) {
    assert.ok(text.includes('releases/registry.json'), `${label} 缺少 registry.json`);
    assert.ok(text.includes('installed.json'), `${label} 缺少 installed.json`);
    assert.ok(text.includes('raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/'), `${label} 缺少仓库发行目录地址规则`);
    assert.ok(text.includes('changelog'), `${label} 缺少内嵌 changelog 说明`);
  }
  assert.ok(releaseDoc.includes('过渡 Release'));
  assert.ok(releaseDoc.includes('raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/'));
  assert.ok(componentsDoc.includes('releases/search/kcm-search-v0.1.0.zip'));
  assert.ok(componentsDoc.includes('raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/search/kcm-search-v0.1.0.zip'));
  assert.ok(skillComponents.includes('SHA256SUMS'));
  assert.ok(componentsDoc.includes('SHA256SUMS'));

  verifyReleasesSha256Sums({ root: ROOT });
  const sums = parseSha256Sums(read('releases', 'SHA256SUMS'));
  for (const entry of Object.values(registry.components)) {
    assert.ok(sums.has(componentPayloadPath(entry.url)), `releases/SHA256SUMS 缺少 ${componentPayloadPath(entry.url)}`);
  }
  assert.ok(sums.has(`releases/panel/kcm-panel-v${panelVersion}.zip`), 'releases/SHA256SUMS 缺少当前面板两用 zip');
  assert.ok(sums.has(`releases/cli/kcm-cli-v${cliHudVersion}.zip`), 'releases/SHA256SUMS 缺少当前 CLI zip');
  assert.ok(sums.has(`releases/web/kcm-web-v${webVersion}.zip`), 'releases/SHA256SUMS 缺少当前 Web zip');
  assert.equal(manifest.version, webVersion, 'manifest.version 与 components/web 版本一致');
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
  const lifecycleCtl = ctl.slice(ctl.indexOf('async function lifecycle'));
  const petAdapter = read('components', 'pet', 'adapter.mjs');
  assert.ok(lifecycleCtl.indexOf("runAdapter('pet', 'uninstall'") < lifecycleCtl.indexOf("runAdapter(id, 'uninstall'"), '面板卸载必须先清理宠物');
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
    fs.writeFileSync(path.join(app, 'kcm', 'VERSION'), `${panelVersion}\n`);
    fs.writeFileSync(path.join(app, 'kcm', 'loader.js'), '// panel');
    fs.writeFileSync(path.join(app, 'kcm', 'pet', 'active.webp'), 'pet');
    fs.writeFileSync(path.join(home, 'kcm', 'installed.json'), JSON.stringify({
      schemaVersion: 2,
      components: { panel: { version: panelVersion, status: 'enabled' }, pet: { version: petVersion(), status: 'enabled' } },
    }));

    const source = path.join(root, 'components');
    const petDir = path.join(source, 'pet');
    fs.mkdirSync(petDir, { recursive: true });
    for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components', 'pet', name), path.join(petDir, name));
    fs.copyFileSync(path.join(ROOT, 'src', 'client-app.mjs'), path.join(petDir, 'client-app.mjs'));
    await build({
      entryPoints: [path.join(ROOT, 'components', 'pet', 'pet-manager.mjs')],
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
    assert.equal(fs.existsSync(path.join(app, 'kcm', 'pet', 'active.webp')), false, '客户端宠物运行素材应被删除');
    const closedRuntimeConfig = fs.readFileSync(path.join(app, 'kcm', 'pet', 'config.js'), 'utf8');
    assert.ok(closedRuntimeConfig.includes('"enabled":false'), '保留的客户端宠物配置应为关闭态以通知在线页面隐藏宠物');
    assert.equal(fs.existsSync(path.join(app, 'kcm', 'loader.js')), true, '面板代码应保留');
    const installed = readInstalled(home).components;
    assert.equal(installed.pet, undefined);
    assert.deepEqual(installed.panel, { version: panelVersion, status: 'enabled' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function petVersion() {
  return JSON.parse(read('components', 'pet', 'component.json')).version;
}
