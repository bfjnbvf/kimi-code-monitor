import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseRegistry } from '../src/component-registry.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RELEASES = path.join(ROOT, 'releases');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const ref = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();

function component(id) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'components', id, 'component.json'), 'utf8'));
}

function zipDir(id, source, version) {
  const directory = path.join(RELEASES, id);
  fs.mkdirSync(directory, { recursive: true });
  const output = path.join(directory, `kcm-${id}-v${version}.zip`);
  fs.rmSync(output, { force: true });
  execFileSync('zip', ['-rq', '-X', output, '.', '-x', '*.DS_Store'], { cwd: source });
  return output;
}

fs.mkdirSync(RELEASES, { recursive: true });
const panelStage = fs.mkdtempSync(path.join(ROOT, '.component-panel-'));
const petStage = fs.mkdtempSync(path.join(ROOT, '.component-pet-'));
const previewStage = fs.mkdtempSync(path.join(ROOT, '.component-preview-'));
try {
  fs.cpSync(path.join(ROOT, 'dist-patch'), panelStage, { recursive: true });
  for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/panel', name), path.join(panelStage, name));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(panelStage, 'client-app.mjs'));
  const panelZip = zipDir('panel', panelStage, manifest.version);

  for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/pet', name), path.join(petStage, name));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(petStage, 'client-app.mjs'));
  await build({
    entryPoints: [path.join(ROOT, 'skill/scripts/pet-manager.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    sourcemap: false,
    logLevel: 'warning',
    outfile: path.join(petStage, 'pet-manager.mjs'),
  });
  const petVersion = component('pet').version;
  const petZip = zipDir('pet', petStage, petVersion);

  execFileSync('npm', ['run', 'build'], { cwd: path.join(ROOT, 'components/preview'), stdio: 'inherit' });
  for (const name of ['component.json', 'adapter.mjs']) fs.copyFileSync(path.join(ROOT, 'components/preview', name), path.join(previewStage, name));
  fs.copyFileSync(path.join(ROOT, 'src/client-app.mjs'), path.join(previewStage, 'client-app.mjs'));
  fs.copyFileSync(path.join(ROOT, 'components/preview/dist/kfp.js'), path.join(previewStage, 'kfp.js'));
  fs.cpSync(path.join(ROOT, 'components/preview/node_modules/docxodus/dist/wasm'), path.join(previewStage, 'wasm'), { recursive: true });
  const previewVersion = component('preview').version;
  const previewZip = zipDir('preview', previewStage, previewVersion);

  const skillDirectory = path.join(RELEASES, 'skill');
  fs.mkdirSync(skillDirectory, { recursive: true });
  const skillSource = path.join(ROOT, `kimi-code-monitor-skill-v${manifest.version}.zip`);
  const skillZip = path.join(skillDirectory, `kcm-skill-v${manifest.version}.zip`);
  fs.copyFileSync(skillSource, skillZip);

  const entries = {
    skill: { version: component('skill').version, zip: skillZip },
    panel: { version: manifest.version, zip: panelZip },
    pet: { version: petVersion, zip: petZip },
    preview: { version: previewVersion, zip: previewZip },
  };
  const registry = { schemaVersion: 1, repo: 'https://github.com/bfjnbvf/kimi-code-monitor', components: {} };
  for (const [id, entry] of Object.entries(entries)) {
    registry.components[id] = {
      version: entry.version,
      ref,
      payload: path.relative(ROOT, entry.zip).split(path.sep).join('/'),
      sha256: crypto.createHash('sha256').update(fs.readFileSync(entry.zip)).digest('hex'),
      changelog: `components/${id}/CHANGELOG.md`,
    };
  }
  const output = path.join(RELEASES, 'registry.json');
  fs.writeFileSync(output, `${JSON.stringify(registry, null, 2)}\n`);
  parseRegistry(fs.readFileSync(output, 'utf8'));
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/update-sha256sums.mjs'), ...Object.values(entries).map((entry) => entry.zip)], { cwd: ROOT });
  console.log(`已生成组件注册表：${Object.keys(registry.components).join(', ')}`);
} finally {
  fs.rmSync(panelStage, { recursive: true, force: true });
  fs.rmSync(petStage, { recursive: true, force: true });
  fs.rmSync(previewStage, { recursive: true, force: true });
}
