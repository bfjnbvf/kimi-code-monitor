#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findClientApp, distDirOf, readPanelVersion } from './client-app.mjs';
import { stripLoaderTagLines } from './html.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function appAndDist(app) {
  const root = findClientApp({ app });
  if (!root) throw new Error('未找到 Kimi Code 客户端');
  return { root, dist: distDirOf(root) };
}

function installer(action, app) {
  const args = [path.join(HERE, 'install.mjs')];
  if (action === 'uninstall') args.push('--uninstall');
  if (app) args.push('--app', app);
  execFileSync(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'] });
}

function install(app) {
  const args = [path.join(HERE, 'install.mjs')];
  if (app) args.push('--app', app);
  execFileSync(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'] });
}

function disable(app) {
  const { dist } = appAndDist(app);
  const index = path.join(dist, 'index.html');
  if (!fs.existsSync(index)) return;
  const html = stripLoaderTagLines(fs.readFileSync(index, 'utf8'));
  const temporary = `${index}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, html);
  fs.renameSync(temporary, index);
}

function status(app) {
  const root = findClientApp({ app });
  if (!root) return { ok: true, installed: false, enabled: false, status: 'not-installed' };
  const dist = distDirOf(root);
  const payload = path.join(dist, 'kcm');
  const version = readPanelVersion(root);
  const html = fs.existsSync(path.join(dist, 'index.html')) ? fs.readFileSync(path.join(dist, 'index.html'), 'utf8') : '';
  const enabled = html.includes('/kcm/loader.js');
  const installed = fs.existsSync(payload);
  return {
    ok: version.status !== 'unknown' && (!enabled || installed),
    installed,
    enabled,
    status: !installed ? 'not-installed' : enabled ? 'enabled' : 'disabled',
    version: version.version,
    app: root,
  };
}

function snapshot(app, directory) {
  const { dist } = appAndDist(app);
  fs.mkdirSync(directory, { recursive: true });
  if (fs.existsSync(path.join(dist, 'kcm'))) fs.cpSync(path.join(dist, 'kcm'), path.join(directory, 'kcm'), { recursive: true });
  if (fs.existsSync(path.join(dist, 'index.html'))) fs.copyFileSync(path.join(dist, 'index.html'), path.join(directory, 'index.html'));
}

function restore(app, directory) {
  const { dist } = appAndDist(app);
  if (fs.existsSync(path.join(directory, 'kcm'))) {
    fs.rmSync(path.join(dist, 'kcm'), { recursive: true, force: true });
    fs.cpSync(path.join(directory, 'kcm'), path.join(dist, 'kcm'), { recursive: true });
  }
  if (fs.existsSync(path.join(directory, 'index.html'))) fs.copyFileSync(path.join(directory, 'index.html'), path.join(dist, 'index.html'));
}

const args = process.argv.slice(2);
const action = args[0] || 'status';
const app = args.includes('--app') ? args[args.indexOf('--app') + 1] : '';
const snapshotDir = args.includes('--snapshot') ? args[args.indexOf('--snapshot') + 1] : '';
let result;
if (action === 'status') result = status(app);
else if (action === 'install' || action === 'enable' || action === 'repair') {
  install(app);
  result = status(app);
} else if (action === 'disable') {
  disable(app);
  result = status(app);
} else if (action === 'uninstall') {
  installer(action, app);
  result = { ok: true, installed: false, enabled: false };
} else if (action === 'snapshot') {
  snapshot(app, snapshotDir);
  result = { ok: true };
} else if (action === 'restore') {
  restore(app, snapshotDir);
  result = status(app);
} else throw new Error(`未知面板动作：${action}`);
console.log(JSON.stringify(result));
