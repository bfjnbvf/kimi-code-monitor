// 组件发行构建：先构建 preview，再统一产出技能与全部组件 ZIP，并写入不可变 Release 资产注册表。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRegistry } from '../src/component-registry.mjs';
import { isMainModule } from './lib/is-main.mjs';
import { ensurePreviewBuilt } from './lib/preview.mjs';
import { stagePanel, stagePet, stagePreview, readComponentManifest } from './lib/component-stages.mjs';
import { packSkill } from './lib/skill-package.mjs';
import { zipDirectory, readZip } from './lib/zip.mjs';
import { componentReleaseFields, assertImmutableComponentEntry, normalizeReleaseTag } from './lib/release-urls.mjs';
import { updateSha256Sums } from './lib/sha256sums.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPONENT_IDS = ['skill', 'panel', 'pet', 'preview'];

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function resolveGitRef(root) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

export async function buildComponents({
  root = DEFAULT_ROOT,
  tag,
  ref,
  releasesDir,
  updateChecksums = true,
} = {}) {
  const absoluteRoot = path.resolve(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'manifest.json'), 'utf8'));
  const releaseTag = normalizeReleaseTag(tag || process.env.KCM_RELEASE_TAG, manifest.version);
  const commitRef = ref || resolveGitRef(absoluteRoot);
  if (!/^[a-f0-9]{40}$/.test(commitRef)) throw new Error(`无效的源码 commit ref：${commitRef}`);
  const targetReleases = path.resolve(releasesDir || path.join(absoluteRoot, 'releases'));
  fs.mkdirSync(targetReleases, { recursive: true });

  // preview 必须先构建：技能包内嵌适配器与 preview 组件包共用同一份 kfp.js 字节。
  const previewArtifact = await ensurePreviewBuilt({ root: absoluteRoot });
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-components-'));
  try {
    const skill = await packSkill({ root: absoluteRoot, previewArtifact, releasesDir: targetReleases });

    const panelStage = path.join(stageRoot, 'panel');
    await stagePanel({ root: absoluteRoot, destination: panelStage });
    const panelZip = zipDirectory(panelStage, path.join(targetReleases, 'panel', `kcm-panel-v${manifest.version}.zip`));

    const petStage = path.join(stageRoot, 'pet');
    await stagePet({ root: absoluteRoot, destination: petStage });
    const petVersion = readComponentManifest(absoluteRoot, 'pet').version;
    const petZip = zipDirectory(petStage, path.join(targetReleases, 'pet', `kcm-pet-v${petVersion}.zip`));

    const previewStage = path.join(stageRoot, 'preview');
    await stagePreview({ root: absoluteRoot, destination: previewStage, previewArtifact });
    const previewVersion = readComponentManifest(absoluteRoot, 'preview').version;
    const previewZip = zipDirectory(previewStage, path.join(targetReleases, 'preview', `kcm-preview-v${previewVersion}.zip`));

    const skillEntries = readZip(fs.readFileSync(skill.componentZip));
    const previewEntries = readZip(fs.readFileSync(previewZip));
    const skillKfp = skillEntries.get('kimi-code-monitor/adapters/preview/kfp.js');
    const previewKfp = previewEntries.get('kfp.js');
    if (!skillKfp || !previewKfp || !skillKfp.data.equals(previewKfp.data)) {
      throw new Error('技能包与 preview 组件包中的 kfp.js 不一致');
    }

    const entries = {
      skill: { version: readComponentManifest(absoluteRoot, 'skill').version, zip: skill.componentZip },
      panel: { version: manifest.version, zip: panelZip },
      pet: { version: petVersion, zip: petZip },
      preview: { version: previewVersion, zip: previewZip },
    };
    const registry = {
      schemaVersion: 1,
      repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
      components: {},
    };
    for (const [id, entry] of Object.entries(entries)) {
      const payload = path.relative(absoluteRoot, entry.zip).split(path.sep).join('/');
      const release = componentReleaseFields(registry.repo, releaseTag, payload);
      registry.components[id] = {
        version: entry.version,
        ref: commitRef,
        tag: release.tag,
        asset: release.asset,
        payload,
        sha256: sha256File(entry.zip),
        changelog: `components/${id}/CHANGELOG.md`,
      };
      assertImmutableComponentEntry(registry.repo, id, registry.components[id]);
    }

    const output = path.join(targetReleases, 'registry.json');
    fs.writeFileSync(output, `${JSON.stringify(registry, null, 2)}\n`);
    parseRegistry(fs.readFileSync(output, 'utf8'));
    for (const id of COMPONENT_IDS) assertImmutableComponentEntry(registry.repo, id, registry.components[id]);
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
    if (arg === '--tag') options.tag = argv[++i];
    else if (arg.startsWith('--tag=')) options.tag = arg.slice('--tag='.length);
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
