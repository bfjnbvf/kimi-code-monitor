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
import { updateSha256Sums, updateReleasesSha256Sums, verifyReleasesSha256Sums } from './lib/sha256sums.mjs';
import { writeCatalogs } from './lib/catalogs.mjs';
import { packWeb } from './pack-web.mjs';
import { packCliHud } from './pack-cli-hud.mjs';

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
  componentOnly = false,
} = {}) {
  const absoluteRoot = path.resolve(root);
  const destination = path.resolve(releasesDir || path.join(absoluteRoot, 'releases'));


  const skillManifest = readComponentManifest(absoluteRoot, 'skill');
  const panelManifest = readComponentManifest(absoluteRoot, 'panel');
  const petManifest = readComponentManifest(absoluteRoot, 'pet');
  const previewManifest = readComponentManifest(absoluteRoot, 'preview');
  const searchManifest = readComponentManifest(absoluteRoot, 'search');
  // preview 组件包需要先构建 kfp.js 与 wasm；技能包本身不内嵌插件载荷。
  const previewArtifact = await ensurePreviewBuilt({ root: absoluteRoot });
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-components-'));
  try {
    const targetReleases = path.join(stageRoot, 'releases');
    const skill = await packSkill({ root: absoluteRoot, releasesDir: targetReleases, componentOnly: true });

    const panelStage = path.join(stageRoot, 'panel');
    await stagePanel({ root: absoluteRoot, destination: panelStage });
    const panelZip = zipDirectory(panelStage, path.join(targetReleases, 'panel', `kcm-panel-v${panelManifest.version}.zip`));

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
      panel: { version: panelManifest.version, zip: panelZip, manifest: panelManifest },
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
      const payload = 'releases/' + path.relative(targetReleases, entry.zip).split(path.sep).join('/');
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
    for (const [id, pack] of [['web', packWeb], ['cli', packCliHud]]) {
      const { version } = readComponentManifest(absoluteRoot, id);
      const zip = path.join(targetReleases, id, `kcm-${id}-v${version}.zip`);
      await pack({ root: absoluteRoot, outFile: zip, updateChecksums: false });
      entries[id] = { version, zip };
    }
    writeCatalogs(absoluteRoot, targetReleases);
    const zips = Object.fromEntries(Object.entries(entries).map(([id, entry]) =>
      [id, path.join(destination, id, path.basename(entry.zip))]));
    const copies = Object.entries(zips).map(([id, file]) => [entries[id].zip, file]);
    if (!componentOnly) {
      const bridge = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'release', 'bridge.json')));
      copies.push([skill.componentZip, path.join(absoluteRoot, bridge.skillAsset)]);
    }
    for (const name of ['registry.json', 'components.json', 'skill.json']) {
      copies.push([path.join(targetReleases, name), path.join(destination, name)]);
    }
    // 暂存全部完成后再替换，校验或写入任一步出错均回滚。
    const backups = new Map();
    const files = [...copies.map(([, file]) => file), path.join(destination, 'SHA256SUMS'), path.join(absoluteRoot, 'SHA256SUMS')];
    for (const file of files) {
      const backup = path.join(stageRoot, 'backup-' + backups.size);
      if (fs.existsSync(file)) fs.copyFileSync(file, backup);
      backups.set(file, backup);
    }
    try {
      for (const [source, file] of copies) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.copyFileSync(source, file);
      }
      if (updateChecksums && destination === path.join(absoluteRoot, 'releases')) {
        updateReleasesSha256Sums({ root: absoluteRoot, scope: Object.keys(zips).map(id => 'releases/' + id + '/') });
        verifyReleasesSha256Sums({ root: absoluteRoot });
        updateSha256Sums({ root: absoluteRoot });
      }
    } catch (error) {
      for (const [file, backup] of backups) {
        if (fs.existsSync(backup)) fs.copyFileSync(backup, file);
        else fs.rmSync(file, { force: true });
      }
      throw error;
    }
    return { registry, registryPath: path.join(destination, 'registry.json'), zips };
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
