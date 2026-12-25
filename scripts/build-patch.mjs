// 面板统一发行包：版本取自 components/panel/component.json，产物为唯一两用 zip
//（既含 install.sh 供手动补丁安装，也含 component.json / adapter.mjs 供注册表技能安装）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipDirectory } from './lib/zip.mjs';
import { updateSha256Sums } from './lib/sha256sums.mjs';
import { stagePanel, readComponentManifest } from './lib/component-stages.mjs';
import { isMainModule } from './lib/is-main.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function buildPatch({ root = DEFAULT_ROOT, outFile, updateChecksums = true } = {}) {
  const absoluteRoot = path.resolve(root);
  const STAGE = path.join(absoluteRoot, 'dist-patch');

  fs.rmSync(STAGE, { recursive: true, force: true });
  await stagePanel({ root: absoluteRoot, destination: STAGE });

  const version = readComponentManifest(absoluteRoot, 'panel').version;
  const out = outFile ? path.resolve(outFile) : path.join(absoluteRoot, `kcm-panel-v${version}.zip`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  zipDirectory(STAGE, out);
  if (updateChecksums) updateSha256Sums({ root: absoluteRoot });
  return out;
}

if (isMainModule(import.meta.url)) {
  const out = await buildPatch();
  console.log(`已生成 ${path.basename(out)}`);
}
