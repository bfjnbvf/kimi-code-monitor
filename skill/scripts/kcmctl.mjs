#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  compareVersions,
  decideComponents,
  extractPackage,
  installedPath,
  packageUrl,
  parseRegistry,
  readInstalled,
  sha256,
  writeInstalled,
} from '../../src/component-registry.mjs';
import { findClientApp } from '../../src/client-app.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(SCRIPT_DIR, '..');
const REGISTRY_URL = 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/registry.json';

function homeDir() {
  return process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
}

function parseArgs(argv) {
  const result = { action: argv[0] || 'status', id: '', app: '', json: false, all: false, offline: false };
  const positional = argv.slice(1);
  for (let i = 0; i < positional.length; i += 1) {
    const arg = positional[i];
    if (arg === '--json') result.json = true;
    else if (arg === '--all') result.all = true;
    else if (arg === '--offline') result.offline = true;
    else if (arg === '--app') result.app = positional[++i] || '';
    else if (arg.startsWith('--app=')) result.app = arg.slice(6);
    else if (!arg.startsWith('-') && !result.id) result.id = arg;
    else throw new Error(`未知参数：${arg}`);
  }
  return result;
}

async function fetchBytes(url, limit = 512 * 1024 * 1024) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': 'kcm-components' } });
  if (!response.ok) throw new Error(`下载失败（${response.status}）：${url}`);
  const declared = Number(response.headers.get('content-length'));
  if (declared > limit) throw new Error('组件包超过大小限制');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > limit) throw new Error('组件包超过大小限制');
  return bytes;
}

async function loadRegistry() {
  if (process.env.KCM_REGISTRY_FILE) return parseRegistry(fs.readFileSync(process.env.KCM_REGISTRY_FILE, 'utf8'));
  return parseRegistry(new TextDecoder().decode(await fetchBytes(REGISTRY_URL, 2 * 1024 * 1024)));
}

function sourceAdapterDir(id) {
  if (process.env.KCM_COMPONENTS_SRC) return path.join(process.env.KCM_COMPONENTS_SRC, id);
  return path.join(SKILL_ROOT, 'adapters', id);
}

function cachedAdapterDir(id) {
  return path.join(homeDir(), 'kcm', id, 'adapter');
}

function adapterDir(id) {
  const source = sourceAdapterDir(id);
  if (fs.existsSync(path.join(source, 'adapter.mjs')) || fs.existsSync(path.join(source, 'adapter.py'))) return source;
  return cachedAdapterDir(id);
}

function adapterManifest(dir) {
  const file = path.join(dir, 'component.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { adapter: { runtime: 'node', entry: 'adapter.mjs' } };
}

function runAdapter(id, action, { app = '', snapshot = '', dir = '' } = {}) {
  const directory = dir || adapterDir(id);
  const manifest = adapterManifest(directory);
  const runtime = manifest.adapter?.runtime || 'node';
  const entry = manifest.adapter?.entry || (runtime === 'python' ? 'adapter.py' : 'adapter.mjs');
  const executable = runtime === 'python' ? (process.env.KCM_PYTHON || 'python3') : process.execPath;
  const script = path.join(directory, entry);
  if (!fs.existsSync(script)) throw new Error(`组件 ${id} 缺少适配器：${script}`);
  const args = [script, action];
  if (app) args.push('--app', app);
  if (snapshot) args.push('--snapshot', snapshot);
  const output = execFileSync(executable, args, {
    env: { ...process.env, KIMI_CODE_HOME: homeDir() },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const lines = output.trim().split('\n');
  return lines.length && lines.at(-1).trim() ? JSON.parse(lines.at(-1)) : { ok: true };
}

function inspect(id, app = '', dir = '') {
  if (id === 'skill') {
    return { id, ok: true, actual: { ok: true, installed: true, enabled: true, status: 'enabled', version: localSkillVersion() } };
  }
  try {
    const actual = runAdapter(id, 'status', { app, dir });
    return { id, ok: actual.ok !== false, actual };
  } catch (error) {
    return { id, ok: false, actual: { status: 'unknown', error: error.message } };
  }
}

function localSkillVersion() {
  const text = fs.readFileSync(path.join(SKILL_ROOT, 'MAINTENANCE.md'), 'utf8');
  return text.match(/^skill-version:\s*(.+)$/m)?.[1].trim() || '0';
}

export function migrateInstalled(home = '', app = '') {
  const file = installedPath(home);
  if (fs.existsSync(file)) return readInstalled(home);
  const installed = { schemaVersion: 1, components: { skill: { version: localSkillVersion(), enabled: true } } };
  const panel = inspect('panel', app).actual;
  if (panel.installed) installed.components.panel = { version: panel.version, enabled: panel.enabled === true };
  const pet = inspect('pet', app).actual;
  if (pet.installed) installed.components.pet = { version: '1.0.0', enabled: pet.enabled === true };
  const preview = inspect('preview', app).actual;
  if (preview.installed) installed.components.preview = { version: preview.version, enabled: preview.enabled === true };
  if (!process.env.KCM_NO_MIGRATE) writeInstalled(installed, home);
  return installed;
}

async function downloadPackage(registry, id) {
  if (process.env.KCM_PACKAGE_ROOT) {
    return fs.readFileSync(path.join(process.env.KCM_PACKAGE_ROOT, registry.components[id].payload));
  }
  return fetchBytes(packageUrl(registry, id));
}

function installSkill(staging) {
  const source = path.join(staging, 'kimi-code-monitor');
  if (!fs.existsSync(source)) throw new Error('技能包缺少 kimi-code-monitor 目录');
  const parent = path.dirname(SKILL_ROOT);
  const next = fs.mkdtempSync(path.join(parent, '.kcm-skill-next-'));
  const backup = `${SKILL_ROOT}.bak-${Date.now()}`;
  fs.cpSync(source, next, { recursive: true });
  try {
    fs.renameSync(SKILL_ROOT, backup);
    fs.renameSync(next, SKILL_ROOT);
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    if (fs.existsSync(backup) && !fs.existsSync(SKILL_ROOT)) fs.renameSync(backup, SKILL_ROOT);
    throw error;
  } finally {
    fs.rmSync(next, { recursive: true, force: true });
  }
}

async function installOrUpdate(id, app) {
  const registry = await loadRegistry();
  const remote = registry.components[id];
  if (!remote) throw new Error(`注册表中不存在组件：${id}`);
  const installed = migrateInstalled('', app);
  const previous = installed.components[id] || null;
  const enabled = previous ? previous.enabled : id !== 'pet';
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `kcm-${id}-`));
  const staging = path.join(work, 'package');
  const snapshot = path.join(work, 'snapshot');
  try {
    if (previous && id !== 'skill') runAdapter(id, 'snapshot', { app, snapshot });
    const bytes = await downloadPackage(registry, id);
    if (sha256(bytes) !== remote.sha256) throw new Error(`${id} 组件包 SHA-256 不匹配`);
    const manifest = await extractPackage(bytes, staging);
    if (manifest.id !== id || manifest.version !== remote.version) throw new Error(`${id} 包内版本与注册表不一致`);
    if (id === 'skill') installSkill(staging);
    else {
      runAdapter(id, 'install', { app, dir: staging });
      if (!enabled) runAdapter(id, 'disable', { app, dir: staging });
      const check = inspect(id, app, staging);
      if (!check.ok) throw new Error(`${id} 安装后自检失败：${check.actual.error || '状态异常'}`);
      fs.rmSync(cachedAdapterDir(id), { recursive: true, force: true });
      fs.mkdirSync(path.dirname(cachedAdapterDir(id)), { recursive: true });
      fs.cpSync(staging, cachedAdapterDir(id), { recursive: true });
    }
    installed.components[id] = { version: remote.version, enabled };
    writeInstalled(installed);
    return { id, version: remote.version, enabled, previousVersion: previous?.version || null };
  } catch (error) {
    if (previous && id !== 'skill') {
      try { runAdapter(id, 'restore', { app, snapshot }); } catch (restoreError) {
        error.message += `；状态恢复失败：${restoreError.message}`;
      }
    }
    throw error;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function lifecycle(action, id, app) {
  const installed = migrateInstalled('', app);
  if (action === 'uninstall' && id === 'panel') {
    if (fs.existsSync(path.join(homeDir(), 'kcm', 'pets'))) runAdapter('pet', 'uninstall', { app });
    delete installed.components.pet;
  }
  const record = installed.components[id];
  if (!record && action !== 'uninstall') throw new Error(`组件 ${id} 尚未安装`);
  if (action === 'uninstall') runAdapter(id, 'uninstall', { app });
  else if (action === 'enable') runAdapter(id, 'enable', { app });
  else if (action === 'disable') runAdapter(id, 'disable', { app });
  else if (action === 'repair') {
    runAdapter(id, 'install', { app });
    if (!record.enabled) runAdapter(id, 'disable', { app });
  } else throw new Error(`不支持的生命周期动作：${action}`);
  if (action === 'uninstall') {
    delete installed.components[id];
    fs.rmSync(cachedAdapterDir(id), { recursive: true, force: true });
  } else installed.components[id].enabled = action === 'enable' || (action === 'repair' ? record.enabled : action !== 'disable');
  writeInstalled(installed);
  return { id, enabled: installed.components[id]?.enabled ?? null, uninstalled: action === 'uninstall' };
}

function printStatus(result) {
  for (const [id, item] of Object.entries(result.components)) {
    const enabled = item.enabled === null ? '—' : item.enabled ? '开启' : '关闭';
    console.log(`${id}\t${item.status}\t本地 ${item.local || '未安装'}\t远端 ${item.remote}\t${enabled}`);
    if (item.actual && !item.ok) console.log(`  实际状态异常：${item.actual.error || '需要修复'}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.action === 'migrate') {
    const result = migrateInstalled('', args.app);
    console.log(JSON.stringify({ ok: true, file: installedPath(), ...result }, null, 2));
    return;
  }
  if (['install', 'update'].includes(args.action)) {
    if (!args.id && !args.all) throw new Error(`请指定组件 ID 或 --all`);
    const installed = migrateInstalled('', args.app);
    const registry = await loadRegistry();
    const ids = args.all
      ? Object.keys(installed.components).filter((id) => registry.components[id] && compareVersions(installed.components[id].version, registry.components[id].version) < 0)
      : [args.id];
    if (args.action === 'install' && args.id && installed.components[args.id]) throw new Error(`组件 ${args.id} 已安装，请使用 update 或 repair`);
    const results = [];
    for (const id of ids) results.push(await installOrUpdate(id, args.app));
    console.log(JSON.stringify({ ok: true, results }, null, 2));
    return;
  }
  if (['enable', 'disable', 'uninstall', 'repair'].includes(args.action)) {
    if (!args.id) throw new Error(`请指定组件 ID`);
    const result = await lifecycle(args.action, args.id, args.app);
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }
  if (!['status', 'list'].includes(args.action)) throw new Error(`未知动作：${args.action}`);
  const installed = migrateInstalled('', args.app);
  let registry;
  try {
    if (args.offline) throw new Error('offline');
    registry = await loadRegistry();
  } catch (error) {
    if (process.env.KCM_REGISTRY_FILE && !args.offline) throw error;
    registry = {
      schemaVersion: 1,
      components: Object.fromEntries(Object.entries(installed.components).map(([id, record]) => [id, {
        version: record.version,
        ref: '0'.repeat(40),
        payload: `${id}.zip`,
        sha256: '0'.repeat(64),
        changelog: `components/${id}/CHANGELOG.md`,
      }])),
    };
  }
  const components = decideComponents(registry, installed);
  for (const id of Object.keys(components)) {
    if (installed.components[id]) components[id] = { ...components[id], ...inspect(id, args.app) };
  }
  const result = { ok: true, file: installedPath(), components };
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else printStatus(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`FAIL  ${error.message}`);
    process.exitCode = 1;
  });
}
