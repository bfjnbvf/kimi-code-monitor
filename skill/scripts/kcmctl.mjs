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
  componentPayloadPath,
  packageUrl,
  parseRegistry,
  readInstalled,
  sha256,
  writeInstalled,
} from '../../src/component-registry.mjs';
import { findClientApp, distDirOf, readPanelVersion } from '../../src/client-app.mjs';
import {
  assertReloadMode,
  collectWipedComponentIds,
  disableSelfhealAgent,
  enableSelfhealAgent,
  executeSelfhealReload,
  getFrontmostApp,
  getSelfhealStatus,
  acquireTickLock,
  releaseTickLock,
  planSelfhealReload,
  selfhealPaths,
  writeLastTick,
} from '../../src/selfheal.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(SKILL_ROOT, '..');
const REGISTRY_URL = 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/registry.json';
const DEFAULT_ADAPTER_TIMEOUT_MS = 120_000;
const FETCH_TIMEOUT_MS = 30_000;
// 一次性兼容代码：旧版（没有 installed.json）宠物没有组件版本号，迁移时先记为 1.0.0。
// 后续版本删除旧版迁移逻辑时一并删除。
const LEGACY_PET_VERSION = '1.0.0';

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
  const result = { action: argv[0] || 'status', id: '', app: '', json: false, all: false, offline: false, reload: '' };
  const positional = argv.slice(1);
  for (let i = 0; i < positional.length; i += 1) {
    const arg = positional[i];
    if (arg === '--json') result.json = true;
    else if (arg === '--all') result.all = true;
    else if (arg === '--offline') result.offline = true;
    else if (arg === '--reload') {
      if (i + 1 >= positional.length || positional[i + 1].startsWith('--')) throw new Error('--reload 缺少模式');
      result.reload = positional[++i];
    } else if (arg.startsWith('--reload=')) result.reload = arg.slice(9);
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

export function resolveAdapterDir(id, version = '') {
  assertValidComponentId(id);
  if (process.env.KCM_COMPONENTS_SRC) {
    const development = path.join(process.env.KCM_COMPONENTS_SRC, id);
    if (hasAdapterFiles(development)) return development;
  }
  return cachedAdapterForVersion(id, version);
}

function adapterTimeout() {
  const configured = Number(process.env.KCM_ADAPTER_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_ADAPTER_TIMEOUT_MS;
}

export function resolvePythonRuntime({ platform = process.platform, env = process.env, probe } = {}) {
  const check = probe || ((executable, prefix) => {
    execFileSync(executable, [...prefix, '-c', 'import sys; assert sys.version_info >= (3, 9)'], {
      stdio: 'ignore', timeout: 5_000, windowsHide: true,
    });
  });
  if (env.KCM_PYTHON) {
    check(env.KCM_PYTHON, []);
    return { executable: env.KCM_PYTHON, prefix: [] };
  }
  const candidates = platform === 'win32'
    ? [['python3', []], ['python', []], ['py', ['-3']]]
    : [['python3', []]];
  for (const [executable, prefix] of candidates) {
    try {
      check(executable, prefix);
      return { executable, prefix };
    } catch {
      // 尝试下一个系统 Python 入口
    }
  }
  throw new Error('Python 组件需要 Python 3.9+（含 SQLite FTS5 trigram）；请安装后重试，或用 KCM_PYTHON 指定解释器');
}

export function runAdapter(id, action, { app = '', snapshot = '', dir = '', version = '', home = '' } = {}) {
  assertValidComponentId(id);
  const directory = dir ? path.resolve(dir) : resolveAdapterDir(id, version);
  if (!directory || !fs.existsSync(directory)) throw new Error(`组件 ${id} 缺少适配器缓存，请更新或修复`);
  const manifest = adapterManifest(directory);
  const runtime = manifest.adapter?.runtime || 'node';
  const entry = manifest.adapter?.entry || (runtime === 'python' ? 'adapter.py' : 'adapter.mjs');
  if (entry.startsWith('builtin:')) throw new Error(`组件 ${id} 是内置组件，无需调用外部适配器`);
  if (!isSafeRelativePath(entry)) throw new Error(`组件 ${id} 适配器入口路径无效：${entry}`);
  if (runtime !== 'node' && runtime !== 'python') throw new Error(`组件 ${id} 适配器运行时不支持：${runtime}`);
  const python = runtime === 'python' ? resolvePythonRuntime() : null;
  const executable = python ? python.executable : process.execPath;
  const script = path.resolve(directory, entry);
  if (!isInsideDirectory(directory, script)) throw new Error(`组件 ${id} 适配器入口越界：${entry}`);
  if (!fs.existsSync(script)) throw new Error(`组件 ${id} 缺少适配器：${script}`);
  const args = [...(python?.prefix || []), script, action];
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
  for (const file of [path.join(SKILL_ROOT, 'component.json'), path.join(REPO_ROOT, 'components', 'skill', 'component.json')]) {
    try {
      const version = JSON.parse(fs.readFileSync(file, 'utf8')).version;
      if (/^\d+(?:\.\d+)*$/.test(version || '')) return version;
    } catch {
      // 继续尝试下一个位置
    }
  }
  return '0';
}

// 一次性兼容代码：识别旧版（v3.8.x，无 installed.json）已开启或已下载的宠物长期库与运行文件。
// 仅用于把旧版宠物状态纳入组件管理，后续版本删除旧版迁移逻辑时一并删除。
function detectLegacyPet(home, dist) {
  const root = home || homeDir();
  const petsDir = path.join(root, 'kcm', 'pets');
  const hasConfig = fs.existsSync(path.join(petsDir, 'config.json'));
  const hasPets = fs.existsSync(path.join(petsDir, 'pets.json'));
  let hasAssets = false;
  try {
    hasAssets = fs.existsSync(path.join(petsDir, 'assets')) && fs.readdirSync(path.join(petsDir, 'assets')).length > 0;
  } catch {
    hasAssets = false;
  }
  const runtimeDir = path.join(dist, 'kcm', 'pet');
  const hasRuntimeAsset = fs.existsSync(path.join(runtimeDir, 'active.webp'));
  if (!hasConfig && !hasPets && !hasAssets && !hasRuntimeAsset) return null;
  let enabled = false;
  if (hasConfig) {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(petsDir, 'config.json'), 'utf8'));
      if (typeof config?.enabled === 'boolean') enabled = config.enabled;
    } catch {
      enabled = false;
    }
  } else {
    try {
      const runtime = fs.readFileSync(path.join(runtimeDir, 'config.js'), 'utf8');
      if (/["']?enabled["']?\s*:\s*true/.test(runtime)) enabled = true;
    } catch {
      enabled = false;
    }
  }
  return { version: LEGACY_PET_VERSION, enabled };
}

// 一次性兼容代码：首次生成 installed.json 时迁移旧版已安装的面板与宠物状态，避免重新下载和丢失开关/素材。
// 旧版用户完成迁移后，本段迁移逻辑计划在后续版本删除。
function migrateV1Installed(file, home) {
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!legacy.components || typeof legacy.components !== 'object' || Array.isArray(legacy.components)) {
    throw new Error('旧版 installed.json 格式无效');
  }
  const installed = { schemaVersion: 2, components: {} };
  for (const [id, record] of Object.entries(legacy.components || {})) {
    assertValidComponentId(id);
    if (!record || typeof record !== 'object' || typeof record.enabled !== 'boolean') {
      throw new Error(`旧版组件记录无效：${id}`);
    }
    setOwn(installed.components, id, { version: record.version, status: record.enabled ? 'enabled' : 'disabled' });
  }
  const backup = `${file}.bak-v1`;
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  writeInstalled(installed, home);
  return installed;
}

export function migrateInstalled(home = '', app = '') {
  const file = installedPath(home);
  if (fs.existsSync(file)) {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    return current.schemaVersion === 1 ? migrateV1Installed(file, home) : readInstalled(home);
  }
  const installed = { schemaVersion: 2, components: { skill: { version: localSkillVersion(), status: 'enabled' } } };
  const root = findClientApp({ app });
  if (root) {
    const dist = distDirOf(root);
    const panelDir = path.join(dist, 'kcm');
    if (fs.existsSync(path.join(panelDir, 'loader.js')) || fs.existsSync(path.join(panelDir, 'VERSION'))) {
      const panelInfo = readPanelVersion(root);
      const version = panelInfo.status === 'installed' ? panelInfo.version : '0.0.0';
      const index = path.join(dist, 'index.html');
      const html = fs.existsSync(index) ? fs.readFileSync(index, 'utf8') : '';
      setOwn(installed.components, 'panel', { version, status: html.includes('/kcm/loader.js') ? 'enabled' : 'disabled' });
      const pet = detectLegacyPet(home, dist);
      if (pet) setOwn(installed.components, 'pet', { version: pet.version, status: pet.enabled ? 'enabled' : 'disabled' });
    }
  }
  if (!process.env.KCM_NO_MIGRATE) writeInstalled(installed, home);
  return installed;
}

async function downloadPackage(registry, id) {
  const component = getComponent(registry.components, id);
  if (!component) throw new Error(`注册表中不存在组件：${id}`);
  if (process.env.KCM_PACKAGE_ROOT) {
    const relative = componentPayloadPath(component.url);
    const root = path.resolve(process.env.KCM_PACKAGE_ROOT);
    const file = path.resolve(root, relative);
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

function installedRecord(installed, id) {
  const record = getComponent(installed.components, id);
  return record && record.status !== 'declined' ? record : null;
}

function assertRequirements(id, remote, installed) {
  for (const dependency of Array.isArray(remote.requires) ? remote.requires : []) {
    if (!installedRecord(installed, dependency)) {
      throw new Error(`组件 ${id} 依赖 ${dependency}，请先安装 ${dependency}`);
    }
  }
}

async function downloadVerifiedPackage(registry, id, remote, staging) {
  const bytes = await downloadPackage(registry, id);
  if (sha256(bytes) !== remote.sha256) throw new Error(`${id} 组件包 SHA-256 不匹配`);
  const manifest = await extractPackage(bytes, staging);
  if (manifest.id !== id || manifest.version !== remote.version) throw new Error(`${id} 包内版本与注册表不一致`);
  return manifest;
}

function swapAdapterCache(id, staging, work, fsImpl) {
  const cacheDir = cachedAdapterDir(id);
  const cacheParent = path.dirname(cacheDir);
  const nextCache = path.join(cacheParent, `.adapter-next-${process.pid}`);
  const backup = path.join(work, 'cache-backup');
  let backedUp = false;
  let swapStarted = false;
  try {
    fsImpl.rmSync(nextCache, { recursive: true, force: true });
    fsImpl.mkdirSync(cacheParent, { recursive: true });
    fsImpl.cpSync(staging, nextCache, { recursive: true });
    if (fsImpl.existsSync(cacheDir)) {
      fsImpl.cpSync(cacheDir, backup, { recursive: true });
      backedUp = true;
    }
    swapStarted = true;
    fsImpl.rmSync(cacheDir, { recursive: true, force: true });
    fsImpl.renameSync(nextCache, cacheDir);
  } catch (error) {
    if (swapStarted) {
      try {
        fsImpl.rmSync(cacheDir, { recursive: true, force: true });
        if (backedUp) fsImpl.cpSync(backup, cacheDir, { recursive: true });
      } catch (cacheError) {
        error.message += `；适配器缓存恢复失败：${cacheError.message}`;
      }
    }
    fsImpl.rmSync(nextCache, { recursive: true, force: true });
    throw error;
  }
}

export async function installComponent(id, app, { fsImpl = fs } = {}) {
  assertValidComponentId(id);
  const registry = await loadRegistry();
  const remote = getComponent(registry.components, id);
  if (!remote) throw new Error(`注册表中不存在组件：${id}`);
  const installed = migrateInstalled('', app);
  if (installedRecord(installed, id)) throw new Error(`组件 ${id} 已安装，请使用 update 或 repair`);
  assertRequirements(id, remote, installed);
  const work = fsImpl.mkdtempSync(path.join(os.tmpdir(), `kcm-${id}-`));
  const staging = path.join(work, 'package');
  let adapterAttempted = false;
  let cacheInstalled = false;
  try {
    await downloadVerifiedPackage(registry, id, remote, staging);
    if (id === 'skill') {
      installSkill(staging, fsImpl);
      setOwn(installed.components, id, { version: remote.version, status: 'enabled' });
      writeInstalled(installed);
      return { id, version: remote.version, enabled: true, previousVersion: null };
    }
    adapterAttempted = true;
    runAdapter(id, 'install', { app, dir: staging });
    const check = inspect(id, app, staging);
    if (!check.ok) throw new Error(`${id} 安装后自检失败：${check.actual.error || '状态异常'}`);
    const enabled = typeof check.actual.enabled === 'boolean' ? check.actual.enabled : true;
    swapAdapterCache(id, staging, work, fsImpl);
    cacheInstalled = true;
    setOwn(installed.components, id, { version: remote.version, status: enabled ? 'enabled' : 'disabled' });
    writeInstalled(installed);
    return { id, version: remote.version, enabled, previousVersion: null };
  } catch (error) {
    if (id !== 'skill' && adapterAttempted) {
      try {
        runAdapter(id, 'uninstall', { app, dir: staging });
      } catch (rollbackError) {
        error.message += `；安装回滚失败：${rollbackError.message}`;
      }
    }
    if (cacheInstalled) {
      try {
        fsImpl.rmSync(cachedAdapterDir(id), { recursive: true, force: true });
      } catch (rollbackError) {
        error.message += `；适配器缓存清理失败：${rollbackError.message}`;
      }
    }
    throw error;
  } finally {
    fsImpl.rmSync(work, { recursive: true, force: true });
  }
}

export async function updateComponent(id, app, { fsImpl = fs } = {}) {
  assertValidComponentId(id);
  const registry = await loadRegistry();
  const remote = getComponent(registry.components, id);
  if (!remote) throw new Error(`注册表中不存在组件：${id}`);
  const installed = migrateInstalled('', app);
  const previous = installedRecord(installed, id);
  if (!previous) throw new Error(`组件 ${id} 尚未安装，请使用 install 安装`);
  assertRequirements(id, remote, installed);
  const work = fsImpl.mkdtempSync(path.join(os.tmpdir(), `kcm-${id}-`));
  const staging = path.join(work, 'package');
  const snapshot = path.join(work, 'snapshot');
  const rollbackAdapterDir = id === 'skill' ? '' : (resolveAdapterDir(id, previous.version) || staging);
  const previousEnabled = previous.status === 'enabled';
  let snapshotTaken = false;
  try {
    await downloadVerifiedPackage(registry, id, remote, staging);
    if (id === 'skill') {
      installSkill(staging, fsImpl);
      setOwn(installed.components, id, { version: remote.version, status: 'enabled' });
      writeInstalled(installed);
      return { id, version: remote.version, enabled: true, previousVersion: previous.version };
    }
    runAdapter(id, 'snapshot', { app, snapshot, dir: rollbackAdapterDir });
    snapshotTaken = true;
    runAdapter(id, 'install', { app, dir: staging });
    if (!previousEnabled) runAdapter(id, 'disable', { app, dir: staging });
    const check = inspect(id, app, staging);
    if (!check.ok) throw new Error(`${id} 安装后自检失败：${check.actual.error || '状态异常'}`);
    if (typeof check.actual.enabled === 'boolean' && check.actual.enabled !== previousEnabled) {
      throw new Error(`${id} 安装后开关状态不符：期望${previousEnabled ? '开启' : '关闭'}`);
    }
    swapAdapterCache(id, staging, work, fsImpl);
    setOwn(installed.components, id, { version: remote.version, status: previousEnabled ? 'enabled' : 'disabled' });
    writeInstalled(installed);
    return { id, version: remote.version, enabled: previousEnabled, previousVersion: previous.version };
  } catch (error) {
    if (snapshotTaken) {
      try {
        runAdapter(id, 'restore', { app, snapshot, dir: rollbackAdapterDir });
      } catch (restoreError) {
        error.message += `；状态恢复失败：${restoreError.message}`;
      }
    }
    throw error;
  } finally {
    fsImpl.rmSync(work, { recursive: true, force: true });
  }
}

function skillLifecycle(action, installed) {
  const version = localSkillVersion();
  if (action === 'enable') {
    setOwn(installed.components, 'skill', { version, status: 'enabled' });
    writeInstalled(installed);
    return { id: 'skill', enabled: true, alreadyEnabled: true, uninstalled: false };
  }
  if (action === 'disable') throw new Error('内置管理技能始终启用，不能关闭（disable 不适用于 skill）');
  if (action === 'uninstall') throw new Error('内置管理技能不能通过 kcmctl 卸载；如需移除请手动删除技能目录');
  if (action === 'repair') {
    setOwn(installed.components, 'skill', { version, status: 'enabled' });
    writeInstalled(installed);
    return { id: 'skill', enabled: true, builtin: true, uninstalled: false };
  }
  throw new Error(`不支持的生命周期动作：${action}`);
}

// 一次性兼容代码：旧版迁移产生的面板/宠物没有本地缓存适配器。执行 enable/disable/uninstall 等操作时，
// 临时从注册表下载组件包并解压适配器执行，不修改已安装程序。后续版本删除旧版迁移逻辑时一并删除。
async function temporaryAdapter(id) {
  const registry = await loadRegistry();
  const remote = getComponent(registry.components, id);
  if (!remote) throw new Error(`注册表中不存在组件：${id}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `kcm-adapter-${id}-`));
  try {
    const bytes = await downloadPackage(registry, id);
    if (sha256(bytes) !== remote.sha256) throw new Error(`${id} 组件包 SHA-256 不匹配`);
    const staging = path.join(work, 'package');
    const manifest = await extractPackage(bytes, staging);
    if (manifest.id !== id) throw new Error(`${id} 包内组件 ID 不符`);
    return { dir: staging, cleanup: () => fs.rmSync(work, { recursive: true, force: true }) };
  } catch (error) {
    fs.rmSync(work, { recursive: true, force: true });
    throw error;
  }
}

// 一次性兼容代码：优先使用已缓存适配器；缺失时回退到临时下载的组件包适配器（只服务于旧版迁移组件）。
// 后续版本删除旧版迁移逻辑时一并删除该回退。
async function acquireAdapterDir(id, app, version) {
  const existing = resolveAdapterDir(id, version);
  if (existing) return { dir: existing, cleanup: () => {} };
  const temporary = await temporaryAdapter(id);
  return { dir: temporary.dir, cleanup: temporary.cleanup };
}

async function lifecycle(action, id, app, { localOnly = false } = {}) {
  assertValidComponentId(id);
  const installed = migrateInstalled('', app);
  if (id === 'skill') return skillLifecycle(action, installed);
  if (action === 'uninstall' && id === 'panel') {
    const petRecord = installedRecord(installed, 'pet');
    if (petRecord || fs.existsSync(path.join(homeDir(), 'kcm', 'pets'))) {
      const petAdapter = await acquireAdapterDir('pet', app, petRecord?.version || '');
      try {
        runAdapter('pet', 'uninstall', { app, dir: petAdapter.dir });
      } finally {
        petAdapter.cleanup();
      }
    }
    delete installed.components.pet;
    fs.rmSync(cachedAdapterDir('pet'), { recursive: true, force: true });
  }
  const record = installedRecord(installed, id);
  if (!record && action !== 'uninstall') throw new Error(`组件 ${id} 尚未安装`);
  if (id === 'pet' && action !== 'uninstall' && !installedRecord(installed, 'panel')) {
    throw new Error('组件 pet 依赖 panel，请先安装 panel');
  }
  const version = record?.version || '';
  // 一次性兼容代码：旧版迁移组件缺少缓存适配器时，repair 通过下载最新组件包完成修复。
  // 后续版本删除旧版迁移逻辑时恢复为要求本地适配器缓存。
  if (action === 'repair' && !resolveAdapterDir(id, version)) {
    if (localOnly) throw new Error(`组件 ${id} 的适配器不在本地缓存中，后台自动补回跳过（请手动运行 kcmctl.mjs repair ${id}）`);
    const result = await updateComponent(id, app);
    return { id, enabled: result.enabled, uninstalled: false };
  }
  const adapter = await acquireAdapterDir(id, app, version);
  try {
    if (action === 'uninstall') runAdapter(id, 'uninstall', { app, dir: adapter.dir, version });
    else if (action === 'enable') runAdapter(id, 'enable', { app, dir: adapter.dir, version });
    else if (action === 'disable') runAdapter(id, 'disable', { app, dir: adapter.dir, version });
    else if (action === 'repair') {
      const recordEnabled = record.status === 'enabled';
      runAdapter(id, 'install', { app, dir: adapter.dir });
      if (!recordEnabled) runAdapter(id, 'disable', { app, dir: adapter.dir });
      const check = inspect(id, app, adapter.dir);
      if (!check.ok) throw new Error(`${id} 修复后自检失败：${check.actual.error || '状态异常'}`);
      if (typeof check.actual.enabled === 'boolean' && check.actual.enabled !== recordEnabled) {
        throw new Error(`${id} 修复后开关状态不符：期望${recordEnabled ? '开启' : '关闭'}`);
      }
    } else throw new Error(`不支持的生命周期动作：${action}`);
  } finally {
    adapter.cleanup();
  }
  if (action === 'uninstall') {
    delete installed.components[id];
    fs.rmSync(cachedAdapterDir(id), { recursive: true, force: true });
  } else if (action === 'enable') installed.components[id].status = 'enabled';
  else if (action === 'disable') installed.components[id].status = 'disabled';
  else if (action === 'repair') installed.components[id].status = record.status;
  writeInstalled(installed);
  const current = installed.components[id];
  const enabled = current ? current.status === 'enabled' : null;
  return { id, enabled, uninstalled: action === 'uninstall' };
}

function printStatus(result) {
  const statusText = { 'not-installed': '未安装', declined: '已拒绝', 'up-to-date': '已是最新', update: '可更新', ahead: '本地领先' };
  for (const [id, item] of Object.entries(result.components)) {
    const enabled = item.enabled === null ? '—' : item.enabled ? '开启' : '关闭';
    console.log(`${id}\t${statusText[item.status] || item.status}\t本地 ${item.local || '未安装'}\t远端 ${item.remote}\t${enabled}`);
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
  if (args.action === 'decline') {
    if (!args.id) throw new Error('请指定要暂不安装的插件 ID');
    const installed = migrateInstalled('', args.app);
    if (installedRecord(installed, args.id)) throw new Error(`组件 ${args.id} 已安装，无需记录为已拒绝`);
    const registry = await loadRegistry();
    const remote = getComponent(registry.components, args.id);
    if (!remote) throw new Error(`注册表中不存在组件：${args.id}`);
    setOwn(installed.components, args.id, { version: remote.version, status: 'declined' });
    writeInstalled(installed);
    console.log(JSON.stringify({ ok: true, id: args.id, version: remote.version, status: 'declined' }, null, 2));
    return;
  }
  if (['install', 'update'].includes(args.action)) {
    if (!args.id && !args.all) throw new Error(args.action === 'install' ? '请指定要安装的组件 ID' : '请指定组件 ID 或 --all');
    const installed = migrateInstalled('', args.app);
    if (args.action === 'install' && installedRecord(installed, args.id)) {
      throw new Error(`组件 ${args.id} 已安装，请使用 update 或 repair`);
    }
    if (args.action === 'update' && args.id && !installedRecord(installed, args.id)) {
      throw new Error(`组件 ${args.id} 尚未安装，请使用 install 安装`);
    }
    const registry = await loadRegistry();
    const ids = args.all
      ? Object.keys(installed.components).filter((id) => {
        const remote = getComponent(registry.components, id);
        const local = installedRecord(installed, id);
        return Boolean(remote && local && compareVersions(local.version, remote.version) < 0);
      })
      : [args.id];
    ids.sort((left, right) => (left === 'skill' ? -1 : right === 'skill' ? 1 : 0));
    const results = [];
    for (let index = 0; index < ids.length; index += 1) {
      const result = args.action === 'install'
        ? await installComponent(ids[index], args.app)
        : await updateComponent(ids[index], args.app);
      results.push(result);
      if (ids[index] === 'skill' && args.all && reexecUpdatedSkill(args, ids.length - index - 1)) return;
    }
    console.log(JSON.stringify({ ok: true, results }, null, 2));
    return;
  }
  if (args.action === 'repair' && args.all) {
    const installedAll = migrateInstalled('', args.app);
    const repairIds = Object.keys(installedAll.components).filter((id) => {
      if (id === 'skill') return false;
      const record = installedRecord(installedAll, id);
      return Boolean(record && record.status !== 'declined');
    });
    repairIds.sort((left, right) => (left === 'panel' ? -1 : right === 'panel' ? 1 : 0));
    const results = [];
    for (const id of repairIds) {
      results.push(await lifecycle('repair', id, args.app));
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
  if (args.action === 'selfheal') {
    const report = await runSelfhealAction(args);
    if (args.json || ['enable', 'disable', 'tick'].includes(args.id)) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`自动补回守护：${report.enabled ? '已开启' : '未开启'}（后台任务${report.loaded ? '运行中' : '未加载'}）· 重载策略 ${report.reload} · 平台支持 ${report.supported ? '是' : '否'}`);
      if (report.lastTick) console.log(`最近一次巡检：${report.lastTick.at}，补回组件 ${(report.lastTick.repaired || []).join('、') || '无'}，重载 ${report.lastTick.reload || '无'}`);
    }
    return;
  }
  if (!['status', 'list'].includes(args.action)) throw new Error(`未知动作：${args.action}`);
  const result = await buildStatusResult({ app: args.app, offline: args.offline });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else printStatus(result);
}

async function buildStatusResult({ app = '', offline = false } = {}) {
  const installed = migrateInstalled('', app);
  let registry;
  try {
    if (offline) throw new Error('offline');
    registry = await loadRegistry();
  } catch (error) {
    if (process.env.KCM_REGISTRY_FILE && !offline) throw error;
    registry = {
      schemaVersion: 2,
      repo: 'https://github.com/bfjnbvf/kimi-code-monitor',
      components: Object.fromEntries(Object.entries(installed.components).map(([id, record]) => [id, {
        version: record.version,
        url: `https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/${id}/kcm-${id}-v${record.version}.zip`,
        sha256: '0'.repeat(64),
        changelog: '# 离线状态下不可用',
      }])),
    };
  }
  const components = decideComponents(registry, installed);
  for (const id of Object.keys(components)) {
    const record = installedRecord(installed, id);
    if (record) {
      components[id] = { ...components[id], ...inspect(id, app, '', components[id].local), registered: true };
      const actual = components[id].actual;
      // 登记与实际不一致 = 需要修复：程序文件缺失（客户端更新清除）或登记开启但实际关闭（注入缺失/异常关闭）。
      // 正常的关闭动作会同步登记记录，因此这两种不一致都不可能是用户的合法 steady state。
      // not-installed 分支要求 actual.app 在场：适配器在找不到客户端 app 时也报 not-installed，
      // 只有客户端在场而程序缺失才是 wiped；disabled 分支隐含载荷在场，天然满足该前提。
      if (record.status !== 'declined' && actual && (
        (actual.status === 'not-installed' && actual.app)
        || (record.status === 'enabled' && actual.status === 'disabled')
      )) {
        const detail = actual.status === 'disabled'
          ? '登记为开启，但实际处于关闭状态（注入缺失或被异常关闭）'
          : `登记为${record.status === 'enabled' ? '开启' : '关闭'}，但程序文件缺失（疑似被客户端更新清除）`;
        components[id].actual = {
          ...actual,
          status: 'wiped',
          wiped: true,
          error: actual.error || `组件在 installed.json 中${detail}，运行 kcmctl.mjs repair ${id} 恢复`,
        };
        components[id].ok = false;
      }
    } else {
      components[id].registered = false;
    }
  }
  return { ok: true, file: installedPath(), components };
}

async function runSelfhealTick({ app = '', reload = '', platform = process.platform } = {}) {
  if (platform !== 'darwin') throw new Error('客户端更新后自动补回守护当前仅支持 macOS（launchd）');
  const mode = assertReloadMode(reload || process.env.KCM_SELFHEAL_RELOAD || 'auto');
  const paths = selfhealPaths({});
  fs.mkdirSync(paths.dir, { recursive: true });
  if (!acquireTickLock(fs, paths.lock)) return { ok: true, skipped: 'locked' };
  try {
    const ids = collectWipedComponentIds(await buildStatusResult({ app, offline: true }));
    const repaired = [];
    const errors = [];
    for (const id of ids) {
      try {
        await lifecycle('repair', id, app, { localOnly: true });
        repaired.push(id);
      } catch (error) {
        errors.push({ id, error: error?.message || String(error) });
      }
    }
    const frontmost = repaired.length ? getFrontmostApp() : '';
    const plan = planSelfhealReload({ reload: mode, repairedCount: repaired.length, platform, frontmost });
    const record = {
      at: new Date().toISOString(),
      ok: errors.length === 0,
      repaired,
      errors,
      reload: executeSelfhealReload(plan),
    };
    writeLastTick(fs, paths.state, record);
    return record;
  } finally {
    releaseTickLock(fs, paths.lock);
  }
}

async function runSelfhealAction(args) {
  const sub = args.id || 'status';
  if (sub === 'status') return { ok: true, ...getSelfhealStatus({}) };
  if (sub === 'disable') return { ok: true, ...disableSelfhealAgent({}) };
  if (sub === 'enable') {
    const mode = assertReloadMode(args.reload || 'auto');
    const enabled = enableSelfhealAgent({
      runShPath: path.join(SCRIPT_DIR, 'run.sh'),
      kcmctlPath: path.join(SCRIPT_DIR, 'kcmctl.mjs'),
      reload: mode,
    });
    return { ok: true, ...enabled };
  }
  if (sub === 'tick') {
    const tick = await runSelfhealTick({ app: args.app, reload: args.reload });
    return { ok: tick.ok, ...tick };
  }
  throw new Error(`未知 selfheal 子动作：${sub}（支持 enable / disable / status / tick）`);
}

// 除 URL 匹配外同时核对入口文件名：skill 打包会把 kcmctl.mjs 作为库内联进 check-update.mjs，
// 此时内联代码的 import.meta.url 也等于 argv[1]，但入口文件不是 kcmctl.mjs，不能重复执行 kcmctl 的 main()。
if (
  process.argv[1] &&
  path.basename(fs.realpathSync(process.argv[1])) === 'kcmctl.mjs' &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(`FAIL  ${error.message}`);
    process.exitCode = 1;
  });
}
