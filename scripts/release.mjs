#!/usr/bin/env node
// 统一日常发版脚本：所有目标统一使用 components/<id>/component.json 版本真源与 components/<id>/CHANGELOG.md，
// 产出统一命名 releases/<id>/kcm-<id>-v<version>.zip。panel 只产一个两用包（同时供手动 install.sh 与注册表）。
// web / cli 为手动下载目标（不进 registry.json）；panel/pet/preview/search/skill 只更新 registry 对应一项。
// 过渡期约束：绝不修改 skill/MAINTENANCE.md 桥接字段、绝不触碰未升版组件 zip 与注册表条目。
import fs from 'node:fs';
import { writeCatalogs } from './lib/catalogs.mjs';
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

function hasChangelogVersion(text, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^##[ \\t]v?${escaped}(?:[ \\t（(]|$)`, 'm').test(String(text || ''));
}

// 把组件 changelog 中 nextVersion 的原文段落放到根 CHANGELOG 顶部（去掉根里已有的同版本节，防重复与错位）
export function syncRootChangelogFromComponent(componentText, rootText, version) {
  const sectionsOf = (text) => {
    const source = String(text || '');
    const re = /^##[ \t]+([^\r\n]+)$/gm;
    const matches = [...source.matchAll(re)];
    return matches.map((m, i) => {
      const start = m.index;
      const end = i + 1 < matches.length ? matches[i + 1].index : source.length;
      const verMatch = m[1].match(/^v?(\d+(?:\.\d+)*)/);
      return { start, end, version: verMatch ? verMatch[1] : null, block: source.slice(start, end).trimEnd() };
    });
  };
  const target = sectionsOf(componentText).find((s) => s.version === version);
  if (!target) throw new Error(`同步根 CHANGELOG 失败：组件 changelog 中找不到 v${version} 条目`);
  const rootSections = sectionsOf(rootText);
  const kept = rootSections.filter((s) => s.version !== version);
  const firstStart = rootSections[0]?.start ?? String(rootText).length;
  const headPart = String(rootText).slice(0, firstStart).trimEnd();
  const rest = kept.map((s) => s.block).join('\n\n');
  return `${headPart ? `${headPart}\n\n` : ''}${target.block}\n${rest ? `\n${rest}\n` : ''}`.replace(/\n{3,}/g, '\n\n');
}

function readCurrentVersion(root, target) {
  return readJson(path.join(root, 'components', target, 'component.json')).version;
}

function changelogPath(root, target) {
  return path.join(root, 'components', target, 'CHANGELOG.md');
}

function applyVersionSource(root, target, version) {
  const componentFile = path.join(root, 'components', target, 'component.json');
  const component = readJson(componentFile);
  component.version = version;
  writeJson(componentFile, component);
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
  }
}

const ASSET_LINK_SPECS = {
  web: { dir: 'web', newPrefix: 'kcm-web-v', oldPrefixes: ['kcm-web-v', 'kimi-code-monitor-web-v'], urlDirs: ['web'] },
  cli: { dir: 'cli', newPrefix: 'kcm-cli-v', oldPrefixes: ['kcm-cli-v', 'kimi-code-monitor-cli-v'], urlDirs: ['cli'] },
  panel: { dir: 'panel', newPrefix: 'kcm-panel-v', oldPrefixes: ['kcm-panel-v', 'kimi-code-monitor-desktop-v'], urlDirs: ['panel', 'desktop'] },
};

export function replaceAssetLinks(text, kind, version) {
  const spec = ASSET_LINK_SPECS[kind];
  if (!spec) return text;
  const prefixGroup = spec.oldPrefixes.join('|');
  const newFile = `${spec.newPrefix}${version}.zip`;
  const newUrl = `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/${spec.dir}/${newFile}`;
  const urlDirs = spec.urlDirs.join('|');
  const urlRe = new RegExp(
    `https://raw\\.githubusercontent\\.com/bfjnbvf/kimi-code-monitor/main/releases/(?:${urlDirs})/(?:${prefixGroup})\\d+(?:\\.\\d+)*\\.zip`,
    'g',
  );
  const bareFileRe = new RegExp(`(?<![/\\w-])(?:${prefixGroup})\\d+(?:\\.\\d+)*\\.zip`, 'g');
  const pathRe = new RegExp(`releases/(?:${urlDirs})/(?:${prefixGroup})\\d+(?:\\.\\d+)*\\.zip`, 'g');
  return String(text)
    .replace(urlRe, newUrl)
    .replace(pathRe, `releases/${spec.dir}/${newFile}`)
    .replace(bareFileRe, newFile);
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
    for (const rel of ['docs/DESKTOP-PATCH.md', 'README.md', 'README.en.md']) {
      const file = path.join(root, rel);
      if (!fs.existsSync(file)) continue;
      fs.writeFileSync(file, replaceAssetLinks(fs.readFileSync(file, 'utf8'), 'panel', version));
      docsUpdated.push(file);
    }
  }
}

function scopeForTarget(target) {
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
    const out = path.join(workDir, 'releases', 'web', `kcm-web-v${version}.zip`);
    await packWeb({ root, build: true, outFile: out, updateChecksums: false });
    zipPaths.push(out);
    return zipPaths;
  }
  if (target === 'cli') {
    const out = path.join(workDir, 'releases', 'cli', `kcm-cli-v${version}.zip`);
    await packCliHud({ root, outFile: out, updateChecksums: false });
    zipPaths.push(out);
    return zipPaths;
  }
  if (target === 'panel') {
    // 面板只打一个两用包：install.sh 供手动补丁，component.json/adapter.mjs 供注册表技能
    const panelStage = path.join(workDir, 'panel');
    await stagePanel({ root, destination: panelStage });
    const panelZip = path.join(workDir, 'releases', 'panel', `kcm-panel-v${version}.zip`);
    fs.mkdirSync(path.dirname(panelZip), { recursive: true });
    zipDirectory(panelStage, panelZip);
    zipPaths.push(panelZip);
    return zipPaths;
  }

  const stage = path.join(workDir, target);
  let zipPath;
  if (target === 'skill') {
    const packed = await packSkill({ root, releasesDir: path.join(workDir, 'releases'), componentOnly: true, updateChecksums: false });
    zipPath = packed.componentZip;
    zipPaths.push(zipPath);
  } else if (target === 'pet') {
    await stagePet({ root, destination: stage });
    zipPath = path.join(workDir, 'releases', 'pet', `kcm-pet-v${version}.zip`);
    zipDirectory(stage, zipPath);
    zipPaths.push(zipPath);
  } else if (target === 'preview') {
    const previewArtifact = await ensurePreviewBuilt({ root });
    await stagePreview({ root, destination: stage, previewArtifact });
    zipPath = path.join(workDir, 'releases', 'preview', `kcm-preview-v${version}.zip`);
    zipDirectory(stage, zipPath);
    zipPaths.push(zipPath);
  } else if (target === 'search') {
    await stageSearch({ root, destination: stage });
    zipPath = path.join(workDir, 'releases', 'search', `kcm-search-v${version}.zip`);
    zipDirectory(stage, zipPath);
    zipPaths.push(zipPath);
  }
  return zipPaths;
}

async function verifyBuiltZips(root, target, version, zipPaths, workDir) {
  if (target === 'web') {
    const entries = readZip(fs.readFileSync(zipPaths[0]));
    const manifest = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
    const component = JSON.parse(entries.get('component.json').data.toString('utf8'));
    if (manifest.version !== version || component.version !== version) {
      throw new Error(`Web zip 内版本与目标 ${version} 不一致：manifest=${manifest.version}, component=${component.version}`);
    }
    if (!entries.get('dist/background.js')?.data.length) throw new Error('Web zip 缺少 dist/background.js');
    return;
  }
  if (target === 'cli') {
    const entries = readZip(fs.readFileSync(zipPaths[0]));
    if (!entries.get('dist/hud.cjs')?.data.length) throw new Error('CLI zip 缺少 dist/hud.cjs');
    const component = JSON.parse(entries.get('component.json').data.toString('utf8'));
    if (component.version !== version) throw new Error(`CLI zip 内 component.version=${component.version} 与目标 ${version} 不一致`);
    return;
  }
  for (const zipPath of zipPaths) {
    const checkDir = path.join(workDir, `verify-${path.basename(zipPath, '.zip')}`);
    const bytes = fs.readFileSync(zipPath);
    const manifest = await extractPackage(bytes, checkDir);
    if (manifest.version !== version) throw new Error(`${zipPath} 包内 component.json 版本与目标不一致`);
    if (target === 'panel') {
      const versionFile = path.join(checkDir, 'kcm', 'VERSION');
      if (!fs.existsSync(versionFile) || fs.readFileSync(versionFile, 'utf8').trim() !== version) {
        throw new Error(`${zipPath} 包内 kcm/VERSION 与目标 ${version} 不一致`);
      }
      if (!fs.existsSync(path.join(checkDir, 'install.sh'))) throw new Error('panel 两用 zip 缺少手动安装脚本 install.sh');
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

    // web / cli 为用户手动下载安装目标，不进注册表：只做隔离 zip 结构与版本静态预检
    if (target === 'web' || target === 'cli') {
      const checkDir = path.join(tmp, `${target}-check`);
      const entries = readZip(fs.readFileSync(zipPaths[0]));
      const component = JSON.parse(entries.get('component.json').data.toString('utf8'));
      if (component.version !== version) throw new Error(`${target} 本地预检 component.json 版本不一致`);
      if (target === 'web') {
        const manifest = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
        if (manifest.version !== version || !entries.get('dist/background.js')?.data.length) {
          throw new Error('web 本地预检 manifest 版本或 background.js 异常');
        }
      } else if (!entries.get('dist/hud.cjs')?.data.length || !entries.get('scripts/install-cli-hud.mjs')?.data.length) {
        throw new Error('cli 本地预检缺少 hud.cjs 或安装脚本');
      }
      return `${target}：手动安装目标（不进 registry），已完成 zip / component.json 版本 / 必需文件隔离静态预检`;
    }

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
    path.join(absoluteRoot, 'components', target, 'component.json'),
    changelogPath(absoluteRoot, target),
    ...['registry.json', 'skill.json', 'components.json'].map(name => path.join(absoluteRoot, 'releases', name)),
    path.join(absoluteRoot, 'releases', 'SHA256SUMS'),
    path.join(absoluteRoot, 'README.md'),
    path.join(absoluteRoot, 'README.en.md'),
    path.join(absoluteRoot, 'CHANGELOG.md'),
    path.join(absoluteRoot, 'docs', 'CLI-HUD.md'),
    path.join(absoluteRoot, 'docs', 'DESKTOP-PATCH.md'),
  ];
  if (target === 'web') textFiles.push(path.join(absoluteRoot, 'manifest.json'), path.join(absoluteRoot, 'package.json'), path.join(absoluteRoot, 'package-lock.json'));
  if (target === 'preview') textFiles.push(path.join(absoluteRoot, 'components', 'preview', 'package-lock.json'));

  const snapshot = snapshotPaths([...textFiles, ...zipPaths]);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-release-'));
  try {
    applyVersionSource(absoluteRoot, target, nextVersion);
    const changelogFile = changelogPath(absoluteRoot, target);
    const cleanNotes = notes.map((note) => String(note).trim()).filter(Boolean);
    if (!cleanNotes.length && !hasChangelogVersion(fs.readFileSync(changelogFile, 'utf8'), nextVersion)) {
      throw new Error(`${target} 未提供 --note 且 components/${target}/CHANGELOG.md 尚无 v${nextVersion} 条目，请先补充更新记录或传 --note`);
    }
    const nextChangelog = upsertChangelogEntry(fs.readFileSync(changelogFile, 'utf8'), nextVersion, notes);
    fs.writeFileSync(changelogFile, nextChangelog);
    // Web 扩展同步根 CHANGELOG.md：直接取组件 changelog 里该版本的原文节放到顶部，绝不写占位文字
    if (target === 'web') {
      const rootChangelogFile = path.join(absoluteRoot, 'CHANGELOG.md');
      fs.writeFileSync(rootChangelogFile, syncRootChangelogFromComponent(nextChangelog, fs.readFileSync(rootChangelogFile, 'utf8'), nextVersion));
    }

    const docsUpdated = [];
    updateDocsForTarget(absoluteRoot, target, nextVersion, { docsUpdated });

    const staged = await buildTargetZips(absoluteRoot, target, nextVersion, workDir);
    await verifyBuiltZips(absoluteRoot, target, nextVersion, staged, workDir);
    const builtZips = zipPaths;
    fs.mkdirSync(path.dirname(builtZips[0]), { recursive: true });
    fs.copyFileSync(staged[0], builtZips[0]);

    // web / cli 为手动下载包，不写 registry.json；其余注册表组件只更新自己那一项
    if (COMPONENT_TARGETS.includes(target)) {
      updateRegistryEntry(absoluteRoot, target, builtZips[0], nextVersion);
    }
    writeCatalogs(absoluteRoot);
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
目标：${TARGETS.join(' | ')}
  所有目标统一读 components/<id>/component.json 版本源、写 components/<id>/CHANGELOG.md、产 releases/<id>/kcm-<id>-v<版本>.zip。
  panel 只产一个两用包（手动补丁 install.sh 与注册表共用）；web / cli 为手动下载包（仅在 components.json 提供下载）。
  汇总公告 Release 请用：npm run announce -- [--publish]（编号取面板版本，重号不发）。
示例：
  npm run release -- pet --bump patch --note "修复素材列表刷新"
  npm run release -- web --bump patch --note "兼容新授权页"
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
      console.log(`已同步 components/${result.target}/CHANGELOG.md、${COMPONENT_TARGETS.includes(result.target) ? 'registry.json（仅目标项）' : 'components.json 与文档直链'} 与 releases/SHA256SUMS（仅目标目录）。未修改 skill/MAINTENANCE.md。`);
      if (result.installSummary) console.log(`本地实测：${result.installSummary}`);
        console.log('尚未执行 git 提交或 GitHub Release；确认无误后手动提交并推送 main 即可通过仓库直链生效。');
      }
    }
  } catch (error) {
    console.error(`FAIL  ${error.message}`);
    process.exitCode = 1;
  }
}
