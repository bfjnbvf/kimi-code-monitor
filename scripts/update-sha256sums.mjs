// 生成 / 增量刷新 / 校验 SHA256SUMS。
// 用法：
//   node scripts/update-sha256sums.mjs [zip ...]   刷新磁盘上已有的当前版本资产（保留其余条目）
//   node scripts/update-sha256sums.mjs --all       要求 8 个发行资产齐全并一次性重写完整清单
//   node scripts/update-sha256sums.mjs --check     校验清单完整覆盖 8 个发行资产且哈希全部一致
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateSha256Sums, verifySha256Sums } from './lib/sha256sums.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let root = DEFAULT_ROOT;
let mode = 'update';
const files = [];

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--all') mode = 'all';
  else if (arg === '--check' || arg === '--verify') mode = 'check';
  else if (arg === '--root') {
    root = args[++i];
    if (!root) throw new Error('--root 缺少目录参数');
  } else if (arg.startsWith('--root=')) root = arg.slice('--root='.length);
  else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
  else files.push(arg);
}

if (mode === 'check') {
  if (files.length) throw new Error('--check 不接受额外文件参数');
  const entries = verifySha256Sums({ root });
  console.log(`SHA256SUMS 校验通过（${entries.size} 个资产）`);
} else {
  const entries = updateSha256Sums({ root, files, requireAll: mode === 'all' });
  if (mode === 'all') verifySha256Sums({ root });
  console.log(`已更新 SHA256SUMS（${entries.size} 个资产）`);
}
