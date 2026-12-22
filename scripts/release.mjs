#!/usr/bin/env node
// 单目标独立发版脚本：一次只升一个交付物并只更新它自己的 zip / registry 项 / 清单 / 文档链接。
// 目标：web（Chrome 扩展）、cli（CLI HUD）、panel（面板组件 + 桌面手动补丁 zip）、pet、preview、search、skill。
// 过渡期约束：绝不修改 skill/MAINTENANCE.md 桥接字段、绝不触碰未升版组件 zip 与注册表条目。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseRegistry, componentPayloadPath, extractPackage } from '../src/component-registry.mjs';
import { zipDirectory, readZip } from './lib/zip.mjs';
import { recentChangelog } from './lib/changelog.mjs';
import { stagePanel, stagePet, stagePreview, stageSearch } from './lib/component-stages.mjs';
import { ensurePreviewBuilt } from './lib/preview.mjs';
import { packSkill } from './lib/skill-package.mjs';
import { packWeb } from './pack-web.mjs';
import { packCliHud } from './pack-cli-hud.mjs';
import { buildPatch } from './build-patch.mjs';
import { sha256File, updateReleasesSha256Sums, verifyReleasesSha256Sums } from './lib/sha256sums.mjs';
import { isMainModule } from './lib/is-main.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const COMPONENT_TARGETS = ['skill', 'panel', 'pet', 'preview', 'search'];
export const TARGETS = ['web', 'cli', ...COMPONENT_TARGETS];
const VERSION_RE = /^\d+(?:\.\d+)+$/;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function localDate() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export function bumpVersion(current, bump = 'patch') {
  if (!VERSION_RE.test(String(current))) throw new Error(`当前版本号不是点分数字版本：${current}`);
  if (!['patch', 'minor', 'major'].includes(bump)) throw new Error(`--bump 仅支持 patch|minor|major：${bump}`);
  const parts = String(current).split('.').map(Number);
  if (bump === 'major') {
    parts[0] += 1;
    for (let i = 1; i < parts.length; i += 1) parts[i] = 0;
  } else if (bump === 'minor' || parts.length === 2) {
    parts[1] += 1;
    if (parts.length >= 3) parts[2] = 0;
  } else {
    parts[parts.length - 1] += 1;
  }
  return parts.join('.');
}

export function computeNextVersion(current, { bump, version, allowSame = false } = {}) {
  const next = version || (bump ? bumpVersion(current, bump) : current);
  if (!VERSION_RE.test(String(next))) throw new Error(`版本号格式无效：${next}`);
  const comparison = compareVersions(next, current);
  if (comparison < 0 || (comparison === 0 && !allowSame)) {
    throw new Error(`新版本必须大于当前版本 ${current}（收到 ${next}）；确认重发未正式发布的同版本请显式加 --allow-same`);
  }
  return next;
}

export function upsertChangelogEntry(text, version, notes = [], date = localDate()) {
  const source = String(text || '');
  const cleanNotes = notes.map((note) => String(note).trim()).filter(Boolean);
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingPattern = new RegExp(`^## v?${escaped}(?:\\s|[（(]).*$`, 'm');
  const match = headingPattern.exec(source);

  if (match) {
    if (!cleanNotes.length) return source;
    const afterHeading = match.index + match[0].length;
    const rest = source.slice(afterHeading);
    const nextHeading = rest.search(/^## /m);
    const sectionBody = nextHeading >= 0 ? rest.slice(0, nextHeading) : rest;
    const tail = nextHeading >= 0 ? rest.slice(nextHeading) : '';
    const bullets = cleanNotes.map((note) => `- ${note}`).join('\n');
    const body = sectionBody.trim();
    const merged = body ? `${body}\n\n${bullets}` : bullets;
    const suffix = tail ? `${tail.trimEnd()}\n` : '\n';
    return `${source.slice(0, afterHeading)}\n\n${merged}\n\n${suffix}`.replace(/\n{3,}(?=\s*$)/g, '\n\n');
  }

  const bullets = cleanNotes.length ? cleanNotes.map((note) => `- ${note}`).join('\n') : '- 版本更新。';
  const block = `## v${version}（${date}）\n\n${bullets}`;
  const firstHeading = source.search(/^## /m);
  if (firstHeading >= 0) {
    const head = source.slice(0, firstHeading).trimEnd();
    return `${head}\n\n${block}\n\n${source.slice(firstHeading).trimStart()}`;
  }
  const head = source.trimEnd();
  return `${head ? `${head}\n\n` : ''}${block}\n`;
}

function readCurrentVersion(root, target) {
  if (target === 'web') return readJson(path.join(root, 'manifest.json')).version;
  if (target === 'cli') return readJson(path.join(root, 'src', 'cli-hud', 'version.json')).version;
  return readJson(path.join(root, 'components', target, 'component.json')).version;
}

function changelogPath(root, target) {
  if (target === 'web') return path.join(root, 'CHANGELOG.md');
  if (target === 'cli') return path.join(root, 'src', 'cli-hud', 'CHANGELOG.md');
  return path.join(root, 'components', target, 'CHANGELOG.md');
}

function applyVersionSource(root, target, version) {
  if (target === 'web') {
    const manifestFile = path.join(root, 'manifest.json');
    const manifest = readJson(manifestFile);
    manifest.version = version;
    writeJson(manifestFile, manifest);

    for (const name of ['package.json', 'package-lock.json']) {
      const file = path.join(root, name);
      const data = readJson(file);
      data.version = version;
      if (name === 'package-lock.json' && data.packages?.['']) data.packages[''].version = version;
      writeJson(file, data);
    }
    return;
  }
  if (target === 'cli') {
    writeJson(path.join(root, 'src', 'cli-hud', 'version.json'), { version });
    return;
  }
  const componentFile = path.join(root, 'components', target, 'component.json');
  const component = readJson(componentFile);
  component.version = version;
  writeJson(componentFile, component);
}

function replaceAssetLinks(text, kind, version) {
  const filePrefix = `kimi-code-monitor-${kind}-v`;
  const newFile = `${filePrefix}${version}.zip`;
  const newUrl = `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/${kind}/${newFile}`;
  const escapedPrefix = filePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const urlRe = new RegExp(`https://raw\\.githubusercontent\\.com/bfjnbvf/kimi-code-monitor/main/releases/${kind}/${escapedPrefix}\\d+\\.\\d+\\.\\d+\\.zip`, 'g');
  const fileRe = new RegExp(`${escapedPrefix}\\d+\\.\\d+\\.\\d+\\.zip`, 'g');
  return String(text).replace(urlRe, newUrl).replace(fileRe, newFile);
}

function updateDocsForTarget(root, target, version, { docsUpdated } = {}) {
  if (target === 'web' || target === 'cli') {
    for (const rel of ['README.md', 'README.en.md']) {
      const file = path.join(root, rel);
      if (!fs.existsSync(file)) continue;
      fs.writeFileSync(file, replaceAssetLinks(fs.readFileSync(file, 'utf8'), target, version));
      docsUpdated.push(file);
    }
    if (target === 'cli') {
      const cliDoc = path.join(root, 'docs', 'CLI-HUD.md');
      fs.writeFileSync(cliDoc, replaceAssetLinks(fs.readFileSync(cliDoc, 'utf8'), 'cli', version));
      docsUpdated.push(cliDoc);
    }
  } else if (target === 'panel') {
    const desktopDoc = path.join(root, 'docs', 'DESKTOP-PATCH.md');
    fs.writeFileSync(desktopDoc, replaceAssetLinks(fs.readFileSync(desktopDoc, 'utf8'), 'desktop', version));
    docsUpdated.push(desktopDoc);
  }
}

function scopeForTarget(target) {
  if (target === 'web') return ['releases/web/'];
  if (target === 'cli') return ['releases/cli/'];
  if (target === 'panel') return ['releases/panel/', 'releases/desktop/'];
  return [`releases/${target}/`];
}

function updateRegistryEntry(root, target, zipPath, version) {
  const registryFile = path.join(root, 'releases', 'registry.json');
  const registry = readJson(registryFile);
  if (!registry.components || typeof registry.components !== 'object') throw new Error('registry.json 缺少 components');
  const relativeZip = path.relative(root, zipPath).split(path.sep).join('/');
  const component = readJson(path.join(root, 'components', target, 'component.json'));
  const entry = {
    version,
    url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/${relativeZip}`,
    sha256: sha256File(zipPath),
    changelog: recentChangelog(fs.readFileSync(path.join(root, 'components', target, 'CHANGELOG.md'), 'utf8')),
  };
  if (Array.isArray(component.requires) && component.requires.length) entry.requires = [...component.requires];
  registry.components[target] = entry;
  const text = `${JSON.stringify(registry, null, 2)}\n`;
  parseRegistry(text);
  fs.writeFileSync(registryFile, text);

  for (const [id, item] of Object.entries(registry.components)) {
    const actualZip = path.join(root, componentPayloadPath(item.url));
    if (!fs.existsSync(actualZip) || sha256File(actualZip) !== item.sha256) {
      throw new Error(`更新注册表后组件 ${id} 的 zip 与 sha256 不一致`);
    }
  }
}

async function buildTargetZips(root, target, version, workDir) {
  const zipPaths = [];
  if (target === 'web') {
    const out = path.join(root, 'releases', 'web', `kimi-code-monitor-web-v${version}.zip`);
    await packWeb({ root, build: true, outFile: out, updateChecksums: false });
    zipPaths.push(out);
    return zipPaths;
  }
  if (target === 'cli') {
    const out = path.join(root, 'releases', 'cli', `kimi-code-monitor-cli-v${version}.zip`);
    await packCliHud({ root, outFile: out, updateChecksums: false });
    zipPaths.push(out);
    return zipPaths;
  }
  if (target === 'panel') {
    const panelStage = path.join(workDir, 'panel');
    await stagePanel({ root, destination: panelStage });
    const panelZip = path.join(root, 'releases', 'panel', `kcm-panel-v${version}.zip`);
    fs.mkdirSync(path.dirname(panelZip), { recursive: true });
    zipDirectory(panelStage, panelZip);
    const desktopZip = path.join(root, 'releases', 'desktop', `kimi-code-monitor-desktop-v${version}.zip`);
    await buildPatch({ root, outFile: desktopZip, updateChecksums: false });
    zipPaths.push(panelZip, desktopZip);
    return zipPaths;
  }

  const stage = path.join(workDir, target);
  let zipPath;
  if (target === 'skill') {
    const packed = await packSkill({ root, componentOnly: true, updateChecksums: false });
    zipPath = packed.componentZip;
    zipPaths.push(zipPath);
  } else if (target === 'pet') {
    await stagePet({ root, destination: stage });
    zipPath = path.join(root, 'releases', 'pet', `kcm-pet-v${version}.zip`);
    zipDirectory(stage, zipPath);
    zipPaths.push(zipPath);
  } else if (target === 'preview') {
    const previewArtifact = await ensurePreviewBuilt({ root });
    await stagePreview({ root, destination: stage, previewArtifact });
    zipPath = path.join(root, 'releases', 'preview', `kcm-preview-v${version}.zip`);
    zipDirectory(stage, zipPath);
    zipPaths.push(zipPath);
  } else if (target === 'search') {
    await stageSearch({ root, destination: stage });
    zipPath = path.join(root, 'releases', 'search', `kcm-search-v${version}.zip`);
    zipDirectory(stage, zipPath);
    zipPaths.push(zipPath);
  }
  return zipPaths;
}

async function verifyBuiltZips(root, target, version, zipPaths, workDir) {
  if (target === 'web') {
    const entries = readZip(fs.readFileSync(zipPaths[0]));
    const manifest = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
    if (manifest.version !== version) throw new Error(`Web zip 内 manifest.version=${manifest.version} 与目标 ${version} 不一致`);
    if (!entries.get('dist/background.js')?.data.length) throw new Error('Web zip 缺少 dist/background.js');
    return;
  }
  if (target === 'cli') {
    const entries = readZip(fs.readFileSync(zipPaths[0]));
    if (!entries.get('dist/hud.cjs')?.data.length) throw new Error('CLI zip 缺少 dist/hud.cjs');
    return;
  }
  for (const [index, zipPath] of zipPaths.entries()) {
    if (target === 'panel' && index > 0) {
      // 桌面手动补丁 zip 与 panel 共享载荷但不含 component.json（非 kcmctl 组件包）
      const entries = readZip(fs.readFileSync(zipPath));
      if (entries.get('kcm/VERSION')?.data.toString('utf8').trim() !== version) {
        throw new Error(`${zipPath} 包内 kcm/VERSION 与目标 ${version} 不一致`);
      }
      continue;
    }
    const checkDir = path.join(workDir, `verify-${path.basename(zipPath, '.zip')}`);
    const bytes = fs.readFileSync(zipPath);
    const manifest = await extractPackage(bytes, checkDir);
    if (manifest.version !== version) throw new Error(`${zipPath} 包内 component.json 版本与目标不一致`);
    if (target === 'panel') {
      const versionFile = path.join(checkDir, 'kcm', 'VERSION');
      if (!fs.existsSync(versionFile) || fs.readFileSync(versionFile, 'utf8').trim() !== version) {
        throw new Error(`${zipPath} 包内 kcm/VERSION 与目标 ${version} 不一致`);
      }
    }
  }
}

function installedAction(homeDir, id) {
  const file = path.join(homeDir, 'kcm', 'installed.json');
  if (!fs.existsSync(file)) return 'install';
  const installed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const record = installed?.components?.[id];
  return record && record.status !== 'declined' ? 'update' : 'install';
}

function runNodeScript(script, args, env, cwd) {
  try {
    return execFileSync(process.execPath, [script, ...args], {
      env,
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 180_000,
    });
  } catch (error) {
    const detail = [error.stdout, error.stderr].filter(Boolean).map((part) => String(part).trim()).filter(Boolean).join('\n');
    throw new Error(`--install-local 执行失败：${script} ${args.join(' ')}\n${detail || error.message}`);
  }
}

export async function verifyLocalInstall({ root, target, zipPaths, version }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-install-local-'));
  try {
    const fakeApp = path.join(tmp, 'Kimi Code.app', 'Contents', 'Resources', 'desktop-dist');
    fs.mkdirSync(fakeApp, { recursive: true });
    fs.writeFileSync(path.join(fakeApp, 'index.html'), '<html><head></head><body></body></html>\n');

    const kimiHome = path.join(tmp, 'kimi-home');
    const env = { ...process.env };
    for (const key of ['KCM_COMPONENTS_SRC', 'KIMI_CODE_APP_DIR', 'KCM_NO_MIGRATE', 'ELECTRON_RUN_AS_NODE']) delete env[key];
    Object.assign(env, {
      KCM_REGISTRY_FILE: path.join(root, 'releases', 'registry.json'),
      KCM_PACKAGE_ROOT: root,
      KIMI_CODE_HOME: kimiHome,
      HOME: path.join(tmp, 'home'),
      USERPROFILE: path.join(tmp, 'home'),
      LOCALAPPDATA: path.join(tmp, 'local-appdata'),
    });

    if (target === 'search') {
      const checkDir = path.join(tmp, 'search-check');
      const manifest = await extractPackage(fs.readFileSync(zipPaths[0]), checkDir);
      if (manifest.version !== version) throw new Error('search 本地预检版本不一致');
      for (const required of [manifest.adapter.entry, 'install.py', 'service.py']) {
        if (!fs.existsSync(path.join(checkDir, required))) throw new Error(`search 包缺少文件：${required}`);
      }
      return 'search：已完成 zip / 版本 / 必需文件静态预检（实装依赖运行中的客户端且会启动本地服务，未在隔离环境自动拉起）';
    }

    if (target === 'skill') {
      const skillDir = path.join(tmp, 'skill-pkg');
      await extractPackage(fs.readFileSync(zipPaths[0]), skillDir);
      const script = path.join(skillDir, 'scripts', 'kcmctl.mjs');
      if (!fs.existsSync(script)) throw new Error('skill zip 内缺少 scripts/kcmctl.mjs');
      runNodeScript(script, ['update', 'skill', '--app', fakeApp, '--json'], env, tmp);
    } else {
      const script = path.join(root, 'skill', 'scripts', 'kcmctl.mjs');
      if (target === 'pet') {
        const panelAction = installedAction(kimiHome, 'panel');
        runNodeScript(script, [panelAction, 'panel', '--app', fakeApp, '--json'], env, tmp);
      }
      const action = installedAction(kimiHome, target);
      runNodeScript(script, [action, target, '--app', fakeApp, '--json'], env, tmp);
    }

    const installedFile = path.join(kimiHome, 'kcm', 'installed.json');
    const installed = readJson(installedFile);
    if (installed.components?.[target]?.version !== version) {
      throw new Error(`本地安装后 installed.json 版本为 ${installed.components?.[target]?.version}，预期 ${version}`);
    }
    return `${target}：已在隔离临时目录完成 ${target === 'skill' ? 'update' : 'install/update'} 实测并核对 installed.json 版本 ${version}`;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

function snapshotPaths(paths) {
  const map = new Map();
  for (const file of paths) {
    if (!map.has(file)) map.set(file, fs.existsSync(file) ? fs.readFileSync(file) : null);
  }
  return map;
}

function restoreSnapshot(map) {
  for (const [file, content] of map) {
    if (content === null) fs.rmSync(file, { force: true });
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }
}

export async function runRelease({
  root = DEFAULT_ROOT,
  target,
  bump,
  version,
  notes = [],
  allowSame = false,
  installLocal = false,
  dryRun = false,
} = {}) {
  const absoluteRoot = path.resolve(root);
  if (!TARGETS.includes(target)) throw new Error(`未知发版目标：${target}（支持 ${TARGETS.join(', ')}）`);
  const currentVersion = readCurrentVersion(absoluteRoot, target);
  const nextVersion = computeNextVersion(currentVersion, { bump, version, allowSame });
  const zipPaths = plannedZipPaths(absoluteRoot, target, nextVersion);

  if (dryRun) {
    return { target, currentVersion, version: nextVersion, zipPaths, dryRun: true };
  }

  const textFiles = [
    changelogPath(absoluteRoot, target),
    path.join(absoluteRoot, 'releases', 'registry.json'),
    path.join(absoluteRoot, 'releases', 'SHA256SUMS'),
    path.join(absoluteRoot, 'README.md'),
    path.join(absoluteRoot, 'README.en.md'),
    path.join(absoluteRoot, 'docs', 'CLI-HUD.md'),
    path.join(absoluteRoot, 'docs', 'DESKTOP-PATCH.md'),
  ];
  if (target === 'web') textFiles.push(path.join(absoluteRoot, 'manifest.json'), path.join(absoluteRoot, 'package.json'), path.join(absoluteRoot, 'package-lock.json'));
  else if (target === 'cli') textFiles.push(path.join(absoluteRoot, 'src', 'cli-hud', 'version.json'));
  else textFiles.push(path.join(absoluteRoot, 'components', target, 'component.json'));

  const snapshot = snapshotPaths([...textFiles, ...zipPaths]);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-release-'));
  try {
    applyVersionSource(absoluteRoot, target, nextVersion);
    const changelogFile = changelogPath(absoluteRoot, target);
    const nextChangelog = upsertChangelogEntry(fs.readFileSync(changelogFile, 'utf8'), nextVersion, notes);
    fs.writeFileSync(changelogFile, nextChangelog);

    const docsUpdated = [];
    updateDocsForTarget(absoluteRoot, target, nextVersion, { docsUpdated });

    const builtZips = await buildTargetZips(absoluteRoot, target, nextVersion, workDir);
    await verifyBuiltZips(absoluteRoot, target, nextVersion, builtZips, workDir);

    if (COMPONENT_TARGETS.includes(target)) {
      updateRegistryEntry(absoluteRoot, target, builtZips[0], nextVersion);
    }
    updateReleasesSha256Sums({ root: absoluteRoot, scope: scopeForTarget(target) });
    verifyReleasesSha256Sums({ root: absoluteRoot });

    let installSummary = null;
    if (installLocal) {
      installSummary = await verifyLocalInstall({ root: absoluteRoot, target, zipPaths: builtZips, version: nextVersion });
    }

    return { target, currentVersion, version: nextVersion, zipPaths: builtZips, installSummary };
  } catch (error) {
    restoreSnapshot(snapshot);
    throw error;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function plannedZipPaths(root, target, version) {
  if (target === 'web') return [path.join(root, 'releases', 'web', `kimi-code-monitor-web-v${version}.zip`)];
  if (target === 'cli') return [path.join(root, 'releases', 'cli', `kimi-code-monitor-cli-v${version}.zip`)];
  if (target === 'panel') {
    return [
      path.join(root, 'releases', 'panel', `kcm-panel-v${version}.zip`),
      path.join(root, 'releases', 'desktop', `kimi-code-monitor-desktop-v${version}.zip`),
    ];
  }
  return [path.join(root, 'releases', target, `kcm-${target}-v${version}.zip`)];
}

export function parseArgs(argv) {
  const options = { notes: [], allowSame: false, installLocal: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      if (options.target) throw new Error(`多余的位置参数：${arg}`);
      options.target = arg;
    } else if (arg === '--bump') options.bump = argv[++i];
    else if (arg.startsWith('--bump=')) options.bump = arg.slice('--bump='.length);
    else if (arg === '--version') options.version = argv[++i];
    else if (arg.startsWith('--version=')) options.version = arg.slice('--version='.length);
    else if (arg === '--note') {
      const note = argv[++i];
      if (!note) throw new Error('--note 缺少文本');
      options.notes.push(note);
    } else if (arg.startsWith('--note=')) options.notes.push(arg.slice('--note='.length));
    else if (arg === '--allow-same') options.allowSame = true;
    else if (arg === '--install-local') options.installLocal = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`用法：npm run release -- <target> [--bump patch|minor|major | --version x.y.z] [--note 文本]... [--allow-same] [--install-local] [--dry-run]
目标：${TARGETS.join(' | ')}（panel 会同时产出对应版本的桌面手动补丁 zip）
示例：
  npm run release -- pet --bump patch --note "修复素材列表刷新"
  npm run release -- web --version 4.0.1 --allow-same --note "兼容官方授权页新域名"
  npm run release -- panel --bump patch --note "..." --install-local`);
}

if (isMainModule(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help || !options.target) {
      printHelp();
      process.exitCode = options.help ? 0 : 1;
    } else {
      const result = await runRelease(options);
      console.log(`已准备 ${result.target} 独立发行：${result.currentVersion} -> ${result.version}`);
      if (result.dryRun) {
        for (const file of result.zipPaths) console.log(`  [计划输出] ${path.relative(process.cwd(), file)}`);
        console.log('dry-run：未写入或修改任何文件。');
      } else {
      for (const file of result.zipPaths) console.log(`  ${path.relative(process.cwd(), file)}`);
      console.log('已同步对应 CHANGELOG、registry.json（仅目标组件）与 releases/SHA256SUMS（仅目标目录）。未修改 skill/MAINTENANCE.md。');
      if (result.installSummary) console.log(`本地实测：${result.installSummary}`);
        console.log('尚未执行 git 提交或 GitHub Release；确认无误后手动提交并推送 main 即可通过仓库直链生效。');
      }
    }
  } catch (error) {
    console.error(`FAIL  ${error.message}`);
    process.exitCode = 1;
  }
}
