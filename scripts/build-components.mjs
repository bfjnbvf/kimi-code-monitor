// 组件发行构建：先构建 preview，再统一产出技能与全部组件 ZIP，并写入仓库内 releases/ 目录的组件注册表。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseRegistry } from '../src/component-registry.mjs';
import { isMainModule } from './lib/is-main.mjs';
import { ensurePreviewBuilt } from './lib/preview.mjs';
import { stagePanel, stagePet, stagePreview, stageSearch, readComponentManifest } from './lib/component-stages.mjs';
import { packSkill } from './lib/skill-package.mjs';
import { zipDirectory } from './lib/zip.mjs';
import { recentChangelog } from './lib/changelog.mjs';
import { updateSha256Sums } from './lib/sha256sums.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPONENT_IDS = ['skill', 'panel', 'pet', 'preview', 'search'];
const REPO_URL = 'https://github.com/bfjnbvf/kimi-code-monitor';

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function repoRawUrl(repo, relativePath) {
  const parsed = new URL(repo);
  const repoPath = parsed.pathname.replace(/^\//, '').replace(/\/$/, '');
  return `https://raw.githubusercontent.com/${repoPath}/main/${relativePath}`;
}

export async function buildComponents({
  root = DEFAULT_ROOT,
  ref,
  tag,
  releasesDir,
  updateChecksums = true,
} = {}) {
  const absoluteRoot = path.resolve(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'manifest.json'), 'utf8'));
  const targetReleases = path.resolve(releasesDir || path.join(absoluteRoot, 'releases'));
  fs.mkdirSync(targetReleases, { recursive: true });

  const skillManifest = readComponentManifest(absoluteRoot, 'skill');
  const panelManifest = readComponentManifest(absoluteRoot, 'panel');
  const petManifest = readComponentManifest(absoluteRoot, 'pet');
  const previewManifest = readComponentManifest(absoluteRoot, 'preview');
  const searchManifest = readComponentManifest(absoluteRoot, 'search');
  // preview 组件包需要先构建 kfp.js 与 wasm；技能包本身不内嵌插件载荷。
  const previewArtifact = await ensurePreviewBuilt({ root: absoluteRoot });
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-components-'));
  try {
    const skill = await packSkill({ root: absoluteRoot, releasesDir: targetReleases });

    const panelStage = path.join(stageRoot, 'panel');
    await stagePanel({ root: absoluteRoot, destination: panelStage });
    const panelZip = zipDirectory(panelStage, path.join(targetReleases, 'panel', `kcm-panel-v${manifest.version}.zip`));

    const petStage = path.join(stageRoot, 'pet');
    await stagePet({ root: absoluteRoot, destination: petStage });
    const petZip = zipDirectory(petStage, path.join(targetReleases, 'pet', `kcm-pet-v${petManifest.version}.zip`));

    const previewStage = path.join(stageRoot, 'preview');
    await stagePreview({ root: absoluteRoot, destination: previewStage, previewArtifact });
    const previewZip = zipDirectory(previewStage, path.join(targetReleases, 'preview', `kcm-preview-v${previewManifest.version}.zip`));

    const searchStage = path.join(stageRoot, 'search');
    await stageSearch({ root: absoluteRoot, destination: searchStage });
    const searchZip = zipDirectory(searchStage, path.join(targetReleases, 'search', `kcm-search-v${searchManifest.version}.zip`));

    const entries = {
      skill: { version: skillManifest.version, zip: skill.componentZip, manifest: skillManifest },
      panel: { version: manifest.version, zip: panelZip, manifest: panelManifest },
      pet: { version: petManifest.version, zip: petZip, manifest: petManifest },
      preview: { version: previewManifest.version, zip: previewZip, manifest: previewManifest },
      search: { version: searchManifest.version, zip: searchZip, manifest: searchManifest },
    };
    const registry = {
      schemaVersion: 1,
      repo: REPO_URL,
      components: {},
    };
    for (const [id, entry] of Object.entries(entries)) {
      const payload = path.relative(absoluteRoot, entry.zip).split(path.sep).join('/');
      const changelogFile = path.join(absoluteRoot, 'components', id, 'CHANGELOG.md');
      const entryData = {
        version: entry.version,
        url: repoRawUrl(registry.repo, payload),
        sha256: sha256File(entry.zip),
        changelog: recentChangelog(fs.readFileSync(changelogFile, 'utf8')),
      };
      if (Array.isArray(entry.manifest.requires) && entry.manifest.requires.length) {
        entryData.requires = [...entry.manifest.requires];
      }
      registry.components[id] = entryData;
    }

    const output = path.join(targetReleases, 'registry.json');
    fs.writeFileSync(output, `${JSON.stringify(registry, null, 2)}\n`);
    parseRegistry(fs.readFileSync(output, 'utf8'));
    for (const id of COMPONENT_IDS) {
      if (!registry.components[id]) throw new Error(`注册表缺少组件：${id}`);
    }
    if (updateChecksums) updateSha256Sums({ root: absoluteRoot });
    return { registry, registryPath: output, zips: Object.fromEntries(Object.entries(entries).map(([id, entry]) => [id, entry.zip])) };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') i += 1;
    else if (arg.startsWith('--tag=')) continue;
    else if (arg === '--root') options.root = argv[++i];
    else if (arg.startsWith('--root=')) options.root = arg.slice('--root='.length);
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

if (isMainModule(import.meta.url)) {
  const { registry } = await buildComponents(parseCliArgs(process.argv.slice(2)));
  console.log(`已生成组件注册表：${Object.keys(registry.components).join(', ')}`);
}
