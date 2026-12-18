// 预览构建唯一入口：技能包与 preview 组件包必须复用同一次构建产出的 kfp.js。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './is-main.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const builtByRoot = new Map();

function npmCommand() {
  if (process.env.npm_execpath && /\.[cm]?js$/.test(process.env.npm_execpath)) {
    return { command: process.execPath, prefix: [process.env.npm_execpath] };
  }
  return { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', prefix: [] };
}

function runNpm(previewDir, args) {
  const { command, prefix } = npmCommand();
  execFileSync(command, [...prefix, ...args], {
    cwd: previewDir,
    stdio: 'inherit',
    timeout: 300_000,
    killSignal: 'SIGKILL',
  });
}

function hasPreviewDependencies(previewDir) {
  return fs.existsSync(path.join(previewDir, 'node_modules/buffer/package.json'))
    && fs.existsSync(path.join(previewDir, 'node_modules/docxodus/dist/wasm'))
    && fs.existsSync(path.join(previewDir, 'node_modules/xlsx/package.json'))
    && fs.existsSync(path.join(previewDir, 'node_modules/word-extractor/package.json'));
}

export async function ensurePreviewBuilt({ root = DEFAULT_ROOT, force = false } = {}) {
  const absoluteRoot = path.resolve(root);
  if (!force && builtByRoot.has(absoluteRoot)) return builtByRoot.get(absoluteRoot);

  const previewDir = path.join(absoluteRoot, 'components', 'preview');
  if (!fs.existsSync(path.join(previewDir, 'package.json'))) {
    throw new Error(`缺少 preview 组件目录：${previewDir}`);
  }
  if (!hasPreviewDependencies(previewDir)) {
    if (fs.existsSync(path.join(previewDir, 'package-lock.json'))) {
      try {
        runNpm(previewDir, ['ci', '--no-audit', '--no-fund']);
      } catch {
        runNpm(previewDir, ['install', '--no-audit', '--no-fund']);
      }
    } else {
      runNpm(previewDir, ['install', '--no-audit', '--no-fund']);
    }
  }
  if (!hasPreviewDependencies(previewDir)) throw new Error('preview 依赖安装不完整，无法构建 kfp.js');

  // build.mjs 的 esbuild alias "buffer/" 按 cwd 解析，必须在 components/preview 下执行。
  execFileSync(process.execPath, [path.join(previewDir, 'scripts', 'build.mjs')], {
    cwd: previewDir,
    stdio: 'inherit',
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });

  const kfpPath = path.join(previewDir, 'dist', 'kfp.js');
  const wasmDir = path.join(previewDir, 'node_modules', 'docxodus', 'dist', 'wasm');
  if (!fs.existsSync(kfpPath) || fs.statSync(kfpPath).size === 0) throw new Error('preview 构建未产出 kfp.js');
  if (!fs.existsSync(wasmDir) || !fs.statSync(wasmDir).isDirectory()) throw new Error('preview 缺少 docxodus wasm 资源');

  const kfp = fs.readFileSync(kfpPath);
  const artifact = {
    previewDir,
    kfpPath,
    wasmDir,
    kfp,
    sha256: crypto.createHash('sha256').update(kfp).digest('hex'),
  };
  builtByRoot.set(absoluteRoot, artifact);
  return artifact;
}

if (isMainModule(import.meta.url)) {
  const artifact = await ensurePreviewBuilt({ force: true });
  console.log(`已构建 preview：${artifact.kfpPath} (sha256 ${artifact.sha256})`);
}
