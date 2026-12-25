// 完整打包（供 CI 可构建性与根资产本地检查）：组件 zip 直接在系统临时目录暂存打包，
// 绝不覆盖 releases/ 下已入库的组件 zip、registry.json 或 releases/SHA256SUMS；
// 根目录只产 gitignore 的本地构建产物与根 SHA256SUMS。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packWeb } from '../pack-web.mjs';
import { isMainModule } from './is-main.mjs';
import { packCliHud } from '../pack-cli-hud.mjs';
import { stagePanel, stagePet, stagePreview, stageSearch } from './component-stages.mjs';
import { ensurePreviewBuilt } from './preview.mjs';
import { packSkill } from './skill-package.mjs';
import { zipDirectory } from './zip.mjs';
import { extractPackage } from '../../src/component-registry.mjs';
import { readBridgeConfig, updateSha256Sums, verifySha256Sums, verifyReleasesSha256Sums } from './sha256sums.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function readComponentVersion(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, 'components', id, 'component.json'), 'utf8')).version;
}

export async function packRelease({ root = DEFAULT_ROOT } = {}) {
  const absoluteRoot = path.resolve(root);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pack-release-'));
  try {
    // 1) 直接在临时目录构建 5 个注册表组件 zip（不经 buildComponents 的 registry.json 落盘）
    const skillPacked = await packSkill({
      root: absoluteRoot,
      componentOnly: true,
      updateChecksums: false,
      releasesDir: path.join(tmp, 'skill-releases'),
    });
    const tmpZips = { skill: path.join(tmp, `tmp-skill.zip`) };
    fs.copyFileSync(skillPacked.componentZip, tmpZips.skill);

    const panelStage = path.join(tmp, 'stage-panel');
    await stagePanel({ root: absoluteRoot, destination: panelStage });
    tmpZips.panel = zipDirectory(panelStage, path.join(tmp, `tmp-panel.zip`));

    const petStage = path.join(tmp, 'stage-pet');
    await stagePet({ root: absoluteRoot, destination: petStage });
    tmpZips.pet = zipDirectory(petStage, path.join(tmp, 'tmp-pet.zip'));

    const previewArtifact = await ensurePreviewBuilt({ root: absoluteRoot });
    const previewStage = path.join(tmp, 'stage-preview');
    await stagePreview({ root: absoluteRoot, destination: previewStage, previewArtifact });
    tmpZips.preview = zipDirectory(previewStage, path.join(tmp, 'tmp-preview.zip'));

    const searchStage = path.join(tmp, 'stage-search');
    await stageSearch({ root: absoluteRoot, destination: searchStage });
    tmpZips.search = zipDirectory(searchStage, path.join(tmp, 'tmp-search.zip'));

    // 2) Web 与 CLI 直接打到临时目录
    const tmpWebZip = await packWeb({
      root: absoluteRoot,
      build: true,
      outFile: path.join(tmp, 'tmp-web.zip'),
      updateChecksums: false,
    });
    const tmpCliZip = await packCliHud({
      root: absoluteRoot,
      outFile: path.join(tmp, 'tmp-cli.zip'),
      updateChecksums: false,
    });

    // 3) 校验临时组件包包内版本与真源一致
    for (const [id, zipPath] of Object.entries(tmpZips)) {
      const expectedVer = readComponentVersion(absoluteRoot, id);
      const manifest = await extractPackage(fs.readFileSync(zipPath), path.join(tmp, `verify-${id}`));
      if (manifest.version !== expectedVer) throw new Error(`${id} 临时包内版本 ${manifest.version} 与真源 ${expectedVer} 不一致`);
    }

    // 4) 根目录只写 gitignore 的本地产物 zip（命名与统一规则一致）
    const webZip = path.join(absoluteRoot, `kcm-web-v${readComponentVersion(absoluteRoot, 'web')}.zip`);
    const cliZip = path.join(absoluteRoot, `kcm-cli-v${readComponentVersion(absoluteRoot, 'cli')}.zip`);
    const panelZip = path.join(absoluteRoot, `kcm-panel-v${readComponentVersion(absoluteRoot, 'panel')}.zip`);
    const skillRootZip = path.join(absoluteRoot, readBridgeConfig(absoluteRoot).skillAsset);
    fs.copyFileSync(tmpWebZip, webZip);
    fs.copyFileSync(tmpCliZip, cliZip);
    fs.copyFileSync(tmpZips.panel, panelZip);
    fs.copyFileSync(tmpZips.skill, skillRootZip);

    // 5) 根 SHA256SUMS 基于根产物 + 仓库已有入库组件包计算；不改写仓库 releases/SHA256SUMS
    const checksums = updateSha256Sums({ root: absoluteRoot, requireAll: true });
    verifySha256Sums({ root: absoluteRoot, requireComplete: true });
    verifyReleasesSha256Sums({ root: absoluteRoot });
    const registry = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'releases', 'registry.json'), 'utf8'));
    return { webZip, cliZip, panelZip, skillZip: skillRootZip, registry, checksums };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  const options = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') i += 1;
    else if (arg.startsWith('--tag=')) continue;
    else if (arg === '--root') options.root = argv[++i];
    else if (arg.startsWith('--root=')) options.root = arg.slice('--root='.length);
    else throw new Error(`未知参数：${arg}`);
  }
  const result = await packRelease(options);
  for (const [file, hash] of result.checksums) console.log(`${hash}  ${file}`);
  console.log(`完整发行打包与 SHA256SUMS 校验通过（${result.checksums.size} 个资产；未改动 releases/ 入库产物与 registry.json）`);
}
