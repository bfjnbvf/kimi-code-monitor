// 技能包唯一打包函数：npm run pack、npm run pack:skill 与 npm run pack:components 共用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { ensurePreviewBuilt } from './preview.mjs';
import { isMainModule } from './is-main.mjs';
import { stagePanel, stagePet, stagePreview } from './component-stages.mjs';
import { zipDirectory, readZip, formatZipListing } from './zip.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function walkFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? walkFiles(full) : [full];
  });
}

// 技能脚本由 esbuild 打包，绝不应残留仓库相对导入；适配器允许保留开发态
// 动态路径兜底（如 path.resolve(HERE, '../../src/client-app.mjs')），因为在
// 技能包内优先命中随包分发的同级模块，这里只拦截真正的静态/动态导入语句。
const REPO_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"`][^'"`]*\.\.\/\.\.\/src\//;

function assertSelfContained(skillRoot) {
  const scriptsPrefix = `${path.join(skillRoot, 'scripts')}${path.sep}`;
  for (const file of walkFiles(skillRoot)) {
    if (!file.endsWith('.mjs')) continue;
    const text = fs.readFileSync(file, 'utf8');
    const containsRepoImport = file.startsWith(scriptsPrefix)
      ? text.includes('../../src/')
      : REPO_IMPORT_RE.test(text);
    if (containsRepoImport) {
      throw new Error(`技能脚本仍含开发仓库相对引用：${file}`);
    }
  }
}

export async function stageSkill({ root = DEFAULT_ROOT, stageDir, previewArtifact }) {
  const absoluteRoot = path.resolve(root);
  const skillRoot = path.join(stageDir, 'kimi-code-monitor');
  fs.rmSync(skillRoot, { recursive: true, force: true });
  fs.cpSync(path.join(absoluteRoot, 'skill'), skillRoot, {
    recursive: true,
    filter: (source) => !['.DS_Store', '__MACOSX'].includes(path.basename(source)),
  });

  for (const relative of ['scripts/run.cmd', 'run.cmd']) {
    const cmdFile = path.join(skillRoot, relative);
    if (fs.existsSync(cmdFile)) {
      fs.writeFileSync(cmdFile, fs.readFileSync(cmdFile, 'utf8').replace(/\r?\n/g, '\r\n'));
    }
  }

  const scriptsDir = path.join(absoluteRoot, 'skill', 'scripts');
  const scriptNames = fs.readdirSync(scriptsDir).filter((name) => name.endsWith('.mjs')).sort();
  await Promise.all(scriptNames.map((name) => build({
    absWorkingDir: absoluteRoot,
    entryPoints: [path.join(scriptsDir, name)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node16',
    sourcemap: false,
    logLevel: 'warning',
    outfile: path.join(skillRoot, 'scripts', name),
  })));

  fs.copyFileSync(path.join(absoluteRoot, 'components', 'skill', 'component.json'), path.join(skillRoot, 'component.json'));
  await stagePanel({ root: absoluteRoot, destination: path.join(skillRoot, 'adapters', 'panel') });
  await stagePet({ root: absoluteRoot, destination: path.join(skillRoot, 'adapters', 'pet') });
  await stagePreview({ root: absoluteRoot, destination: path.join(skillRoot, 'adapters', 'preview'), previewArtifact });
  assertSelfContained(skillRoot);
  return skillRoot;
}

export async function packSkill({
  root = DEFAULT_ROOT,
  outFile,
  previewArtifact,
  releasesDir = path.join(path.resolve(root), 'releases'),
} = {}) {
  const absoluteRoot = path.resolve(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'manifest.json'), 'utf8'));
  const artifact = previewArtifact || await ensurePreviewBuilt({ root: absoluteRoot });
  const output = path.resolve(outFile || path.join(absoluteRoot, `kimi-code-monitor-skill-v${manifest.version}.zip`));
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-skill-stage-'));
  try {
    const skillRoot = await stageSkill({ root: absoluteRoot, stageDir, previewArtifact: artifact });
    zipDirectory(stageDir, output, { prefix: '' });
    const entries = readZip(fs.readFileSync(output));
    const packagedKfp = entries.get('kimi-code-monitor/adapters/preview/kfp.js');
    if (!packagedKfp || !packagedKfp.data.equals(artifact.kfp)) {
      throw new Error('技能包内 kfp.js 与 preview 构建产物不一致');
    }
    fs.mkdirSync(path.join(releasesDir, 'skill'), { recursive: true });
    const componentZip = path.join(releasesDir, 'skill', `kcm-skill-v${manifest.version}.zip`);
    fs.copyFileSync(output, componentZip);
    return { output, componentZip, skillRootName: path.basename(skillRoot) };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  const root = DEFAULT_ROOT;
  const { output, componentZip } = await packSkill({ root });
  const { updateSha256Sums } = await import('./sha256sums.mjs');
  updateSha256Sums({ root });
  const entries = readZip(fs.readFileSync(output));
  console.log(`已生成 ${path.basename(output)}`);
  console.log(formatZipListing(entries));
  console.log(`已同步组件包 ${path.relative(root, componentZip)}`);
}
