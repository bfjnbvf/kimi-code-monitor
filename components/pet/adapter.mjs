#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'component.json'), 'utf8'));
const SNAPSHOT_VERSION = 1;

async function importLocal(candidates) {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return import(pathToFileURL(candidate).href);
  }
  throw new Error(`缺少运行模块：${candidates.join(' 或 ')}`);
}

const { managePet, petHome } = await importLocal([
  path.join(HERE, 'pet-manager.mjs'),
  path.resolve(HERE, '../../skill/scripts/pet-manager.mjs'),
]);
const { findClientApp, distDirOf } = await importLocal([
  path.join(HERE, 'client-app.mjs'),
  path.resolve(HERE, '../../src/client-app.mjs'),
]);

const home = petHome();

function options(app) {
  return { home, app };
}

function runtimeDir(app) {
  const root = findClientApp({ app });
  return root ? path.join(distDirOf(root), 'kcm', 'pet') : '';
}

async function status(app) {
  const installed = fs.existsSync(home);
  if (!installed) return { ok: true, installed: false, enabled: false, status: 'not-installed', pets: 0, version: '' };
  const { config, pets } = await managePet('status', '', options(app));
  return {
    ok: true,
    installed: true,
    enabled: config.enabled,
    status: config.enabled ? 'enabled' : 'disabled',
    pets: pets.length,
    version: manifest.version,
  };
}

function markLibraryDisabled() {
  const configFile = path.join(home, 'config.json');
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch {
    config = {};
  }
  config.enabled = false;
  config.revision = Math.max(Date.now(), Number(config.revision) || 0);
  const temporary = `${configFile}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`);
  fs.renameSync(temporary, configFile);
}

function snapshot(app, directory) {
  if (!directory) throw new Error('缺少 --snapshot 目录');
  const runtime = runtimeDir(app);
  fs.mkdirSync(directory, { recursive: true });
  fs.rmSync(path.join(directory, 'snapshot.json'), { force: true });
  const targets = { pets: fs.existsSync(home), runtime: runtime ? fs.existsSync(runtime) : null };
  for (const [name, existed] of [['pets', targets.pets], ['runtime', targets.runtime === true]]) {
    const destination = path.join(directory, name);
    fs.rmSync(destination, { recursive: true, force: true });
    if (existed) fs.cpSync(name === 'pets' ? home : runtime, destination, { recursive: true });
  }
  if (targets.pets) {
    const petsCopy = path.join(directory, 'pets');
    const configFile = path.join(petsCopy, 'config.json');
    const petsFile = path.join(petsCopy, 'pets.json');
    let config = null;
    let pets = null;
    try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { /* 备份副本补齐默认配置 */ }
    try { pets = JSON.parse(fs.readFileSync(petsFile, 'utf8')); } catch { /* 备份副本补齐默认索引 */ }
    if (!config || typeof config !== 'object' || Array.isArray(config) || typeof config.enabled !== 'boolean') {
      fs.writeFileSync(configFile, `${JSON.stringify({ enabled: false, activeId: '', scale: 100, revision: 0 }, null, 2)}\n`);
    }
    if (!Array.isArray(pets)) fs.writeFileSync(petsFile, '[]\n');
  }
  const temporary = path.join(directory, `.snapshot-${process.pid}.json`);
  fs.writeFileSync(temporary, `${JSON.stringify({ version: SNAPSHOT_VERSION, component: 'pet', targets }, null, 2)}\n`);
  fs.renameSync(temporary, path.join(directory, 'snapshot.json'));
}

function readJsonStrict(file, label, { array = false } = {}) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`无效快照：${label} 缺失或损坏（${error.message}）`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) !== array) {
    throw new Error(`无效快照：${label} 格式不正确`);
  }
  return value;
}

function readSnapshot(directory) {
  if (!directory) throw new Error('缺少 --snapshot 目录');
  const meta = readJsonStrict(path.join(directory, 'snapshot.json'), 'snapshot.json');
  if (meta.version !== SNAPSHOT_VERSION || meta.component !== 'pet' || !meta.targets || typeof meta.targets !== 'object') {
    throw new Error('无效快照：不是宠物组件的有效快照');
  }
  const { targets } = meta;
  if (typeof targets.pets !== 'boolean' || (targets.runtime !== null && typeof targets.runtime !== 'boolean')) {
    throw new Error('无效快照：缺少目标存在性记录');
  }
  if (targets.pets) {
    const petsDir = path.join(directory, 'pets');
    if (!fs.existsSync(petsDir) || !fs.statSync(petsDir).isDirectory()) {
      throw new Error('无效快照：备份的宠物库目录缺失');
    }
    const config = readJsonStrict(path.join(petsDir, 'config.json'), 'pets/config.json');
    readJsonStrict(path.join(petsDir, 'pets.json'), 'pets/pets.json', { array: true });
    if (typeof config.enabled !== 'boolean') throw new Error('无效快照：pets/config.json 缺少有效开关');
  }
  if (targets.runtime === true) {
    const runtime = path.join(directory, 'runtime');
    if (!fs.existsSync(runtime) || !fs.statSync(runtime).isDirectory()) {
      throw new Error('无效快照：备份的宠物运行目录缺失');
    }
  }
  return meta;
}

function restorePath(source, destination, existed) {
  if (!existed) {
    fs.rmSync(destination, { recursive: true, force: true });
    return;
  }
  const staged = `${destination}.restore-${process.pid}`;
  fs.rmSync(staged, { recursive: true, force: true });
  try {
    fs.cpSync(source, staged, { recursive: true });
    fs.rmSync(destination, { recursive: true, force: true });
    fs.renameSync(staged, destination);
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

async function restore(app, directory) {
  const meta = readSnapshot(directory);
  const runtime = runtimeDir(app);
  restorePath(path.join(directory, 'pets'), home, meta.targets.pets);
  if (runtime && meta.targets.runtime !== null) {
    restorePath(path.join(directory, 'runtime'), runtime, meta.targets.runtime);
  } else if (runtime && meta.targets.pets) {
    try {
      await managePet('repair', '', options(app));
    } catch (error) {
      if (!/未找到 Kimi Code 客户端|尚未安装面板补丁/.test(error.message)) throw error;
    }
  }
}

function askQuestion(rl, query) {
  return new Promise((resolve, reject) => {
    let settled = false;
    rl.once('close', () => {
      if (!settled) {
        settled = true;
        reject(new Error('输入已关闭，已取消卸载'));
      }
    });
    rl.question(query, (answer) => {
      settled = true;
      resolve(answer);
    });
  });
}

async function confirmDirectUninstall(args) {
  if (args.includes('--yes') || args.includes('--force')) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await askQuestion(rl, '确认卸载宠物？将关闭宠物并永久删除已下载的宠物素材、配置和客户端运行副本 [y/N] ');
    if (!/^(?:y|yes)$/i.test(answer.trim())) throw new Error('已取消卸载，宠物素材未改动');
  } finally {
    rl.close();
  }
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1] || '';
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : '';
}

async function main() {
  const args = process.argv.slice(2);
  const action = args[0] || 'status';
  const app = optionValue(args, '--app');
  const snapshotDir = optionValue(args, '--snapshot');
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
    await confirmDirectUninstall(args);
    if (fs.existsSync(home)) markLibraryDisabled();
    fs.rmSync(home, { recursive: true, force: true });
    const runtime = runtimeDir(app);
    if (runtime) fs.rmSync(runtime, { recursive: true, force: true });
    result = { ok: true, installed: false, enabled: false };
  } else if (action === 'snapshot') {
    snapshot(app, snapshotDir);
    result = { ok: true };
  } else if (action === 'restore') {
    await restore(app, snapshotDir);
    result = await status(app);
  } else throw new Error(`未知宠物动作：${action}`);
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(`FAIL  ${error.message}`);
  process.exitCode = 1;
});
