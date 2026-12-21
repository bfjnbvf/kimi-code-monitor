// 完整发行编排：构建 4 个主资产 + 5 个组件 ZIP，最后一次性生成并校验完整 SHA256SUMS。
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packWeb } from '../pack-web.mjs';
import { isMainModule } from './is-main.mjs';
import { packCliHud } from '../pack-cli-hud.mjs';
import { buildComponents } from '../build-components.mjs';
import { updateSha256Sums, verifySha256Sums } from './sha256sums.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function packRelease({ root = DEFAULT_ROOT, tag } = {}) {
  const absoluteRoot = path.resolve(root);
  const webZip = await packWeb({ root: absoluteRoot });
  execFileSync(process.execPath, [path.join(absoluteRoot, 'scripts', 'build-patch.mjs')], {
    cwd: absoluteRoot,
    stdio: 'inherit',
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });
  const cliZip = await packCliHud({ root: absoluteRoot });
  const { registry, zips } = await buildComponents({ root: absoluteRoot, tag });
  const checksums = updateSha256Sums({ root: absoluteRoot, requireAll: true });
  verifySha256Sums({ root: absoluteRoot, requireComplete: true });
  return { webZip, cliZip, zips, registry, checksums };
}

if (isMainModule(import.meta.url)) {
  const options = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') options.tag = argv[++i];
    else if (arg.startsWith('--tag=')) options.tag = arg.slice('--tag='.length);
    else if (arg === '--root') options.root = argv[++i];
    else if (arg.startsWith('--root=')) options.root = arg.slice('--root='.length);
    else throw new Error(`未知参数：${arg}`);
  }
  const result = await packRelease(options);
  for (const [file, hash] of result.checksums) console.log(`${hash}  ${file}`);
  console.log(`完整发行打包与 SHA256SUMS 校验通过（${result.checksums.size} 个资产）`);
}
