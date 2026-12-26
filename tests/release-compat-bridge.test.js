// 【临时兼容回归测试：桥接移除后整文件删除】
// 使用仓库已提交、冻结的桥接技能包 releases/skill/kcm-skill-v15.1.zip 内的 kcmctl（不替换为当前源码），
// 在隔离 HOME / 假 desktop-dist 中离线验证：安装 4.0.1 面板 → 旧 schema1 记录 migrate → 升级到新版面板两用包。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractPackage } from '../src/component-registry.mjs';
import { stagePanel } from '../scripts/lib/component-stages.mjs';
import { zipDirectory } from '../scripts/lib/zip.mjs';
import { sha256File } from '../scripts/lib/sha256sums.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_SKILL_ZIP = path.join(ROOT, 'releases', 'skill', 'kcm-skill-v15.1.zip');

test('冻结桥接技能包（15.1 kcmctl）可完成 migrate 并离线升级新版 panel 两用包', { skip: !fs.existsSync(BRIDGE_SKILL_ZIP) }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-frozen-bridge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. 解压仓库冻结的桥接技能包
  const skillDir = path.join(tmp, 'bridge-skill');
  const skillManifest = await extractPackage(fs.readFileSync(BRIDGE_SKILL_ZIP), skillDir);
  assert.equal(skillManifest.version, '15.1', '桥接包版本基线应为 15.1');
  const kcmctl = path.join(skillDir, 'scripts', 'kcmctl.mjs');
  assert.ok(fs.existsSync(kcmctl), '桥接技能包内应有 kcmctl.mjs');

  const home = path.join(tmp, 'home');
  const kimiHome = path.join(home, '.kimi-code');
  const dist = path.join(tmp, 'fake-app', 'Contents', 'Resources', 'desktop-dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html><head></head></html>\n');

  const runBridgeCtl = (args, registryFile, packageRoot) => {
    const env = { ...process.env };
    for (const key of ['KCM_COMPONENTS_SRC', 'KCM_NO_MIGRATE', 'ELECTRON_RUN_AS_NODE']) delete env[key];
    Object.assign(env, {
      KIMI_CODE_HOME: kimiHome,
      HOME: home,
      USERPROFILE: home,
      KCM_REGISTRY_FILE: registryFile,
      KCM_PACKAGE_ROOT: packageRoot,
    });
    return execFileSync(process.execPath, [kcmctl, ...args], {
      cwd: tmp,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
  };

  // 2. 用冻结 kcmctl 从注册表离线安装当前仓库的 4.0.1 面板
  const repoRegistryFile = path.join(ROOT, 'releases', 'registry.json');
  const frozenFile = path.join(tmp, 'frozen.json');
  const frozen = JSON.parse(fs.readFileSync(repoRegistryFile, 'utf8'));
  const oldPath = 'releases/panel/kcm-panel-v4.0.1.zip';
  frozen.components.panel = {
    version: '4.0.1', changelog: '过渡面板',
    url: 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/' + oldPath,
    sha256: sha256File(path.join(ROOT, oldPath))
  };
  fs.writeFileSync(frozenFile, JSON.stringify(frozen));
  const installOut = JSON.parse(runBridgeCtl(['install', 'panel', '--app', dist, '--json'], frozenFile, ROOT));
  assert.ok(installOut, 'install 应输出 JSON');
  assert.equal(fs.readFileSync(path.join(dist, 'kcm', 'VERSION'), 'utf8').trim(), '4.0.1');

  // 真实的全新登记应能从 15.1 一次升级到当前技能和面板，包含换用新技能继续执行的路径。
  runBridgeCtl(['update', '--all', '--app', dist, '--json'], repoRegistryFile, ROOT);
  const actual = JSON.parse(fs.readFileSync(path.join(kimiHome, 'kcm', 'installed.json'), 'utf8'));
  assert.equal(actual.components.skill.version, frozen.components.skill.version);
  assert.equal(actual.components.panel.version, JSON.parse(fs.readFileSync(repoRegistryFile)).components.panel.version);
  assert.equal(fs.readFileSync(path.join(dist, 'kcm', 'VERSION'), 'utf8').trim(), actual.components.panel.version);

  // 3. 构造 3.x 旧 schemaVersion=1 记录并跑冻结 kcmctl migrate
  const installedFile = path.join(kimiHome, 'kcm', 'installed.json');
  fs.writeFileSync(installedFile, JSON.stringify({
    schemaVersion: 1,
    components: { skill: { version: '15.1', enabled: true }, panel: { version: '4.0.1', enabled: true } },
  }));
  runBridgeCtl(['migrate', '--app', dist, '--json'], repoRegistryFile, ROOT);
  const migrated = JSON.parse(fs.readFileSync(installedFile, 'utf8'));
  assert.equal(migrated.schemaVersion, 2, 'migrate 后应为 schemaVersion 2');
  assert.equal(migrated.components.panel.status, 'enabled');
  assert.ok(fs.existsSync(`${installedFile}.bak-v1`), '旧记录应备份为 .bak-v1');

  // 4. 现场用当前源码 stagePanel 打一个 panel=4.1.0 的新两用包，放入本地离线包根
  const stageRoot = path.join(tmp, 'stage-root');
  for (const rel of ['src', 'rive', 'components/panel']) {
    fs.cpSync(path.join(ROOT, rel), path.join(stageRoot, rel), {
      recursive: true,
      filter: (source) => !['node_modules', 'dist'].includes(path.basename(source)),
    });
  }
  fs.copyFileSync(path.join(ROOT, 'content.css'), path.join(stageRoot, 'content.css'));
  const compFile = path.join(stageRoot, 'components', 'panel', 'component.json');
  const compJson = JSON.parse(fs.readFileSync(compFile, 'utf8'));
  compJson.version = '4.1.0';
  fs.writeFileSync(compFile, JSON.stringify(compJson, null, 2) + '\n');

  const stageDest = path.join(tmp, 'panel-stage');
  await stagePanel({ root: stageRoot, destination: stageDest });

  const pkgRoot = path.join(tmp, 'pkg-root');
  const panelRelZip = 'releases/panel/kcm-panel-v4.1.0.zip';
  fs.mkdirSync(path.join(pkgRoot, 'releases', 'panel'), { recursive: true });
  const newZipPath = zipDirectory(stageDest, path.join(pkgRoot, panelRelZip));
  const newSha = sha256File(newZipPath);

  const localRegistry = JSON.parse(fs.readFileSync(repoRegistryFile, 'utf8'));
  localRegistry.components.panel = {
    ...localRegistry.components.panel,
    version: '4.1.0',
    url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/${panelRelZip}`,
    sha256: newSha,
  };
  fs.mkdirSync(path.join(pkgRoot, 'releases'), { recursive: true });
  const localRegistryFile = path.join(pkgRoot, 'releases', 'registry.json');
  fs.writeFileSync(localRegistryFile, JSON.stringify(localRegistry, null, 2));

  // 5. 用冻结 kcmctl 离线 update panel 到新包
  const updateOut = JSON.parse(runBridgeCtl(['update', 'panel', '--app', dist, '--json'], localRegistryFile, pkgRoot));
  assert.ok(updateOut !== null && updateOut !== false, 'update 应成功返回结果');
  assert.equal(fs.readFileSync(path.join(dist, 'kcm', 'VERSION'), 'utf8').trim(), '4.1.0', '升级后客户端 kcm/VERSION 应为 4.1.0');
  const after = JSON.parse(fs.readFileSync(installedFile, 'utf8'));
  assert.deepEqual(after.components.panel, { version: '4.1.0', status: 'enabled' });

  // 旧版 update --all 先切换技能，再由新版接管；领先的面板不得降级。
  runBridgeCtl(['update', '--all', '--app', dist, '--json'], repoRegistryFile, ROOT);
  const upgraded = JSON.parse(fs.readFileSync(installedFile, 'utf8'));
  assert.equal(upgraded.components.skill.version, frozen.components.skill.version);
  assert.deepEqual(upgraded.components.panel, after.components.panel);
});
