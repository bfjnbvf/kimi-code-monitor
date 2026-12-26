import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  releaseTagForPanelVersion,
  extractSkillPrompt,
  collectNewChangelogSections,
  splitChangelogSections,
  assertPanelAdvanced,
  buildChangelogSummary,
  runAnnounceRelease,
} from '../scripts/announce-release.mjs';
import { stagePanel } from '../scripts/lib/component-stages.mjs';
import { zipDirectory } from '../scripts/lib/zip.mjs';
import { packSkill } from '../scripts/lib/skill-package.mjs';
import { packWeb } from '../scripts/pack-web.mjs';
import { packCliHud } from '../scripts/pack-cli-hud.mjs';
import { updateReleasesSha256Sums, verifyReleasesSha256Sums, sha256File } from '../scripts/lib/sha256sums.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIRS = ['scripts', 'src', 'skill', 'rive', 'rules', 'icons', 'releases'];
const FIXTURE_FILES = [
  'manifest.json',
  'package.json',
  'package-lock.json',
  'content.css',
  'popup.css',
  'popup.html',
  'README.md',
  'README.en.md',
  'LICENSE',
  'CHANGELOG.md',
  'docs/CLI-HUD.md',
  'release/bridge.json',
];

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

function setCompVersion(dir, id, version) {
  const file = path.join(dir, 'components', id, 'component.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  json.version = version;
  writeJson(file, json);
  if (id === 'web') {
    for (const name of ['manifest.json', 'package.json', 'package-lock.json']) {
      const p = path.join(dir, name);
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      data.version = version;
      if (name === 'package-lock.json' && data.packages?.['']) data.packages[''].version = version;
      writeJson(p, data);
    }
  }
}

function prependSection(dir, rel, text) {
  const file = path.join(dir, rel);
  const current = fs.readFileSync(file, 'utf8');
  const firstHeading = current.indexOf('\n## ');
  const next = firstHeading >= 0
    ? `${current.slice(0, firstHeading)}\n\n${text}\n${current.slice(firstHeading)}`
    : `${text}\n\n${current}`;
  fs.writeFileSync(file, next, 'utf8');
}

// 在夹具仓库内重打当前版本的 4 个 zip 并同步 registry（skill/panel）与 releases/SHA256SUMS
async function buildAndSyncShelf(dir) {
  const versions = {};
  for (const id of ['skill', 'panel', 'web', 'cli']) {
    versions[id] = JSON.parse(fs.readFileSync(path.join(dir, 'components', id, 'component.json'), 'utf8')).version;
  }
  await packSkill({ root: dir, componentOnly: true, updateChecksums: false, releasesDir: path.join(dir, 'releases') });
  const panelStage = path.join(dir, '.panel-stage-tmp');
  await stagePanel({ root: dir, destination: panelStage });
  zipDirectory(panelStage, path.join(dir, 'releases', 'panel', `kcm-panel-v${versions.panel}.zip`));
  fs.rmSync(panelStage, { recursive: true, force: true });
  await packWeb({ root: dir, build: true, outFile: path.join(dir, 'releases', 'web', `kcm-web-v${versions.web}.zip`), updateChecksums: false });
  await packCliHud({ root: dir, outFile: path.join(dir, 'releases', 'cli', `kcm-cli-v${versions.cli}.zip`), updateChecksums: false });

  const registryFile = path.join(dir, 'releases', 'registry.json');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  for (const id of ['skill', 'panel']) {
    const relZip = `releases/${id}/kcm-${id}-v${versions[id]}.zip`;
    registry.components[id] = {
      ...registry.components[id],
      version: versions[id],
      url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/${relZip}`,
      sha256: sha256File(path.join(dir, relZip)),
    };
  }
  writeJson(registryFile, registry);
  updateReleasesSha256Sums({ root: dir, scope: ['releases/skill/', 'releases/panel/', 'releases/web/', 'releases/cli/'] });
  verifyReleasesSha256Sums({ root: dir });
}

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

function commitAll(dir, msg) {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.email=test@local', '-c', 'user.name=test', 'commit', '-qm', msg]);
}

async function makeBaseFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-announce-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const rel of FIXTURE_DIRS) fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
  for (const rel of FIXTURE_FILES) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), dest);
  }
  for (const id of fs.readdirSync(path.join(ROOT, 'components'))) {
    const src = path.join(ROOT, 'components', id);
    if (!fs.statSync(src).isDirectory()) continue;
    fs.cpSync(src, path.join(dir, 'components', id), {
      recursive: true,
      filter: (source) => !['node_modules', 'dist'].includes(path.basename(source)),
    });
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  return dir;
}

async function makeAnnounceFixture(t) {
  const dir = await makeBaseFixture(t);
  // 干净基线 changelog（与基线版本一一对应，不带仓库里预写的未发版 v4.0.2 节）
  setCompVersion(dir, 'panel', '4.0.0');
  setCompVersion(dir, 'skill', '15.1');
  fs.writeFileSync(path.join(dir, 'components/skill/CHANGELOG.md'), '# Skill\n\n## v15.1（2026-12-20）\n\n- 基线\n');
  setCompVersion(dir, 'web', '4.0.1');
  setCompVersion(dir, 'cli', '4.0.1');
  fs.writeFileSync(path.join(dir, 'components', 'panel', 'CHANGELOG.md'), '# 面板\n\n## v4.0.0（2026-12-20）\n\n- 旧面板条目\n');
  fs.writeFileSync(path.join(dir, 'components', 'web', 'CHANGELOG.md'), '# Web\n\n## v4.0.1（2026-12-20）\n\n- 旧 Web 条目\n');
  fs.writeFileSync(path.join(dir, 'components', 'cli', 'CHANGELOG.md'), '# CLI\n\n## v4.0.1（2026-12-20）\n\n- 旧 CLI 条目\n');
  await buildAndSyncShelf(dir);

  git(dir, ['init', '-q']);
  commitAll(dir, 'base release');
  git(dir, ['tag', 'v4.0.0']);

  // 上次 Release 之后日常发版：panel -> 4.1.0，web -> 4.0.2；pet 只写 changelog 未升版
  setCompVersion(dir, 'panel', '4.1.0');
  prependSection(dir, 'components/panel/CHANGELOG.md', '## v4.1.0（2026-12-26）\n\n- 面板测试新功能条目');
  setCompVersion(dir, 'web', '4.0.2');
  prependSection(dir, 'components/web/CHANGELOG.md', '## v4.0.2（2026-12-26）\n\n- Web 测试新条目');
  prependSection(dir, 'CHANGELOG.md', '## v4.0.2（2026-12-26）\n\n- Web 测试新条目');
  prependSection(dir, 'components/pet/CHANGELOG.md', '## v1.0.1（2026-12-26）\n\n- 宠物测试修复条目');

  await buildAndSyncShelf(dir);
  commitAll(dir, 'daily release panel 4.1.0 web 4.0.2');
  return dir;
}

test('announce 纯函数：标签校验、Skill 提示词、纯版本号去重、splitChangelogSections 不跨行吞字', () => {
  assert.equal(releaseTagForPanelVersion('4.1.0'), 'v4.1.0');
  assert.throws(() => releaseTagForPanelVersion('2026-12-25'), /面板版本号格式无效/);

  const prompt = extractSkillPrompt(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'));
  assert.ok(prompt.includes('SKILL-INSTALL.md') && !prompt.includes('```'));

  const prev = '# T\n\n## v4.0.2（2026-12-24）\n\n- 旧条目\n';
  const dateChanged = '# T\n\n## v4.0.2（2026-12-25）\n\n- 旧条目\n';
  assert.deepEqual(collectNewChangelogSections(dateChanged, prev), [], '同一版本号只改日期括号不算新版本节');
  const withNew = '# T\n\n## v4.1.0（2026-12-26）\n\n- 新\n\n## v4.0.2（2026-12-25）\n\n- 旧\n';
  assert.deepEqual(collectNewChangelogSections(withNew, prev).map((s) => s.version), ['4.1.0']);

  const weird = '# 标题\n\n##\n下一行不是标题\n\n## v1.0.0（2026-01-01）\n\n- 内容\n';
  const sections = splitChangelogSections(weird);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].version, '1.0.0');
  assert.ok(sections[0].body.includes('- 内容'));
});

test('announce 新路径不存在时回退旧 changelog 路径（web 读根、cli 读旧 src 路径）', async (t) => {
  const dir = await makeBaseFixture(t);
  // 模拟旧 tag 布局：不存在 components/web、components/cli 的 changelog，记录只在根和 src/cli-hud
  const webCompNew = path.join(dir, 'components', 'web', 'CHANGELOG.md');
  const cliCompNew = path.join(dir, 'components', 'cli', 'CHANGELOG.md');
  const savedWeb = fs.readFileSync(webCompNew, 'utf8');
  const savedCli = fs.readFileSync(cliCompNew, 'utf8');
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Web\n\n## v4.0.1（2026-12-22）\n\n- 旧 Web 条目\n');
  fs.rmSync(webCompNew);
  fs.rmSync(cliCompNew);
  fs.writeFileSync(path.join(dir, 'src', 'cli-hud', 'CHANGELOG.md'), '# CLI\n\n## v4.0.1（2026-12-22）\n\n- 旧 CLI 条目\n');

  git(dir, ['init', '-q']);
  commitAll(dir, 'old layout');
  git(dir, ['tag', 'v-prev']);

  // 新布局恢复组件 changelog（含 v4.0.2 和旧 v4.0.1）
  fs.writeFileSync(webCompNew, savedWeb);
  fs.writeFileSync(cliCompNew, savedCli);

  const summary = buildChangelogSummary({ root: dir, previousTag: 'v-prev' });
  assert.ok(summary.markdown.includes('Web 测试新条目') || summary.markdown.includes('生成速度与官方调试口径一致'), '包含新版本条目');
  assert.ok(!summary.markdown.includes('v4.0.1（2026-12-22）'), '回退旧路径后不把旧 v4.0.1 节当新内容重复公告');
  assert.ok(!summary.markdown.includes('旧 CLI 条目'), 'CLI 旧路径里的旧节不重复公告');
});

test('announce 本地预览：取仓库入库 4 zip 副本、附件路径全部有效、清空旧 out-dir 残留、不碰仓库货架、汇总去旧去重', async (t) => {
  const dir = await makeAnnounceFixture(t);
  const outDir = path.join(dir, '.preview-out');
  fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'assets', 'old-stale.zip'), 'junk');
  fs.writeFileSync(path.join(outDir, 'assets', 'random.txt'), 'junk');

  const registryFile = path.join(dir, 'releases', 'registry.json');
  const registryHashBefore = sha256File(registryFile);
  const releasesListBefore = fs.readdirSync(path.join(dir, 'releases'), { recursive: true }).sort();

  const result = await runAnnounceRelease({ root: dir, lastTag: 'v4.0.0', outDir });
  assert.equal(result.tag, 'v4.1.0');
  assert.equal(result.publish, false);
  assert.deepEqual(result.assets.map((a) => a.id), ['skill', 'panel', 'web', 'cli']);

  const files = fs.readdirSync(result.assetsDir).sort();
  assert.deepEqual(files, [
    'kcm-cli-v4.0.1.zip',
    'kcm-panel-v4.1.0.zip',
    'kcm-skill-v15.1.zip',
    'kcm-web-v4.0.2.zip',
  ], '旧残留文件被清理，只保留本次 4 个最新 zip');
  for (const asset of result.assets) {
    assert.ok(fs.existsSync(asset.filePath), `返回的 asset.filePath 必须真实存在：${asset.filePath}`);
  }

  // 面板附件与仓库/注册表包字节一致（同一 sha256）
  const panelAsset = result.assets.find((a) => a.id === 'panel');
  assert.equal(sha256File(panelAsset.filePath), sha256File(path.join(dir, 'releases', 'panel', 'kcm-panel-v4.1.0.zip')));

  assert.equal(sha256File(registryFile), registryHashBefore);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'releases'), { recursive: true }).sort(), releasesListBefore, '本地预览不修改仓库 releases 文件清单');

  const body = fs.readFileSync(result.notesFile, 'utf8');
  assert.ok(body.includes('建议优先使用 Skill'));
  assert.ok(body.includes(extractSkillPrompt(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'))));
  for (const name of files) assert.ok(body.includes(`releases/download/v4.1.0/${name}`));
  assert.ok(body.includes('releases/panel/kcm-panel-v4.1.0.zip'));
  assert.ok(body.includes('面板测试新功能条目'));
  assert.equal(body.split('Web 测试新条目').length - 1, 1, 'Web 组件与根 changelog 同版本条目不重复');
  assert.ok(body.includes('宠物测试修复条目'), '插件 changelog 汇总进正文');
  assert.ok(!body.includes('kcm-pet-v'), '正文不附带宠物 zip 附件链接');
  assert.ok(!body.includes('v4.0.1（2026-12-22）'), '不重复收录上次已公告的旧版本节');
});

test('announce 严格门禁：--last 不存在拒发、面板倒退拒发、附件哈希篡改拒发、changelog 版本超前拒发', async (t) => {
  const dir = await makeAnnounceFixture(t);
  const outBase = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-announce-guard-'));
  t.after(() => fs.rmSync(outBase, { recursive: true, force: true }));

  await assert.rejects(
    runAnnounceRelease({ root: dir, lastTag: 'v-does-not-exist', outDir: path.join(outBase, 'a') }),
    /在本地不存在/,
  );
  assert.throws(() => assertPanelAdvanced(dir, '4.0.0', 'v4.0.0'), /未升版/);
  assert.throws(() => assertPanelAdvanced(dir, '3.9.0', 'v4.0.0'), /未升版/);

  // 附件被篡改（sha 与 releases/SHA256SUMS 不一致）拒发
  const webZip = path.join(dir, 'releases', 'web', 'kcm-web-v4.0.2.zip');
  const saved = fs.readFileSync(webZip);
  fs.appendFileSync(webZip, 'tamper');
  await assert.rejects(runAnnounceRelease({ root: dir, lastTag: 'v4.0.0', outDir: path.join(outBase, 'b') }), /SHA256SUMS 不一致/);
  fs.writeFileSync(webZip, saved);

  // changelog 顶部高于 component.json（源码未日常发版）拒发
  prependSection(dir, 'components/cli/CHANGELOG.md', '## v9.9.9（2026-12-27）\n\n- 未发版条目');
  await assert.rejects(
    runAnnounceRelease({ root: dir, lastTag: 'v4.0.0', outDir: path.join(outBase, 'c') }),
    /请先运行 npm run release -- cli/,
  );
});

test('announce --publish：重号/脏工作区/HEAD 与远端不一致拒发，全部满足才上传 4 个真实 zip 且无 --clobber', async (t) => {
  const dir = await makeAnnounceFixture(t);
  const outBase = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-announce-pub-'));
  t.after(() => fs.rmSync(outBase, { recursive: true, force: true }));

  const makeRunner = ({ dirty = '', head = 'aaa111', remote = 'aaa111', remoteRelease = false } = {}) => {
    const calls = [];
    const runner = (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'gh' && args[1] === 'view') {
        if (remoteRelease) return '{"tagName":"v4.1.0"}';
        throw new Error('not found');
      }
      if (cmd === 'git' && args[0] === 'status') return dirty;
      if (cmd === 'git' && args[0] === 'rev-parse') return head;
      if (cmd === 'git' && args[0] === 'ls-remote') return `${remote}\trefs/heads/main`;
      if (cmd === 'gh' && args[1] === 'create') return 'https://github.com/bfjnbvf/kimi-code-monitor/releases/tag/v4.1.0';
      return '';
    };
    return { runner, calls };
  };

  // 远端重号
  const r1 = makeRunner({ remoteRelease: true });
  await assert.rejects(
    runAnnounceRelease({ root: dir, lastTag: 'v4.0.0', outDir: path.join(outBase, '1'), publish: true, runner: r1.runner }),
    /重号不发/,
  );
  assert.ok(!r1.calls.some(([, a]) => a[1] === 'create'));

  // 脏工作区
  const r2 = makeRunner({ dirty: 'M src/foo.js' });
  await assert.rejects(
    runAnnounceRelease({ root: dir, lastTag: 'v4.0.0', outDir: path.join(outBase, '2'), publish: true, runner: r2.runner }),
    /未提交的跟踪文件改动/,
  );

  // 本地 HEAD 未推送
  const r3 = makeRunner({ head: 'aaa111', remote: 'bbb222' });
  await assert.rejects(
    runAnnounceRelease({ root: dir, lastTag: 'v4.0.0', outDir: path.join(outBase, '3'), publish: true, runner: r3.runner }),
    /请先提交并 git push origin main/,
  );

  // 全部满足：只调一次 create、带 4 个真实存在的 zip、无 --clobber、返回结果 filePath 全部有效
  const r4 = makeRunner();
  const result = await runAnnounceRelease({ root: dir, lastTag: 'v4.0.0', outDir: path.join(outBase, '4'), publish: true, runner: r4.runner });
  const creates = r4.calls.filter(([cmd, a]) => cmd === 'gh' && a[1] === 'create');
  assert.equal(creates.length, 1);
  const args = creates[0][1];
  assert.deepEqual(args.slice(0, 2), ['release', 'create']);
  assert.equal(args[2], 'v4.1.0');
  assert.ok(!args.includes('--clobber'));
  const zips = args.slice(3, args.indexOf('--title'));
  assert.equal(zips.length, 4);
  for (const z of zips) assert.ok(fs.existsSync(z));
  for (const a of result.assets) assert.ok(fs.existsSync(a.filePath));
  assert.ok(result.publishOutput.includes('v4.1.0'));
});
