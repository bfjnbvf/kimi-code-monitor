#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { findClientApp, distDirOf } from './client-app.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'component.json'), 'utf8'));
const TAG_RE = /\s*<script\b[^>]*\bsrc=(["'])\/kfp\/kfp\.js(?:\?[^"']*)?\1[^>]*><\/script>/g;

function appAndDist(app) {
  const root = findClientApp({ app });
  if (!root) throw new Error('未找到 Kimi Code 客户端');
  return { root, dist: distDirOf(root) };
}

function writeIndex(index, html) {
  const temporary = `${index}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, html);
  fs.renameSync(temporary, index);
}

function inject(index, hash) {
  const html = fs.readFileSync(index, 'utf8').replace(TAG_RE, '');
  const tag = `      <script src="/kfp/kfp.js?v=${hash}"></script>`;
  if (!html.includes('</head>')) throw new Error('index.html 缺少 </head>');
  writeIndex(index, html.replace('</head>', `${tag}</head>`));
}

function status(app) {
  const root = findClientApp({ app });
  if (!root) return { ok: true, installed: false, enabled: false, status: 'not-installed' };
  const dist = distDirOf(root);
  const payload = path.join(dist, 'kfp');
  const installed = fs.existsSync(path.join(payload, 'kfp.js'));
  const html = fs.existsSync(path.join(dist, 'index.html')) ? fs.readFileSync(path.join(dist, 'index.html'), 'utf8') : '';
  const enabled = html.includes('/kfp/kfp.js');
  const version = fs.existsSync(path.join(payload, 'VERSION')) ? fs.readFileSync(path.join(payload, 'VERSION'), 'utf8').trim() : '';
  return {
    ok: !installed || Boolean(version),
    installed,
    enabled,
    status: !installed ? 'not-installed' : enabled ? 'enabled' : 'disabled',
    version,
    app: root,
  };
}

function install(app) {
  const { dist } = appAndDist(app);
  const index = path.join(dist, 'index.html');
  const source = path.join(HERE, 'kfp.js');
  if (!fs.existsSync(source)) throw new Error('预览组件缺少 kfp.js');
  if (!fs.existsSync(index)) throw new Error('客户端缺少 index.html');
  const backup = path.join(dist, 'index.html.bak-kfp');
  if (!fs.existsSync(backup)) fs.copyFileSync(index, backup);
  const originalHtml = fs.readFileSync(index, 'utf8');
  const target = path.join(dist, 'kfp');
  const next = path.join(dist, `.kfp-next-${process.pid}`);
  const previous = path.join(dist, `.kfp-previous-${process.pid}`);
  fs.mkdirSync(next, { recursive: true });
  fs.copyFileSync(source, path.join(next, 'kfp.js'));
  if (fs.existsSync(path.join(HERE, 'wasm'))) fs.cpSync(path.join(HERE, 'wasm'), path.join(next, 'wasm'), { recursive: true });
  fs.writeFileSync(path.join(next, 'VERSION'), `${manifest.version}\n`);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0, 8);
  try {
    if (fs.existsSync(target)) fs.renameSync(target, previous);
    fs.renameSync(next, target);
    inject(index, hash);
    fs.rmSync(previous, { recursive: true, force: true });
  } catch (error) {
    writeIndex(index, originalHtml);
    fs.rmSync(target, { recursive: true, force: true });
    if (fs.existsSync(previous)) fs.renameSync(previous, target);
    throw error;
  } finally {
    fs.rmSync(next, { recursive: true, force: true });
  }
}

function snapshot(app, directory) {
  const { dist } = appAndDist(app);
  fs.mkdirSync(directory, { recursive: true });
  if (fs.existsSync(path.join(dist, 'kfp'))) fs.cpSync(path.join(dist, 'kfp'), path.join(directory, 'kfp'), { recursive: true });
  if (fs.existsSync(path.join(dist, 'index.html'))) fs.copyFileSync(path.join(dist, 'index.html'), path.join(directory, 'index.html'));
}

function restore(app, directory) {
  const { dist } = appAndDist(app);
  if (fs.existsSync(path.join(directory, 'kfp'))) {
    fs.rmSync(path.join(dist, 'kfp'), { recursive: true, force: true });
    fs.cpSync(path.join(directory, 'kfp'), path.join(dist, 'kfp'), { recursive: true });
  }
  if (fs.existsSync(path.join(directory, 'index.html'))) fs.copyFileSync(path.join(directory, 'index.html'), path.join(dist, 'index.html'));
}

const args = process.argv.slice(2);
const action = args[0] || 'status';
const app = args.includes('--app') ? args[args.indexOf('--app') + 1] : '';
const snapshotDir = args.includes('--snapshot') ? args[args.indexOf('--snapshot') + 1] : '';
let result;
if (action === 'status') result = status(app);
else if (action === 'install' || action === 'repair') {
  install(app);
  result = status(app);
} else if (action === 'enable') {
  const { dist } = appAndDist(app);
  const source = path.join(dist, 'kfp', 'kfp.js');
  if (!fs.existsSync(source)) throw new Error('预览组件尚未安装');
  inject(path.join(dist, 'index.html'), crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0, 8));
  result = status(app);
} else if (action === 'disable') {
  const { dist } = appAndDist(app);
  const index = path.join(dist, 'index.html');
  if (fs.existsSync(index)) writeIndex(index, fs.readFileSync(index, 'utf8').replace(TAG_RE, ''));
  result = status(app);
} else if (action === 'uninstall') {
  const { dist } = appAndDist(app);
  const index = path.join(dist, 'index.html');
  if (fs.existsSync(index)) writeIndex(index, fs.readFileSync(index, 'utf8').replace(TAG_RE, ''));
  fs.rmSync(path.join(dist, 'kfp'), { recursive: true, force: true });
  result = { ok: true, installed: false, enabled: false };
} else if (action === 'snapshot') {
  snapshot(app, snapshotDir);
  result = { ok: true };
} else if (action === 'restore') {
  restore(app, snapshotDir);
  result = status(app);
} else throw new Error(`未知预览动作：${action}`);
console.log(JSON.stringify(result));
