// 组件暂存目录统一构建：独立组件 ZIP 使用同一套文件布局。
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { ensurePreviewBuilt } from './preview.mjs';

export function readComponentManifest(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, 'components', id, 'component.json'), 'utf8'));
}

function copyFile(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}

function forceCrlf(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n');
  fs.writeFileSync(file, text);
}

export async function stagePanelPayload({ root, destination }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const patch = path.join(root, 'src', 'panel-app', 'patch');
  fs.mkdirSync(path.join(destination, 'kcm', 'pet'), { recursive: true });

  await Promise.all([
    build({
      absWorkingDir: root,
      entryPoints: [path.join(patch, 'scan.mjs')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node16',
      sourcemap: false,
      logLevel: 'warning',
      outfile: path.join(destination, 'scan.mjs'),
    }),
    build({
      absWorkingDir: root,
      entryPoints: [path.join(patch, 'fetch-wallet.mjs')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node16',
      sourcemap: false,
      logLevel: 'warning',
      outfile: path.join(destination, 'fetch-wallet.mjs'),
    }),
    build({
      absWorkingDir: root,
      entryPoints: [path.join(root, 'src', 'panel-app.js')],
      bundle: true,
      format: 'iife',
      target: 'chrome120',
      sourcemap: false,
      logLevel: 'warning',
      outfile: path.join(destination, 'kcm', 'panel-app.js'),
    }),
  ]);

  copyFile(path.join(patch, 'loader.js'), path.join(destination, 'kcm', 'loader.js'));
  copyFile(path.join(patch, 'install.mjs'), path.join(destination, 'install.mjs'));
  copyFile(path.join(patch, 'html.js'), path.join(destination, 'html.js'));
  copyFile(path.join(patch, 'payload.js'), path.join(destination, 'payload.js'));
  copyFile(path.join(patch, 'install.sh'), path.join(destination, 'install.sh'));
  fs.chmodSync(path.join(destination, 'install.sh'), 0o755);
  copyFile(path.join(patch, 'install.cmd'), path.join(destination, 'install.cmd'));
  forceCrlf(path.join(destination, 'install.cmd'));
  copyFile(path.join(root, 'src', 'client-app.mjs'), path.join(destination, 'client-app.mjs'));
  copyFile(path.join(root, 'content.css'), path.join(destination, 'kcm', 'content.css'));
  copyFile(path.join(patch, 'pet-config.js'), path.join(destination, 'kcm', 'pet', 'config.js'));
  fs.cpSync(path.join(root, 'rive'), path.join(destination, 'kcm', 'rive'), { recursive: true });
  fs.writeFileSync(path.join(destination, 'kcm', 'VERSION'), `${manifest.version}\n`);
  return destination;
}

export async function stagePanel({ root, destination }) {
  await stagePanelPayload({ root, destination });
  for (const name of ['component.json', 'adapter.mjs']) {
    copyFile(path.join(root, 'components', 'panel', name), path.join(destination, name));
  }
  copyFile(path.join(root, 'src', 'client-app.mjs'), path.join(destination, 'client-app.mjs'));
  return destination;
}

export async function stagePet({ root, destination }) {
  fs.mkdirSync(destination, { recursive: true });
  for (const name of ['component.json', 'adapter.mjs']) {
    copyFile(path.join(root, 'components', 'pet', name), path.join(destination, name));
  }
  copyFile(path.join(root, 'src', 'client-app.mjs'), path.join(destination, 'client-app.mjs'));
  await build({
    absWorkingDir: root,
    entryPoints: [path.join(root, 'components', 'pet', 'pet-manager.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    sourcemap: false,
    logLevel: 'warning',
    outfile: path.join(destination, 'pet-manager.mjs'),
  });
  return destination;
}

export async function stagePreview({ root, destination, previewArtifact }) {
  const artifact = previewArtifact || await ensurePreviewBuilt({ root });
  fs.mkdirSync(destination, { recursive: true });
  for (const name of ['component.json', 'adapter.mjs']) {
    copyFile(path.join(root, 'components', 'preview', name), path.join(destination, name));
  }
  copyFile(path.join(root, 'src', 'client-app.mjs'), path.join(destination, 'client-app.mjs'));
  fs.writeFileSync(path.join(destination, 'kfp.js'), artifact.kfp);
  fs.cpSync(artifact.wasmDir, path.join(destination, 'wasm'), { recursive: true });
  return destination;
}

export async function stageSearch({ root, destination }) {
  const source = path.join(root, 'components', 'search');
  fs.mkdirSync(destination, { recursive: true });
  for (const name of [
    'component.json',
    'adapter.py',
    'install.py',
    'service.py',
    'supervisor.py',
    'search_sessions_probe.py',
    'process_utils.py',
    'ensure.py',
  ]) {
    copyFile(path.join(source, name), path.join(destination, name));
  }
  copyFile(path.join(source, 'frontend', 'loader.js'), path.join(destination, 'frontend', 'loader.js'));
  fs.chmodSync(path.join(destination, 'adapter.py'), 0o755);
  return destination;
}
