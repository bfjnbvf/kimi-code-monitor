// 补丁包构建：产出 kimi-code-monitor-desktop-vX.Y.Z.zip（版本取自 panel 组件 component.json，见包内 kcm/VERSION）
// 与 panel 组件包共享同一套 stagePanelPayload 载荷，保证桌面手动补丁与面板组件版本、字节一致。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipDirectory } from './lib/zip.mjs';
import { updateSha256Sums } from './lib/sha256sums.mjs';
import { stagePanelPayload, readComponentManifest } from './lib/component-stages.mjs';
import { isMainModule } from './lib/is-main.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function buildPatch({ root = DEFAULT_ROOT, outFile, updateChecksums = true } = {}) {
  const absoluteRoot = path.resolve(root);
  const STAGE = path.join(absoluteRoot, 'dist-patch');

  fs.rmSync(STAGE, { recursive: true, force: true });
  await stagePanelPayload({ root: absoluteRoot, destination: STAGE });

  const version = readComponentManifest(absoluteRoot, 'panel').version;
  const out = outFile ? path.resolve(outFile) : path.join(absoluteRoot, `kimi-code-monitor-desktop-v${version}.zip`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  zipDirectory(STAGE, out);
  if (updateChecksums) updateSha256Sums({ root: absoluteRoot });
  return out;
}

if (isMainModule(import.meta.url)) {
  const out = await buildPatch();
  console.log(`已生成 ${path.basename(out)}`);
}
