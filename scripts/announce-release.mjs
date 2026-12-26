#!/usr/bin/env node
// 汇总公告 Release 脚本：
// - 编号固定为 v<面板 panel 版本>：只有面板版本严格大于上次 Release、且本地与远端均无同名标签时才发；重号直接拒发。
// - 附件固定为仓库 releases/ 中当前已发版的 4 个最新包（skill、panel、web、cli），逐一核对包内版本、哈希清单，
//   且 skill/panel 与 registry.json 的 sha256 一致（保证附件与 Skill 下载到的包字节一致）；插件包不进附件。
// - 正文优先推荐 Skill 更新并附 README 里的 Skill 提示词，随后是手动安装说明/链接，最后是自上次 Release 以来各组件新增 changelog 汇总。
// 默认只本地生成预览；只有显式传 --publish 才在严格校验工作区干净且本地 HEAD == 远端 origin/main 后调用 gh release create。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareVersions, componentPayloadPath } from '../src/component-registry.mjs';
import { readZip } from './lib/zip.mjs';
import { parseSha256Sums, sha256File } from './lib/sha256sums.mjs';
import { isMainModule } from './lib/is-main.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_RAW_BASE = 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main';
const GITHUB_RELEASE_DOWNLOAD_BASE = 'https://github.com/bfjnbvf/kimi-code-monitor/releases/download';

export function releaseTagForPanelVersion(panelVersion) {
  const version = String(panelVersion || '').trim();
  if (!/^\d+(?:\.\d+)+$/.test(version)) throw new Error(`面板版本号格式无效：${panelVersion}`);
  return `v${version}`;
}

export function extractSkillPrompt(readmeText) {
  const source = String(readmeText || '');
  const preferred = source.match(/将以下文字发给桌面客户端中的 Kimi[^`]*?```(?:text)?\s*\n([\s\S]*?)\n```/);
  if (preferred) return preferred[1].trim();
  const fallback = [...source.matchAll(/```(?:text)?\s*\n([\s\S]*?)\n```/g)]
    .map((m) => m[1].trim())
    .find((block) => block.includes('SKILL-INSTALL.md') || block.includes('kimi-code-monitor'));
  if (!fallback) throw new Error('未能在 README.md 中找到 Skill 安装提示词文本块');
  return fallback;
}

function headingVersion(heading) {
  const match = String(heading).match(/^v?(\d+(?:\.\d+)*)/);
  return match ? match[1] : null;
}

// 把 markdown 按 ## 二级标题切分成 { heading, version, body }（\s 换成 [ \t] 防跨行吞字）
export function splitChangelogSections(text) {
  const source = String(text || '');
  const re = /^##[ \t]+([^\r\n]+?)[ \t]*$/gm;
  const matches = [...source.matchAll(re)];
  const sections = [];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : source.length;
    const rawHeading = matches[i][1].trim();
    if (!/^v?\d/.test(rawHeading)) continue;
    const heading = rawHeading.startsWith('v') ? rawHeading : `v${rawHeading}`;
    sections.push({ heading, version: headingVersion(heading), body: source.slice(start, end).trim() });
  }
  return sections;
}

export function collectNewChangelogSections(currentText, previousText) {
  // 以纯版本号为 key：上次 Release 已公告过的版本节不重复收，日期括号微调不算新版本
  const previousVersions = new Set(splitChangelogSections(previousText).map((s) => s.version).filter(Boolean));
  const seenVersions = new Set();
  const result = [];
  for (const section of splitChangelogSections(currentText)) {
    if (!section.version || seenVersions.has(section.version)) continue;
    seenVersions.add(section.version);
    if (!previousVersions.has(section.version)) result.push(section);
  }
  return result;
}

function runCapture(command, args, { cwd, allowFail = false } = {}) {
  try {
    return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
  } catch (error) {
    if (allowFail) return null;
    const detail = String(error.stderr || error.stdout || error.message || '').trim();
    throw new Error(`${command} ${args.join(' ')} 执行失败：${detail}`);
  }
}

export function localTagExists(root, tag) {
  return runCapture('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { cwd: root, allowFail: true }) !== null;
}

function localCommitExists(root, ref) {
  return runCapture('git', ['rev-parse', '-q', '--verify', `${ref}^{commit}`], { cwd: root, allowFail: true }) !== null;
}

export function findPreviousReleaseTag(root, candidateTag) {
  const output = runCapture('git', ['tag', '--list', 'v*', '--sort=-creatordate'], { cwd: root, allowFail: true }) || '';
  return output.split('\n').map((line) => line.trim())
    .filter((name) => /^v\d+(?:\.\d+)*$/.test(name) && name !== candidateTag)[0] || null;
}

function gitFileAtTag(root, tag, relativePath) {
  return runCapture('git', ['show', `${tag}:${relativePath}`], { cwd: root, allowFail: true });
}

// 新组件 changelog 在旧 tag 不存在时回退到旧路径（web → 根 CHANGELOG.md，cli → src/cli-hud/CHANGELOG.md）
export function readPreviousChangelog(root, tag, relativePath) {
  if (!tag) return '';
  const primary = gitFileAtTag(root, tag, relativePath);
  if (primary !== null) return primary;
  if (relativePath === 'components/web/CHANGELOG.md') return gitFileAtTag(root, tag, 'CHANGELOG.md') || '';
  if (relativePath === 'components/cli/CHANGELOG.md') return gitFileAtTag(root, tag, 'src/cli-hud/CHANGELOG.md') || '';
  return '';
}

export function assertPanelAdvanced(root, panelVersion, previousTag) {
  if (!previousTag) return;
  const raw = gitFileAtTag(root, previousTag, 'components/panel/component.json');
  if (raw === null) throw new Error(`无法读取上次标签 ${previousTag} 的面板版本文件 components/panel/component.json，请确认标签已存在`);
  let previousVersion;
  try {
    previousVersion = JSON.parse(raw).version;
  } catch {
    throw new Error(`上次标签 ${previousTag} 的 component.json 不是有效 JSON`);
  }
  if (compareVersions(panelVersion, previousVersion) <= 0) {
    throw new Error(`面板自上次 Release ${previousTag} 以来未升版（当前 ${panelVersion}，上次 ${previousVersion}），按规则不发 Release`);
  }
}

export function remoteReleaseExists(root, tag) {
  // 不用 allowFail：git ls-remote 非零退出（断网/鉴权失败）必须抛错拒发，不能当成“远端无此 tag”
  const remoteTag = runCapture('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], { cwd: root });
  return Boolean(remoteTag);
}

function readZipComponent(filePath) {
  const entries = readZip(fs.readFileSync(filePath));
  const componentKey = [...entries.keys()]
    .filter((name) => name === 'component.json' || name.endsWith('/component.json'))
    .sort((a, b) => a.length - b.length)[0];
  if (!componentKey) throw new Error(`zip 缺少 component.json：${filePath}`);
  return { entries, manifest: JSON.parse(entries.get(componentKey).data.toString('utf8')) };
}

const ASSET_SPECS = [
  { id: 'skill', label: '管理技能（Skill 安装包，供手动解压）', manualNote: '一般不需要手动装技能（用上方提示词即可）；手动安装见 docs/SKILL-INSTALL.md', inRegistry: true, repoLink: true },
  { id: 'panel', label: '桌面程序（用量监控面板 + 桌面补丁两用包）', manualNote: '手动补丁：解压后运行 `bash install.sh`（Windows 运行 `install.cmd`）', inRegistry: true, repoLink: true },
  { id: 'web', label: 'Web 浏览器扩展（Chrome / Edge）', manualNote: '解压后在 `chrome://extensions` 开启开发者模式并加载解压目录', inRegistry: false, repoLink: false },
  { id: 'cli', label: 'CLI 终端速度条（CLI HUD）', manualNote: '解压后运行 `node scripts/install-cli-hud.mjs --width 120`', inRegistry: false, repoLink: false },
];

export function collectReleaseAssets(root) {
  const absoluteRoot = path.resolve(root);
  const registry = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'releases', 'registry.json'), 'utf8'));
  const sums = parseSha256Sums(fs.readFileSync(path.join(absoluteRoot, 'releases', 'SHA256SUMS'), 'utf8'));

  const assets = [];
  for (const spec of ASSET_SPECS) {
    const version = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'components', spec.id, 'component.json'), 'utf8')).version;
    const changelogFile = path.join(absoluteRoot, 'components', spec.id, 'CHANGELOG.md');
    const topSection = fs.existsSync(changelogFile) ? splitChangelogSections(fs.readFileSync(changelogFile, 'utf8'))[0] : null;
    if (topSection?.version && compareVersions(topSection.version, version) > 0) {
      throw new Error(`${spec.id} 的 CHANGELOG 顶部版本 v${topSection.version} 高于 component.json 版本 ${version}（源码尚未日常发版）。请先运行 npm run release -- ${spec.id} 完成日常发版再发公告 Release`);
    }

    const relativeZip = `releases/${spec.id}/kcm-${spec.id}-v${version}.zip`;
    const filePath = path.join(absoluteRoot, relativeZip);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`缺少当前版本的入库包 ${relativeZip}，请先运行 npm run release -- ${spec.id} 生成并提交该包`);
    }
    const hash = sha256File(filePath);
    const listedHash = sums.get(relativeZip);
    if (listedHash !== hash) {
      throw new Error(`包 ${relativeZip} 的 sha256 与 releases/SHA256SUMS 不一致（或清单缺该项），请先完成日常发版并校验仓库货架`);
    }

    const { entries, manifest } = readZipComponent(filePath);
    if (manifest.version !== version) {
      throw new Error(`${relativeZip} 包内 component.json 版本 ${manifest.version} 与 component.json 真源 ${version} 不一致`);
    }
    if (spec.id === 'web') {
      const wm = JSON.parse(entries.get('manifest.json').data.toString('utf8'));
      if (wm.version !== version) throw new Error(`${relativeZip} 包内 manifest.version 与 Web 版本不一致`);
    }
    if (spec.id === 'panel') {
      if (!entries.get('install.sh') || entries.get('kcm/VERSION')?.data.toString('utf8').trim() !== version) {
        throw new Error(`${relativeZip} 面板两用包缺少 install.sh 或 kcm/VERSION 不匹配`);
      }
    }

    if (spec.inRegistry) {
      const regEntry = registry.components?.[spec.id];
      if (!regEntry || regEntry.version !== version || regEntry.sha256 !== hash) {
        throw new Error(`${spec.id} 的入库 zip 与 registry.json 条目（version/sha256）不一致，请先完成日常发版`);
      }
      if (componentPayloadPath(regEntry.url) !== relativeZip) {
        throw new Error(`registry.json 中 ${spec.id}.url 指向的 zip 路径 ${componentPayloadPath(regEntry.url)} 与预期 ${relativeZip} 不一致`);
      }
    }

    assets.push({
      id: spec.id,
      label: spec.label,
      version,
      fileName: path.basename(filePath),
      filePath,
      repoZip: relativeZip,
      repoLink: spec.repoLink,
      manualNote: spec.manualNote,
    });
  }
  return assets;
}

const CHANGELOG_GROUPS = [
  { title: '桌面面板 / 桌面程序', files: [{ label: '面板（panel）', file: 'components/panel/CHANGELOG.md' }] },
  { title: 'Web 浏览器扩展', files: [{ label: 'Web 扩展（web）', file: 'components/web/CHANGELOG.md' }] },
  { title: 'CLI 终端速度条', files: [{ label: 'CLI HUD（cli）', file: 'components/cli/CHANGELOG.md' }] },
  { title: '技能与内部组件', files: [
    { label: '管理技能（skill）', file: 'components/skill/CHANGELOG.md' },
    { label: '桌面宠物（pet）', file: 'components/pet/CHANGELOG.md' },
    { label: '文件预览（preview）', file: 'components/preview/CHANGELOG.md' },
    { label: '全文搜索（search）', file: 'components/search/CHANGELOG.md' },
  ] },
];

export function buildChangelogSummary({ root, previousTag }) {
  const absoluteRoot = path.resolve(root);
  const parts = [];
  let totalCount = 0;

  for (const group of CHANGELOG_GROUPS) {
    const groupBlocks = [];
    const groupSeenVersions = new Set();
    for (const item of group.files) {
      const filePath = path.join(absoluteRoot, item.file);
      if (!fs.existsSync(filePath)) continue;
      const currentText = fs.readFileSync(filePath, 'utf8');
      const prevText = readPreviousChangelog(absoluteRoot, previousTag, item.file);
      const seen = group.files.length === 1 ? groupSeenVersions : new Set();
      for (const section of collectNewChangelogSections(currentText, prevText)) {
        if (seen.has(section.version)) continue;
        seen.add(section.version);
        const label = item.label.replace(/（[^）]*）$/, '');
        const prefix = group.files.length > 1 && item.file.endsWith('/CHANGELOG.md') && group.title === '技能与内部组件' ? `${label} ` : '';
        groupBlocks.push(`#### ${prefix}${section.heading}\n\n${section.body}`);
        totalCount += 1;
      }
    }
    // Web 根 CHANGELOG 兜底补漏：只补组件 changelog 里没覆盖到的版本节（按纯版本号判重）
    if (group.title === 'Web 浏览器扩展') {
      const rootChangelogFile = path.join(absoluteRoot, 'CHANGELOG.md');
      if (fs.existsSync(rootChangelogFile) && previousTag) {
        const prevRoot = gitFileAtTag(absoluteRoot, previousTag, 'CHANGELOG.md') || '';
        for (const section of collectNewChangelogSections(fs.readFileSync(rootChangelogFile, 'utf8'), prevRoot)) {
          if (groupSeenVersions.has(section.version)) continue;
          groupSeenVersions.add(section.version);
          groupBlocks.push(`#### ${section.heading}\n\n${section.body}`);
          totalCount += 1;
        }
      }
    }
    if (groupBlocks.length) parts.push(`### ${group.title}\n\n${groupBlocks.join('\n\n')}`);
    else parts.push(`### ${group.title}\n\n本阶段无新增条目（Release 附件仍附当前最新版本包）。`);
  }
  return { markdown: parts.join('\n\n'), totalCount };
}

export function buildReleaseBody({ tag, panelVersion, previousTag, assets, skillPrompt, summaryMarkdown }) {
  const assetLinks = (asset) => `${GITHUB_RELEASE_DOWNLOAD_BASE}/${tag}/${asset.fileName}`;
  const repoLinks = (asset) => `${REPO_RAW_BASE}/${asset.repoZip}`;
  const manualItems = assets.map((asset) => [
    `- **${asset.label}**：版本 \`${asset.version}\`，文件 \`${asset.fileName}\``,
    `  - 下载：[Release 附件](${assetLinks(asset)})${asset.repoLink ? ` ｜ [仓库直链](${repoLinks(asset)})` : ''}`,
    `  - 说明：${asset.manualNote}`,
  ].join('\n')).join('\n');

  return [
    '> **建议优先使用 Skill（管理技能）一键安装与更新**：技能会自动处理版本核对、安装/升级、按需插件与后续维护。',
    `> 本 Release（\`${tag}\`，面板版本 \`${panelVersion}\`）同时附上了当前最新版的 **技能、面板/桌面程序、Web 扩展、CLI 终端条** 四个安装包（未更新的组件也附最新版）；宠物、文件预览、全文搜索等按需插件不放在本页附件里，可在装好 Skill 后按需安装。`,
    '',
    '## 1. 推荐使用 Skill 安装与更新',
    '',
    '将下面这段话直接复制发给 **Kimi Code 桌面客户端中的 Kimi**：',
    '',
    '```text',
    skillPrompt,
    '```',
    '',
    '## 2. 手动下载安装包（不用 Skill 时备用）',
    '',
    '> 也可以直接用本页底部 Assets 附件区里的 4 个同名 zip 文件。',
    '',
    manualItems,
    '',
    `## 3. 更新内容汇总（自${previousTag ? `上个版本 ${previousTag}` : '历史起始'} 以来）`,
    '',
    summaryMarkdown,
    '',
    '> 注：本页底部的 `Source code` 是仓库源码快照，不是上述安装包。',
    '',
  ].join('\n');
}

export async function runAnnounceRelease({
  root = DEFAULT_ROOT,
  lastTag = null,
  outDir,
  publish = false,
  runner = null,
} = {}) {
  const absoluteRoot = path.resolve(root);
  const panelVersion = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'components', 'panel', 'component.json'), 'utf8')).version;
  const tag = releaseTagForPanelVersion(panelVersion);

  if (localTagExists(absoluteRoot, tag)) {
    throw new Error(`标签 ${tag} 在本地 git 已存在（重号不发；只有面板升版后才发新 Release）`);
  }

  // 发布以最近一次正式 Release 为界。离线预览仍可用本地标签或 --last。
  let previousTag = lastTag;
  if (publish && !previousTag) {
    const args = ['release', 'list', '--exclude-drafts', '--exclude-pre-releases', '--limit', '1', '--json', 'tagName', '--jq', '.[0].tagName'];
    previousTag = runner ? runner('gh', args) : runCapture('gh', args, { cwd: absoluteRoot });
    if (!/^v\d+(?:\.\d+)+$/.test(previousTag)) throw new Error('未取得上次正式 Release，请显式指定 --last');
  }
  if (previousTag) {
    if (!localCommitExists(absoluteRoot, previousTag)) {
      throw new Error(`指定的上次 Release 标签 ${previousTag} 在本地不存在（请先 git fetch --tags 或检查拼写）`);
    }
  } else {
    previousTag = findPreviousReleaseTag(absoluteRoot, tag);
  }
  assertPanelAdvanced(absoluteRoot, panelVersion, previousTag);

  const remoteExec = (cmd, args, allowFail = false) => {
    if (runner) {
      try {
        return String(runner(cmd, args) ?? '').trim();
      } catch (error) {
        if (allowFail) return null;
        throw error;
      }
    }
    return runCapture(cmd, args, { cwd: absoluteRoot, allowFail });
  };

  let verifiedHead;
  if (publish) {
    const remoteExists = runner
      ? Boolean(remoteExec('gh', ['release', 'view', tag, '--json', 'tagName'], true))
      : remoteReleaseExists(absoluteRoot, tag);
    if (remoteExists) throw new Error(`Release / 远端标签 ${tag} 已存在（重号不发）`);

    // --publish 强制保证 tag（指向远端 main）与本地构建/文档/链接三方一致
    const dirty = remoteExec('git', ['status', '--porcelain', '--untracked-files=no']);
    if (dirty) throw new Error(`工作区存在未提交的跟踪文件改动，拒绝发布：\n${dirty}`);
    const localHead = remoteExec('git', ['rev-parse', 'HEAD']);
    const remoteMainOut = remoteExec('git', ['ls-remote', 'origin', 'refs/heads/main']);
    const remoteMainSha = remoteMainOut.split(/\s+/)[0] || '';
    if (!remoteMainSha) throw new Error('无法读取远端 origin/main 提交哈希，拒绝发布');
    verifiedHead = localHead;
    if (localHead !== remoteMainSha) {
      throw new Error(`本地 HEAD（${localHead}）与远端 origin/main（${remoteMainSha}）不一致，请先提交并 git push origin main 后再发 Release`);
    }
  }

  // 附件直接取仓库 releases/ 已发版的当前 zip（与 registry/SHA256SUMS 核对），现场只做复制，绝不重打工作区代码
  const collected = collectReleaseAssets(absoluteRoot);
  const workDir = outDir ? path.resolve(outDir) : fs.mkdtempSync(path.join(os.tmpdir(), `kcm-announce-${tag}-`));
  fs.mkdirSync(workDir, { recursive: true });
  const assetOutDir = path.join(workDir, 'assets');
  fs.rmSync(assetOutDir, { recursive: true, force: true });
  fs.mkdirSync(assetOutDir, { recursive: true });

  const assets = collected.map((asset) => {
    const dest = path.join(assetOutDir, asset.fileName);
    fs.copyFileSync(asset.filePath, dest);
    return { ...asset, filePath: dest };
  });

  const readmeText = fs.readFileSync(path.join(absoluteRoot, 'README.md'), 'utf8');
  const skillPrompt = extractSkillPrompt(readmeText);
  const summary = buildChangelogSummary({ root: absoluteRoot, previousTag });
  const body = buildReleaseBody({
    tag,
    panelVersion,
    previousTag,
    assets,
    skillPrompt,
    summaryMarkdown: summary.markdown,
  });
  const notesFile = path.join(workDir, 'release-notes.md');
  fs.writeFileSync(notesFile, body, 'utf8');

  const result = { tag, panelVersion, previousTag, publish, outDir: workDir, notesFile, body, assetsDir: assetOutDir, assets };

  if (publish) {
    const zipPaths = assets.map((a) => a.filePath);
    const args = ['release', 'create', tag, ...zipPaths, '--title', `Kimi Code Monitor ${tag}`, '--notes-file', notesFile, '--target', verifiedHead];
    result.publishOutput = remoteExec('gh', args);
  }
  return result;
}

export function parseArgs(argv) {
  const options = { publish: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--publish') options.publish = true;
    else if (arg === '--out-dir') options.outDir = argv[++i];
    else if (arg.startsWith('--out-dir=')) options.outDir = arg.slice('--out-dir='.length);
    else if (arg === '--last') options.lastTag = argv[++i];
    else if (arg.startsWith('--last=')) options.lastTag = arg.slice('--last='.length);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

if (isMainModule(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('用法：npm run announce -- [--out-dir 目录] [--last 上次Release标签] [--publish]\n默认只在本地输出目录生成 4 个入库 zip 副本与 release-notes.md；前置要求面板已升版且已日常发版（仓库 zip 与 registry/SHA256SUMS 一致）。--publish 会额外检查无未提交改动、本地 HEAD 等于远端 origin/main 后调 gh release create。');
    } else {
      const result = await runAnnounceRelease(options);
      console.log(`${result.publish ? '已发布' : '已生成（本地预览，未发布）'} Release：${result.tag}（面板版本 ${result.panelVersion}）`);
      console.log(`  说明文件：${result.notesFile}`);
      for (const asset of result.assets) console.log(`  附件：${asset.fileName}（版本 ${asset.version}）`);
      if (result.publishOutput) console.log(`  ${result.publishOutput}`);
    }
  } catch (error) {
    console.error(`FAIL  ${error.message}`);
    process.exitCode = 1;
  }
}
