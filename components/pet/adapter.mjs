#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { managePet, petHome } from './pet-manager.mjs';
import { findClientApp, distDirOf } from './client-app.mjs';

const home = petHome();

function options(app) {
  return { home, app };
}

async function status(app) {
  const installed = fs.existsSync(home);
  if (!installed) return { ok: true, installed: false, enabled: false, status: 'not-installed', pets: 0 };
  const { config, pets } = await managePet('status', '', options(app));
  return { ok: true, installed: true, enabled: config.enabled, status: config.enabled ? 'enabled' : 'disabled', pets: pets.length };
}

const args = process.argv.slice(2);
const action = args[0] || 'status';
const app = args.includes('--app') ? args[args.indexOf('--app') + 1] : '';
const snapshotDir = args.includes('--snapshot') ? args[args.indexOf('--snapshot') + 1] : '';
let result;
if (action === 'status') result = await status(app);
else if (action === 'install' || action === 'repair') {
  if (fs.existsSync(home)) await managePet('repair', '', options(app));
  result = await status(app);
} else if (action === 'enable') {
  const current = await managePet('enable', '', options(app));
  if (current.needsInstall) throw new Error('尚未下载宠物，请先安装一只宠物');
  result = await status(app);
} else if (action === 'disable') {
  if (fs.existsSync(home)) await managePet('disable', '', options(app));
  result = await status(app);
} else if (action === 'uninstall') {
  if (fs.existsSync(home)) await managePet('disable', '', options(app));
  fs.rmSync(home, { recursive: true, force: true });
  const root = findClientApp({ app });
  if (root) fs.rmSync(path.join(distDirOf(root), 'kcm', 'pet'), { recursive: true, force: true });
  result = { ok: true, installed: false, enabled: false };
} else if (action === 'snapshot') {
  fs.mkdirSync(snapshotDir, { recursive: true });
  if (fs.existsSync(home)) fs.cpSync(home, path.join(snapshotDir, 'pets'), { recursive: true });
  result = { ok: true };
} else if (action === 'restore') {
  fs.rmSync(home, { recursive: true, force: true });
  if (fs.existsSync(path.join(snapshotDir, 'pets'))) fs.cpSync(path.join(snapshotDir, 'pets'), home, { recursive: true });
  if (fs.existsSync(home)) await managePet('repair', '', options(app));
  result = await status(app);
} else throw new Error(`未知宠物动作：${action}`);
console.log(JSON.stringify(result));
