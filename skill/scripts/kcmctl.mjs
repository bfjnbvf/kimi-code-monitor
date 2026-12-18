#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertValidComponentId,
  compareVersions,
  decideComponents,
  extractPackage,
  getComponent,
  installedPath,
  isSafeRelativePath,
  packageUrl,
  parseRegistry,
  readInstalled,
  sha256,
  writeInstalled,
} from '../../src/component-registry.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(SKILL_ROOT, '..');
const REGISTRY_URL = 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/registry.json';
const DEFAULT_ADAPTER_TIMEOUT_MS = 120_000;
const FETCH_TIMEOUT_MS = 30_000;

function homeDir() {
  return process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function isInsideDirectory(base, target) {
  const relative = path.relative(path.resolve(base), path.resolve(target));
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function parseArgs(argv) {
  const result = { action: argv[0] || 'status', id: '', app: '', json: false, all: false, offline: false };
  const positional = argv.slice(1);
  for (let i = 0; i < positional.length; i += 1) {
    const arg = positional[i];
    if (arg === '--json') result.json = true;
    else if (arg === '--all') result.all = true;
    else if (arg === '--offline') result.offline = true;
    else if (arg === '--app') {
      if (i + 1 >= positional.length || positional[i + 1].startsWith('--')) throw new Error('--app 缺少客户端目录');
      result.app = positional[++i];
    } else if (arg.startsWith('--app=')) result.app = arg.slice(6);
    else if (!arg.startsWith('-') && !result.id) result.id = arg;
    else throw new Error(`未知参数：${arg}`);
  }
  if (result.id) assertValidComponentId(result.id);
  if (result.all && result.id) throw new Error('不能同时指定组件 ID 和 --all');
  return result;
}

export async function fetchBytes(url, limit = 512 * 1024 * 1024) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'kcm-components' },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`下载失败（${response.status}）：${url}`);
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > limit) {
      controller.abort();
      await response.body?.cancel().catch(() => {});
      throw new Error('组件包超过大小限制');
    }
    if (!response.body) {
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > limit) throw new Error('组件包超过大小限制');
      return new Uint8Array(buffer);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        total += value.byteLength;
        if (total > limit) {
          controller.abort();
          await reader.cancel(new Error('组件包超过大小限制')).catch(() => {});
          throw new Error('组件包超过大小限制');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } catch (error) {
    if (timedOut) throw new Error(`下载超时（${FETCH_TIMEOUT_MS / 1000} 秒）：${url}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function loadRegistry() {
  if (process.env.KCM_REGISTRY_FILE) return parseRegistry(fs.readFileSync(process.env.KCM_REGISTRY_FILE, 'utf8'));
  return parseRegistry(new TextDecoder().decode(await fetchBytes(REGISTRY_URL, 2 * 1024 * 1024)));
}

function adapterManifest(dir) {
  const file = path.join(dir, 'component.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { adapter: { runtime: 'node', entry: 'adapter.mjs' } };
}

function hasAdapterFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    const manifest = adapterManifest(dir);
    const entry = manifest?.adapter?.entry;
    if (typeof entry !== 'string' || !entry) return false;
    if (entry.startsWith('builtin:')) return true;
    return isSafeRelativePath(entry) && fs.existsSync(path.resolve(dir, entry));
  } catch {
    return false;
  }
}

function cachedAdapterDir(id) {
  assertValidComponentId(id);
  return path.join(homeDir(), 'kcm', id, 'adapter');
}

function cachedAdapterForVersion(id, version) {
  if (!version) return '';
  const dir = cachedAdapterDir(id);
  if (!hasAdapterFiles(dir)) return '';
  try {
    const manifest = adapterManifest(dir);
    return manifest.version === version ? dir : '';
  } catch {
    return '';
  }
}

function bootstrapAdapterDir(id) {
  const bundled = path.join(SKILL_ROOT, 'adapters', id);
  if (hasAdapterFiles(bundled)) return bundled;
  const source = path.join(REPO_ROOT, 'components', id);
  if (hasAdapterFiles(source)) return source;
  return '';
}

export function resolveAdapterDir(id, version = '') {
  assertValidComponentId(id);
  if (process.env.KCM_COMPONENTS_SRC) {
    const development = path.join(process.env.KCM_COMPONENTS_SRC, id);
    if (hasAdapterFiles(development)) return development;
  }
  return cachedAdapterForVersion(id, version) || bootstrapAdapterDir(id);
}

function adapterTimeout() {
  const configured = Number(process.env.KCM_ADAPTER_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_ADAPTER_TIMEOUT_MS;
}

export function runAdapter(id, action, { app = '', snapshot = '', dir = '', version = '', home = '' } = {}) {
  assertValidComponentId(id);
  const directory = dir ? path.resolve(dir) : resolveAdapterDir(id, version);
  if (!directory || !fs.existsSync(directory)) throw new Error(`组件 ${id} 缺少适配器`);
  const manifest = adapterManifest(directory);
  const runtime = manifest.adapter?.runtime || 'node';
  const entry = manifest.adapter?.entry || (runtime === 'python' ? 'adapter.py' : 'adapter.mjs');
  if (entry.startsWith('builtin:')) throw new Error(`组件 ${id} 是内置组件，无需调用外部适配器`);
  if (!isSafeRelativePath(entry)) throw new Error(`组件 ${id} 适配器入口路径无效：${entry}`);
  if (runtime !== 'node' && runtime !== 'python') throw new Error(`组件 ${id} 适配器运行时不支持：${runtime}`);
  const executable = runtime === 'python' ? (process.env.KCM_PYTHON || 'python3') : process.execPath;
  const script = path.resolve(directory, entry);
  if (!isInsideDirectory(directory, script)) throw new Error(`组件 ${id} 适配器入口越界：${entry}`);
  if (!fs.existsSync(script)) throw new Error(`组件 ${id} 缺少适配器：${script}`);
  const args = [script, action];
  if (app) args.push('--app', app);
  if (snapshot) args.push('--snapshot', snapshot);
  const output = execFileSync(executable, args, {
    env: { ...process.env, KIMI_CODE_HOME: home || homeDir() },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: adapterTimeout(),
    killSignal: 'SIGKILL',
  });
  const lines = output.trim().split('\n');
  return lines.length && lines.at(-1).trim() ? JSON.parse(lines.at(-1)) : { ok: true };
}

function inspect(id, app = '', dir = '', version = '') {
  if (id === 'skill') {
    return { id, ok: true, actual: { ok: true, installed: true, enabled: true, status: 'enabled', version: localSkillVersion() } };
  }
  try {
    const actual = runAdapter(id, 'status', { app, dir, version });
    return { id, ok: actual.ok !== false, actual };
  } catch (error) {
    return { id, ok: false, actual: { status: 'unknown', error: error.message } };
  }
}

function localSkillVersion() {
  const text = fs.readFileSync(path.join(SKILL_ROOT, 'MAINTENANCE.md'), 'utf8');
  return text.match(/^skill-version:\s*(.+)$/m)?.[1].trim() || '0';
}

function adapterManifestVersion(id) {
  const dir = resolveAdapterDir(id);
  if (!dir) return '';
  try {
    const version = adapterManifest(dir).version;
    return /^\d+(?:\.\d+)*$/.test(version || '') ? version : '';
  } catch {
    return '';
  }
}

export function migrateInstalled(home = '', app = '') {
  const file = installedPath(home);
  if (fs.existsSync(file)) return readInstalled(home);
  const installed = { schemaVersion: 1, components: { skill: { version: localSkillVersion(), enabled: true } } };
  const panel = inspect('panel', app).actual;
  if (panel.installed && /^\d+(?:\.\d+)*$/.test(panel.version || '')) {
    setOwn(installed.components, 'panel', { version: panel.version, enabled: panel.enabled === true });
  }
  const pet = inspect('pet', app).actual;
  const petVersion = adapterManifestVersion('pet');
  if (pet.installed && petVersion) {
    setOwn(installed.components, 'pet', { version: petVersion, enabled: pet.enabled === true });
  }
  const preview = inspect('preview', app).actual;
  if (preview.installed && /^\d+(?:\.\d+)*$/.test(preview.version || '')) {
    setOwn(installed.components, 'preview', { version: preview.version, enabled: preview.enabled === true });
  }
  if (!process.env.KCM_NO_MIGRATE) writeInstalled(installed, home);
  return installed;
}

async function downloadPackage(registry, id) {
  const component = getComponent(registry.components, id);
  if (!component) throw new Error(`注册表中不存在组件：${id}`);
  if (process.env.KCM_PACKAGE_ROOT) {
    if (!isSafeRelativePath(component.payload, { zip: true })) throw new Error(`${id} payload 必须是安全的 ZIP 路径`);
    const root = path.resolve(process.env.KCM_PACKAGE_ROOT);
    const file = path.resolve(root, component.payload);
    if (!isInsideDirectory(root, file)) throw new Error(`${id} 组件包路径越界`);
    return fs.readFileSync(file);
  }
  return fetchBytes(packageUrl(registry, id));
}

function installSkill(staging, fsImpl = fs) {
  const nested = path.join(staging, 'kimi-code-monitor');
  const source = fsImpl.existsSync(path.join(staging, 'MAINTENANCE.md')) ? staging : nested;
  if (!fsImpl.existsSync(path.join(source, 'MAINTENANCE.md')) || !fsImpl.existsSync(path.join(source, 'scripts', 'kcmctl.mjs'))) {
    throw new Error('技能包缺少 kimi-code-monitor 目录或核心文件');
  }
  const targetRoot = fsImpl.existsSync(SKILL_ROOT) ? fsImpl.realpathSync(SKILL_ROOT) : SKILL_ROOT;
  const parent = path.dirname(targetRoot);
  const work = fsImpl.mkdtempSync(path.join(parent, '.kcm-skill-next-'));
  const next = path.join(work, 'skill');
  const backup = `${targetRoot}.bak-${Date.now()}`;
  try {
    fsImpl.cpSync(source, next, { recursive: true });
    if (!fsImpl.existsSync(path.join(next, 'scripts', 'kcmctl.mjs'))) throw new Error('技能包暂存校验失败');
    fsImpl.renameSync(targetRoot, backup);
    try {
      fsImpl.renameSync(next, targetRoot);
    } catch (error) {
      fsImpl.renameSync(backup, targetRoot);
      throw error;
    }
    fsImpl.rmSync(backup, { recursive: true, force: true });
  } finally {
    fsImpl.rmSync(work, { recursive: true, force: true });
  }
}

export async function installOrUpdate(id, app, { fsImpl = fs } = {}) {
  assertValidComponentId(id);
  const registry = await loadRegistry();
  const remote = getComponent(registry.components, id);
  if (!remote) throw new Error(`注册表中不存在组件：${id}`);
  const installed = migrateInstalled('', app);
  const previous = getComponent(installed.components, id);
  const work = fsImpl.mkdtempSync(path.join(os.tmpdir(), `kcm-${id}-`));
  const staging = path.join(work, 'package');
  const snapshot = path.join(work, 'snapshot');
  const cacheDir = id === 'skill' ? '' : cachedAdapterDir(id);
  const cacheParent = cacheDir ? path.dirname(cacheDir) : '';
  const nextCache = cacheDir ? path.join(cacheParent, `.adapter-next-${process.pid}`) : '';
  const cacheBackup = path.join(work, 'cache-backup');
  const previousAdapterDir = id === 'skill' ? '' : resolveAdapterDir(id, previous?.version || '');
  const rollbackAdapterDir = previousAdapterDir || staging;
  let snapshotTaken = false;
  let cacheBackedUp = false;
  let cacheSwapStarted = false;
  try {
    const bytes = await downloadPackage(registry, id);
    if (sha256(bytes) !== remote.sha256) throw new Error(`${id} 组件包 SHA-256 不匹配`);
    const manifest = await extractPackage(bytes, staging);
    if (manifest.id !== id || manifest.version !== remote.version) throw new Error(`${id} 包内版本与注册表不一致`);
    const enabled = id === 'skill' ? true : previous ? previous.enabled === true : manifest.defaultEnabled === true;
    if (id === 'skill') {
      installSkill(staging, fsImpl);
    } else {
      runAdapter(id, 'snapshot', { app, snapshot, dir: rollbackAdapterDir });
      snapshotTaken = true;
      runAdapter(id, 'install', { app, dir: staging });
      if (!enabled) runAdapter(id, 'disable', { app, dir: staging });
      const check = inspect(id, app, staging);
      if (!check.ok) throw new Error(`${id} 安装后自检失败：${check.actual.error || '状态异常'}`);
      if (typeof check.actual.enabled === 'boolean' && check.actual.enabled !== enabled) {
        throw new Error(`${id} 安装后开关状态不符：期望${enabled ? '开启' : '关闭'}`);
      }
      fsImpl.rmSync(nextCache, { recursive: true, force: true });
      fsImpl.mkdirSync(cacheParent, { recursive: true });
      fsImpl.cpSync(staging, nextCache, { recursive: true });
      if (fsImpl.existsSync(cacheDir)) {
        fsImpl.cpSync(cacheDir, cacheBackup, { recursive: true });
        cacheBackedUp = true;
      }
      cacheSwapStarted = true;
      fsImpl.rmSync(cacheDir, { recursive: true, force: true });
      fsImpl.renameSync(nextCache, cacheDir);
    }
    setOwn(installed.components, id, { version: remote.version, enabled });
    writeInstalled(installed);
    return { id, version: remote.version, enabled, previousVersion: previous?.version || null };
  } catch (error) {
    if (cacheSwapStarted) {
      try {
        fsImpl.rmSync(cacheDir, { recursive: true, force: true });
        if (cacheBackedUp) fsImpl.cpSync(cacheBackup, cacheDir, { recursive: true });
      } catch (cacheError) {
        error.message += `；适配器缓存恢复失败：${cacheError.message}`;
      }
    }
    if (snapshotTaken) {
      try {
        runAdapter(id, 'restore', { app, snapshot, dir: rollbackAdapterDir });
      } catch (restoreError) {
        error.message += `；状态恢复失败：${restoreError.message}`;
      }
    }
    throw error;
  } finally {
    if (nextCache) fsImpl.rmSync(nextCache, { recursive: true, force: true });
    fsImpl.rmSync(work, { recursive: true, force: true });
  }
}

function skillLifecycle(action, installed) {
  const version = localSkillVersion();
  if (action === 'enable') {
    setOwn(installed.components, 'skill', { version, enabled: true });
    writeInstalled(installed);
    return { id: 'skill', enabled: true, alreadyEnabled: true, uninstalled: false };
  }
  if (action === 'disable') throw new Error('内置管理技能始终启用，不能关闭（disable 不适用于 skill）');
  if (action === 'uninstall') throw new Error('内置管理技能不能通过 kcmctl 卸载；如需移除请手动删除技能目录');
  if (action === 'repair') {
    setOwn(installed.components, 'skill', { version, enabled: true });
    writeInstalled(installed);
    return { id: 'skill', enabled: true, builtin: true, uninstalled: false };
  }
  throw new Error(`不支持的生命周期动作：${action}`);
}

async function lifecycle(action, id, app) {
  assertValidComponentId(id);
  const installed = migrateInstalled('', app);
  if (id === 'skill') return skillLifecycle(action, installed);
  if (action === 'uninstall' && id === 'panel') {
    const petRecord = getComponent(installed.components, 'pet');
    if (petRecord || fs.existsSync(path.join(homeDir(), 'kcm', 'pets'))) {
      runAdapter('pet', 'uninstall', { app, version: petRecord?.version || '' });
    }
    delete installed.components.pet;
    fs.rmSync(cachedAdapterDir('pet'), { recursive: true, force: true });
  }
  const record = getComponent(installed.components, id);
  if (!record && action !== 'uninstall') throw new Error(`组件 ${id} 尚未安装`);
  const version = record?.version || '';
  if (action === 'uninstall') runAdapter(id, 'uninstall', { app, version });
  else if (action === 'enable') runAdapter(id, 'enable', { app, version });
  else if (action === 'disable') runAdapter(id, 'disable', { app, version });
  else if (action === 'repair') {
    const dir = resolveAdapterDir(id, version);
    if (!dir) throw new Error(`组件 ${id} 缺少可用适配器，请重新安装`);
    runAdapter(id, 'install', { app, dir });
    if (!record.enabled) runAdapter(id, 'disable', { app, dir });
    const check = inspect(id, app, dir);
    if (!check.ok) throw new Error(`${id} 修复后自检失败：${check.actual.error || '状态异常'}`);
    if (typeof check.actual.enabled === 'boolean' && check.actual.enabled !== record.enabled) {
      throw new Error(`${id} 修复后开关状态不符：期望${record.enabled ? '开启' : '关闭'}`);
    }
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

function reexecUpdatedSkill(args, remainingUpdates) {
  if (process.env.KCM_SKILL_UPDATED_REEXEC || remainingUpdates === 0) return false;
  const nextScript = path.join(SKILL_ROOT, 'scripts', 'kcmctl.mjs');
  if (!fs.existsSync(nextScript)) return false;
  const forward = ['update', '--all'];
  if (args.app) forward.push('--app', args.app);
  if (args.json) forward.push('--json');
  const output = execFileSync(process.execPath, [nextScript, ...forward], {
    env: { ...process.env, KCM_SKILL_UPDATED_REEXEC: '1' },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: adapterTimeout() * Math.max(1, remainingUpdates),
    killSignal: 'SIGKILL',
  });
  process.stdout.write(output);
  return true;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.action === 'migrate') {
    const result = migrateInstalled('', args.app);
    console.log(JSON.stringify({ ok: true, file: installedPath(), ...result }, null, 2));
    return;
  }
  if (args.action === 'install' && args.all) {
    throw new Error('不支持 install --all：新组件不会批量自动安装，请确认后逐个指定组件 ID（kcmctl.mjs install <id>）');
  }
  if (['install', 'update'].includes(args.action)) {
    if (!args.id && !args.all) throw new Error(args.action === 'install' ? '请指定要安装的组件 ID' : '请指定组件 ID 或 --all');
    const installed = migrateInstalled('', args.app);
    if (args.action === 'install' && getComponent(installed.components, args.id)) {
      throw new Error(`组件 ${args.id} 已安装，请使用 update 或 repair`);
    }
    if (args.action === 'update' && args.id && !getComponent(installed.components, args.id)) {
      throw new Error(`组件 ${args.id} 尚未安装，请使用 install 安装`);
    }
    const registry = await loadRegistry();
    const ids = args.all
      ? Object.keys(installed.components).filter((id) => {
        const remote = getComponent(registry.components, id);
        const local = getComponent(installed.components, id);
        return Boolean(remote && local && compareVersions(local.version, remote.version) < 0);
      })
      : [args.id];
    ids.sort((left, right) => (left === 'skill' ? -1 : right === 'skill' ? 1 : 0));
    const results = [];
    for (let index = 0; index < ids.length; index += 1) {
      const result = await installOrUpdate(ids[index], args.app);
      results.push(result);
      if (ids[index] === 'skill' && args.all && reexecUpdatedSkill(args, ids.length - index - 1)) return;
    }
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
    if (getComponent(installed.components, id)) {
      components[id] = { ...components[id], ...inspect(id, args.app, '', components[id].local) };
    }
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
