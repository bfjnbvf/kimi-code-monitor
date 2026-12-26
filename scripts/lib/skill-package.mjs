// 技能包唯一打包函数：npm run pack、npm run pack:skill 与 npm run pack:components 共用。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './is-main.mjs';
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

export async function stageSkill({ root = DEFAULT_ROOT, stageDir }) {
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
    target: 'node18',
    sourcemap: false,
    logLevel: 'warning',
    outfile: path.join(skillRoot, 'scripts', name),
  })));

  fs.copyFileSync(path.join(absoluteRoot, 'components', 'skill', 'component.json'), path.join(skillRoot, 'component.json'));
  assertSelfContained(skillRoot);
  return skillRoot;
}

export async function packSkill({
  root = DEFAULT_ROOT,
  outFile,
  mainOutFile,
  releasesDir = path.join(path.resolve(root), 'releases'),
  componentOnly = false,
  updateChecksums = false,
} = {}) {
  const absoluteRoot = path.resolve(root);
  const skillManifest = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'components', 'skill', 'component.json'), 'utf8'));
  const componentZip = path.join(releasesDir, 'skill', `kcm-skill-v${skillManifest.version}.zip`);
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-skill-stage-'));
  try {
    const skillRoot = await stageSkill({ root: absoluteRoot, stageDir });
    fs.mkdirSync(path.dirname(componentZip), { recursive: true });
    zipDirectory(stageDir, componentZip, { prefix: '' });
    const entries = readZip(fs.readFileSync(componentZip));
    const invalidComponents = [...entries.keys()].filter((name) => !name.endsWith('/')
      && name.startsWith('kimi-code-monitor/components/')
      && !/^kimi-code-monitor\/components\/[a-z][a-z0-9-]*\/reference\.md$/.test(name));
    if (invalidComponents.length) {
      throw new Error(`技能包只能包含管理技能本体与插件说明文档，不得内嵌插件程序文件：${invalidComponents[0]}`);
    }
    let output = componentZip;
    if (!componentOnly) {
      // 仅需要额外主包副本时才读取临时桥接配置 bridge.json；componentOnly 与 bridge.json 完全解耦
      const bridgeAssetName = outFile || mainOutFile
        ? null
        : JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'release', 'bridge.json'), 'utf8')).skillAsset;
      const mainTarget = outFile ? path.resolve(outFile) : path.resolve(mainOutFile || path.join(absoluteRoot, bridgeAssetName));
      fs.mkdirSync(path.dirname(mainTarget), { recursive: true });
      fs.copyFileSync(componentZip, mainTarget);
      output = mainTarget;
    }
    if (updateChecksums) {
      const { updateSha256Sums } = await import('./sha256sums.mjs');
      updateSha256Sums({ root: absoluteRoot });
    }
    return { output, componentZip, skillRootName: path.basename(skillRoot) };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  // CLI 本地打包（npm run pack:skill）：只在仓库根产 gitignore 的本地 zip，不覆盖 releases/ 入库包、registry 或哈希清单
  const root = DEFAULT_ROOT;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-skill-cli-'));
  try {
    const version = JSON.parse(fs.readFileSync(path.join(root, 'components', 'skill', 'component.json'), 'utf8')).version;
    const { componentZip } = await packSkill({
      root,
      componentOnly: true,
      updateChecksums: false,
      releasesDir: path.join(tmp, 'releases'),
    });
    const out = path.join(root, `kcm-skill-v${version}.zip`);
    fs.copyFileSync(componentZip, out);
    const entries = readZip(fs.readFileSync(out));
    console.log(`已生成 ${path.basename(out)}`);
    console.log(formatZipListing(entries));
    console.log('仅生成本地包，未改动 releases/ 入库包、registry.json 或 releases/SHA256SUMS');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
