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
  downloadOnly,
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

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(SKILL_ROOT, '..');
const RELEASE_BASE = 'https://raw.githubusercontent.com/bfjnbvf/kimi-code-monitor/main/releases/';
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
  if (result.offline && !['status', 'list'].includes(result.action)) throw new Error('--offline 仅支持 status 或 list');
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

export async function loadRegistry(id = '') {
  if (process.env.KCM_REGISTRY_FILE) return parseRegistry(fs.readFileSync(process.env.KCM_REGISTRY_FILE, 'utf8'));
  const read = async name => JSON.parse(new TextDecoder().decode(
    await fetchBytes(RELEASE_BASE + name, 2 * 1024 * 1024)
  ));
  if (id === 'skill') return validateCatalog(await read('skill.json'), true);
  if (id) return validateCatalog(await read('components.json'), false);
  const [registry, skill] = await Promise.all([read('components.json'), read('skill.json')]);
  return mergeCatalogs(registry, skill);
}

function validateCatalog(registry, skillOnly) {
  parseRegistry(registry);
  if (registry.repo !== 'https://github.com/bfjnbvf/kimi-code-monitor'
      || Boolean(registry.components.skill) !== skillOnly
      || (skillOnly && Object.keys(registry.components).length !== 1)) {
    throw new Error('技能描述与组件注册表不匹配');
  }
  if (skillOnly) return registry;
  for (const [id, item] of Object.entries(registry.components)) {
    if (item.installMode !== (downloadOnly(id) ? 'download-only' : 'managed')) {
      throw new Error(`${id} 安装方式不匹配`);
    }
  }
  return registry;
}

export function mergeCatalogs(registry, skill) {
  validateCatalog(registry, false);
  validateCatalog(skill, true);
  return parseRegistry({ ...registry, components: { skill: skill.components.skill, ...registry.components } });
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
  const dir = cachedAdapterDir(id);
  if (!hasAdapterFiles(dir)) return '';
  try {
    const manifest = adapterManifest(dir);
    // 空 version（如未登记组件的幂等卸载）允许复用已有缓存，避免离线二次卸载去重新下载
    if (!version || manifest.version === version) return dir;
    return '';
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
  const result = lines.length && lines.at(-1).trim() ? JSON.parse(lines.at(-1)) : { ok: true };
  // status/restore 的结果允许 ok:false（仅汇报当前状态），其余动作 ok:false 一律视为执行失败
  if (!['status', 'restore'].includes(action) && result?.ok === false) {
    throw new Error(`组件 ${id} ${action} 失败：${result.error || '未知错误'}`);
  }
  return result;
}

function inspect(id, app = '', dir = '', version = '') {
  if (id === 'skill') {
    return { id, ok: true, actual: { ok: true, installed: true, enabled: true, status: 'enabled', version: localSkillVersion() } };
  }
  if (!dir && !hasAdapterFiles(cachedAdapterDir(id)) && !resolveAdapterDir(id, version)) {
    return {
      id,
      ok: true,
      cacheMissing: true,
      actual: { ok: true, unverified: true, status: 'unverified' },
    };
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
    const installed = current.schemaVersion === 1 ? migrateV1Installed(file, home) : readInstalled(home);
    if (!installed.components.skill && fs.existsSync(path.join(SKILL_ROOT, 'component.json'))) {
      installed.components.skill = { version: localSkillVersion(), status: 'enabled' };
      writeInstalled(installed, home);
    }
    return installed;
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

function assertSkillTargetOutsideGit(targetRoot, fsImpl) {
  if (process.env.KCM_ALLOW_DEV_SKILL_REPLACE === '1') return;
  const homeRoot = path.resolve(os.homedir());
  const refuse = (dir) => {
    throw new Error(`目标技能目录位于 git 工作区内（${dir}），拒绝覆盖源码仓库目录；若确认目标不是开发源码仓库，可设置 KCM_ALLOW_DEV_SKILL_REPLACE=1 重试`);
  };
  if (fsImpl.existsSync(path.join(targetRoot, '.git'))) refuse(targetRoot);
  let current = path.dirname(targetRoot);
  for (;;) {
    if (path.resolve(current) === homeRoot || current === path.dirname(current)) break;
    if (fsImpl.existsSync(path.join(current, '.git')) && (
      fsImpl.existsSync(path.join(current, 'src', 'component-registry.mjs'))
      || fsImpl.existsSync(path.join(current, 'components', 'skill'))
      || fsImpl.existsSync(path.join(current, 'skill', 'MAINTENANCE.md'))
    )) {
      refuse(current);
    }
    current = path.dirname(current);
  }
}

function installSkill(staging, fsImpl = fs) {
  const nested = path.join(staging, 'kimi-code-monitor');
  const source = fsImpl.existsSync(path.join(staging, 'MAINTENANCE.md')) ? staging : nested;
  if (!fsImpl.existsSync(path.join(source, 'MAINTENANCE.md')) || !fsImpl.existsSync(path.join(source, 'scripts', 'kcmctl.mjs'))) {
    throw new Error('技能包缺少 kimi-code-monitor 目录或核心文件');
  }
  const targetRoot = fsImpl.existsSync(SKILL_ROOT) ? fsImpl.realpathSync(SKILL_ROOT) : SKILL_ROOT;
  assertSkillTargetOutsideGit(targetRoot, fsImpl);
  const parent = path.dirname(targetRoot);
  const work = fsImpl.mkdtempSync(path.join(parent, '.kcm-skill-next-'));
  const next = path.join(work, 'skill');
  const backup = `${targetRoot}.bak-${Date.now()}-${process.pid}`;
  const hadTarget = fsImpl.existsSync(targetRoot);
  let handedOff = false;
  try {
    fsImpl.cpSync(source, next, { recursive: true });
    if (!fsImpl.existsSync(path.join(next, 'scripts', 'kcmctl.mjs'))) throw new Error('技能包暂存校验失败');
    if (hadTarget) fsImpl.renameSync(targetRoot, backup);
    try {
      fsImpl.renameSync(next, targetRoot);
    } catch (error) {
      if (hadTarget) fsImpl.renameSync(backup, targetRoot);
      throw error;
    }
    handedOff = true;
    return {
      commit() {
        try { fsImpl.rmSync(work, { recursive: true, force: true }); } catch { /* 尽力清理暂存目录 */ }
        try { if (hadTarget) fsImpl.rmSync(backup, { recursive: true, force: true }); } catch { /* 尽力清理旧备份 */ }
      },
      rollback() {
        if (hadTarget) {
          const restoreBackup = () => {
            try {
              fsImpl.renameSync(backup, targetRoot);
            } catch {
              fsImpl.cpSync(backup, targetRoot, { recursive: true });
            }
          };
          fsImpl.rmSync(targetRoot, { recursive: true, force: true });
          restoreBackup();
        } else {
          fsImpl.rmSync(targetRoot, { recursive: true, force: true });
        }
        try { fsImpl.rmSync(work, { recursive: true, force: true }); } catch { /* 尽力清理暂存目录 */ }
      },
    };
  } finally {
    if (!handedOff) {
      try { fsImpl.rmSync(work, { recursive: true, force: true }); } catch { /* 尽力清理暂存目录 */ }
    }
  }
}

function installedRecord(installed, id) {
  const record = getComponent(installed.components, id);
  return record && record.status !== 'declined' ? record : null;
}

function updateInstalledRecord(id, updater) {
  const latest = readInstalled();
  if (!latest.components || typeof latest.components !== 'object') latest.components = {};
  const nextRecord = updater(getComponent(latest.components, id));
  if (nextRecord === null || nextRecord === undefined) delete latest.components[id];
  else setOwn(latest.components, id, nextRecord);
  writeInstalled(latest);
  return nextRecord ? getComponent(latest.components, id) : null;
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
  if (downloadOnly(id)) throw new Error(id + ' 仅供下载');
  assertValidComponentId(id);
  const registry = await loadRegistry(id);
  const remote = getComponent(registry.components, id);
  if (!remote) throw new Error(`注册表中不存在组件：${id}`);
  const installed = migrateInstalled('', app);
  if (installedRecord(installed, id)) throw new Error(`组件 ${id} 已安装，请使用 update 或 repair`);
  assertRequirements(id, remote, installed);
  const work = fsImpl.mkdtempSync(path.join(os.tmpdir(), `kcm-${id}-`));
  const staging = path.join(work, 'package');
  const snapshot = path.join(work, 'snapshot');
  const prevCache = path.join(work, 'prev-cache');
  const cacheDir = cachedAdapterDir(id);
  let snapshotTaken = false;
  let cacheInstalled = false;
  let hasPrevCache = false;
  try {
    await downloadVerifiedPackage(registry, id, remote, staging);
    if (id === 'skill') {
      const skillSwap = installSkill(staging, fsImpl);
      try {
        updateInstalledRecord(id, () => ({ version: remote.version, status: 'enabled' }));
      } catch (error) {
        try {
          skillSwap.rollback();
        } catch (rollbackError) {
          error.message += `；技能目录回滚失败：${rollbackError.message}`;
        }
        throw error;
      }
      skillSwap.commit();
      return { id, version: remote.version, enabled: true, previousVersion: null };
    }
    runAdapter(id, 'snapshot', { app, snapshot, dir: staging });
    snapshotTaken = true;
    if (fsImpl.existsSync(cacheDir)) {
      fsImpl.cpSync(cacheDir, prevCache, { recursive: true });
      hasPrevCache = true;
    }
    runAdapter(id, 'install', { app, dir: staging });
    const check = inspect(id, app, staging);
    if (!check.ok) throw new Error(`${id} 安装后自检失败：${check.actual.error || '状态异常'}`);
    const enabled = typeof check.actual.enabled === 'boolean' ? check.actual.enabled : true;
    swapAdapterCache(id, staging, work, fsImpl);
    cacheInstalled = true;
    updateInstalledRecord(id, () => ({ version: remote.version, status: enabled ? 'enabled' : 'disabled' }));
    return { id, version: remote.version, enabled, previousVersion: null };
  } catch (error) {
    if (snapshotTaken) {
      try {
        runAdapter(id, 'restore', { app, snapshot, dir: staging });
      } catch (rollbackError) {
        error.message += `；安装回滚失败：${rollbackError.message}`;
      }
    }
    if (cacheInstalled) {
      try {
        fsImpl.rmSync(cacheDir, { recursive: true, force: true });
        if (hasPrevCache) fsImpl.cpSync(prevCache, cacheDir, { recursive: true });
      } catch (rollbackError) {
        error.message += `；适配器缓存回滚失败：${rollbackError.message}`;
      }
    }
    throw error;
  } finally {
    fsImpl.rmSync(work, { recursive: true, force: true });
  }
}

export async function updateComponent(id, app, { fsImpl = fs } = {}) {
  if (downloadOnly(id)) throw new Error(id + ' 仅供下载');
  assertValidComponentId(id);
  const registry = await loadRegistry(id);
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
  const prevCache = path.join(work, 'prev-cache');
  const cacheDir = id === 'skill' ? '' : cachedAdapterDir(id);
  const previousEnabled = previous.status === 'enabled';
  let snapshotTaken = false;
  let cacheInstalled = false;
  let hasPrevCache = false;
  try {
    await downloadVerifiedPackage(registry, id, remote, staging);
    if (id === 'skill') {
      const skillSwap = installSkill(staging, fsImpl);
      try {
        updateInstalledRecord(id, () => ({ version: remote.version, status: 'enabled' }));
      } catch (error) {
        try {
          skillSwap.rollback();
        } catch (rollbackError) {
          error.message += `；技能目录回滚失败：${rollbackError.message}`;
        }
        throw error;
      }
      skillSwap.commit();
      return { id, version: remote.version, enabled: true, previousVersion: previous.version };
    }
    runAdapter(id, 'snapshot', { app, snapshot, dir: rollbackAdapterDir });
    snapshotTaken = true;
    if (fsImpl.existsSync(cacheDir)) {
      fsImpl.cpSync(cacheDir, prevCache, { recursive: true });
      hasPrevCache = true;
    }
    runAdapter(id, 'install', { app, dir: staging });
    if (!previousEnabled) runAdapter(id, 'disable', { app, dir: staging });
    let check = inspect(id, app, staging);
    if (!check.ok) throw new Error(`${id} 安装后自检失败：${check.actual.error || '状态异常'}`);
    if (check.actual.enabled !== previousEnabled) {
      runAdapter(id, previousEnabled ? 'enable' : 'disable', { app, dir: staging });
      check = inspect(id, app, staging);
    }
    if (!check.ok || check.actual.enabled !== previousEnabled) {
      throw new Error(`${id} 安装后开关状态不符：期望${previousEnabled ? '开启' : '关闭'}`);
    }
    swapAdapterCache(id, staging, work, fsImpl);
    cacheInstalled = true;
    updateInstalledRecord(id, () => ({ version: remote.version, status: previousEnabled ? 'enabled' : 'disabled' }));
    return { id, version: remote.version, enabled: previousEnabled, previousVersion: previous.version };
  } catch (error) {
    if (cacheInstalled) {
      try {
        fsImpl.rmSync(cacheDir, { recursive: true, force: true });
        if (hasPrevCache) fsImpl.cpSync(prevCache, cacheDir, { recursive: true });
      } catch (cacheError) {
        error.message += `；适配器缓存回滚失败：${cacheError.message}`;
      }
    }
    if (snapshotTaken) {
      const restoreDir = rollbackAdapterDir === cacheDir && hasPrevCache && fsImpl.existsSync(prevCache)
        ? prevCache
        : (fsImpl.existsSync(rollbackAdapterDir) ? rollbackAdapterDir : staging);
      try {
        runAdapter(id, 'restore', { app, snapshot, dir: restoreDir });
      } catch (restoreError) {
        error.message += `；状态恢复失败：${restoreError.message}`;
      }
    }
    throw error;
  } finally {
    fsImpl.rmSync(work, { recursive: true, force: true });
  }
}

function skillLifecycle(action) {
  const version = localSkillVersion();
  if (action === 'enable') {
    updateInstalledRecord('skill', () => ({ version, status: 'enabled' }));
    return { id: 'skill', enabled: true, alreadyEnabled: true, uninstalled: false };
  }
  if (action === 'disable') throw new Error('内置管理技能始终启用，不能关闭（disable 不适用于 skill）');
  if (action === 'uninstall') throw new Error('内置管理技能不能通过 kcmctl 卸载；如需移除请手动删除技能目录');
  if (action === 'repair') {
    updateInstalledRecord('skill', () => ({ version, status: 'enabled' }));
    return { id: 'skill', enabled: true, builtin: true, uninstalled: false };
  }
  throw new Error(`不支持的生命周期动作：${action}`);
}

// 一次性兼容代码：旧版迁移产生的面板/宠物没有本地缓存适配器。执行 enable/disable/uninstall 等操作时，
// 临时从注册表下载组件包并解压适配器执行，不修改已安装程序。后续版本删除旧版迁移逻辑时一并删除。
async function temporaryAdapter(id) {
  const registry = await loadRegistry(id);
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

async function lifecycle(action, id, app) {
  assertValidComponentId(id);
  const installed = migrateInstalled('', app);
  if (id === 'skill') return skillLifecycle(action);
  if (action === 'uninstall' && id === 'panel') {
    const panelRecord = installedRecord(installed, 'panel');
    const petRecord = installedRecord(installed, 'pet');
    const petsDir = path.join(homeDir(), 'kcm', 'pets');
    const petCacheDir = cachedAdapterDir('pet');
    const panelCacheDir = cachedAdapterDir('panel');
    const clientRoot = findClientApp({ app });
    const distDir = clientRoot
      ? distDirOf(clientRoot)
      : (app ? (fs.existsSync(path.join(app, 'index.html')) ? path.resolve(app) : distDirOf(app)) : '');
    const kcmDir = distDir ? path.join(distDir, 'kcm') : '';
    const petRuntimeDir = kcmDir ? path.join(kcmDir, 'pet') : '';
    const indexFile = distDir ? path.join(distDir, 'index.html') : '';
    const bakFile = `${indexFile}.bak-kcm`;
    const needPet = Boolean(petRecord || fs.existsSync(petsDir));
    const rollbackWork = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-uninstall-panel-'));
    const petsBackup = path.join(rollbackWork, 'pets');
    const petRuntimeBackup = path.join(rollbackWork, 'pet-runtime');
    const petCacheBackup = path.join(rollbackWork, 'pet-adapter');
    const panelCacheBackup = path.join(rollbackWork, 'panel-adapter');
    const panelKcmBackup = path.join(rollbackWork, 'panel-kcm');
    const indexBackup = path.join(rollbackWork, 'index.html');
    const bakBackup = path.join(rollbackWork, 'index.html.bak-kcm');
    const petRestoreAdapterDir = path.join(rollbackWork, 'pet-restore-adapter');
    const panelRestoreAdapterDir = path.join(rollbackWork, 'panel-restore-adapter');
    const installedFile = installedPath();
    const installedBackup = path.join(rollbackWork, 'installed.json');
    const petsExisted = fs.existsSync(petsDir);
    const petRuntimeExisted = Boolean(petRuntimeDir) && fs.existsSync(petRuntimeDir);
    const petCacheExisted = fs.existsSync(petCacheDir);
    const panelCacheExisted = fs.existsSync(panelCacheDir);
    const kcmExisted = Boolean(kcmDir) && fs.existsSync(kcmDir);
    const indexExisted = Boolean(indexFile) && fs.existsSync(indexFile);
    const bakExisted = Boolean(indexFile) && fs.existsSync(bakFile);
    const installedFileExisted = fs.existsSync(installedFile);
    const petSnapshot = path.join(rollbackWork, 'pet-snapshot');
    const panelSnapshot = path.join(rollbackWork, 'panel-snapshot');
    let petSnapshotTaken = false;
    let panelSnapshotTaken = false;
    let petAdapter = null;
    let panelAdapter = null;
    try {
      if (petsExisted) fs.cpSync(petsDir, petsBackup, { recursive: true });
      if (petRuntimeExisted) fs.cpSync(petRuntimeDir, petRuntimeBackup, { recursive: true });
      if (petCacheExisted) fs.cpSync(petCacheDir, petCacheBackup, { recursive: true });
      if (panelCacheExisted) fs.cpSync(panelCacheDir, panelCacheBackup, { recursive: true });
      if (kcmExisted) fs.cpSync(kcmDir, panelKcmBackup, { recursive: true });
      if (indexExisted) fs.copyFileSync(indexFile, indexBackup);
      if (bakExisted) fs.copyFileSync(bakFile, bakBackup);
      if (installedFileExisted) fs.copyFileSync(installedFile, installedBackup);
      if (needPet) {
        petAdapter = await acquireAdapterDir('pet', app, petRecord?.version || '');
        fs.cpSync(petAdapter.dir, petRestoreAdapterDir, { recursive: true });
        runAdapter('pet', 'snapshot', { app, snapshot: petSnapshot, dir: petAdapter.dir, version: petRecord?.version || '' });
        petSnapshotTaken = true;
      }
      panelAdapter = await acquireAdapterDir('panel', app, panelRecord?.version || '');
      fs.cpSync(panelAdapter.dir, panelRestoreAdapterDir, { recursive: true });
      try {
        runAdapter('panel', 'snapshot', { app, snapshot: panelSnapshot, dir: panelAdapter.dir, version: panelRecord?.version || '' });
        panelSnapshotTaken = true;
      } catch {
        panelSnapshotTaken = false;
      }
      if (petAdapter) runAdapter('pet', 'uninstall', { app, dir: petAdapter.dir, version: petRecord?.version || '' });
      runAdapter(id, 'uninstall', { app, dir: panelAdapter.dir, version: panelRecord?.version || '' });
      updateInstalledRecord('pet', () => null);
      updateInstalledRecord(id, () => null);
      fs.rmSync(petCacheDir, { recursive: true, force: true });
      fs.rmSync(panelCacheDir, { recursive: true, force: true });
      return { id, enabled: null, uninstalled: true };
    } catch (error) {
      const rollbackErrors = [];
      const attempt = (label, fn) => {
        try { fn(); } catch (restoreError) { rollbackErrors.push(`${label}：${restoreError.message}`); }
      };
      if (petCacheExisted) {
        attempt('宠物适配器缓存恢复失败', () => {
          fs.cpSync(petCacheBackup, petCacheDir, { recursive: true, force: true });
        });
      }
      if (petSnapshotTaken && petAdapter) {
        attempt('宠物快照恢复失败', () => {
          const petRestoreDir = hasAdapterFiles(petAdapter.dir)
            ? petAdapter.dir
            : (hasAdapterFiles(petCacheDir) ? petCacheDir : petRestoreAdapterDir);
          runAdapter('pet', 'restore', { app, snapshot: petSnapshot, dir: petRestoreDir });
        });
      }
      if (petsExisted) {
        attempt('宠物库恢复失败', () => {
          fs.cpSync(petsBackup, petsDir, { recursive: true, force: true });
        });
      }
      if (panelSnapshotTaken && panelAdapter) {
        attempt('面板快照恢复失败', () => {
          const panelRestoreDir = hasAdapterFiles(panelAdapter.dir)
            ? panelAdapter.dir
            : (hasAdapterFiles(panelCacheDir) ? panelCacheDir : panelRestoreAdapterDir);
          runAdapter('panel', 'restore', { app, snapshot: panelSnapshot, dir: panelRestoreDir });
        });
      }
      if (kcmExisted) {
        attempt('面板载荷目录恢复失败', () => {
          fs.cpSync(panelKcmBackup, kcmDir, { recursive: true, force: true });
        });
      }
      attempt('index.html 恢复失败', () => {
        if (!indexExisted) {
          if (indexFile) fs.rmSync(indexFile, { force: true });
          return;
        }
        fs.mkdirSync(path.dirname(indexFile), { recursive: true });
        fs.copyFileSync(indexBackup, indexFile);
      });
      attempt('index.html.bak-kcm 恢复失败', () => {
        if (!bakExisted) {
          if (bakFile && indexFile) fs.rmSync(bakFile, { force: true });
          return;
        }
        fs.copyFileSync(bakBackup, bakFile);
      });
      if (petRuntimeExisted) {
        attempt('宠物运行目录恢复失败', () => {
          fs.cpSync(petRuntimeBackup, petRuntimeDir, { recursive: true, force: true });
        });
      }
      if (panelCacheExisted) {
        attempt('面板适配器缓存恢复失败', () => {
          fs.cpSync(panelCacheBackup, panelCacheDir, { recursive: true, force: true });
        });
      }
      attempt('账本恢复失败', () => {
        if (installedFileExisted) fs.copyFileSync(installedBackup, installedFile);
        else fs.rmSync(installedFile, { force: true });
      });
      if (rollbackErrors.length) error.message += `；卸载回滚异常：${rollbackErrors.join('；')}`;
      throw error;
    } finally {
      if (petAdapter) petAdapter.cleanup();
      if (panelAdapter) panelAdapter.cleanup();
      try { fs.rmSync(rollbackWork, { recursive: true, force: true }); } catch { /* 尽力清理回滚备份 */ }
    }
  }
  const record = installedRecord(installed, id);
  if (!record && action !== 'uninstall') throw new Error(`组件 ${id} 尚未安装`);
  if (id === 'pet' && action !== 'uninstall' && !installedRecord(installed, 'panel')) {
    throw new Error('组件 pet 依赖 panel，请先安装 panel');
  }
  const version = record?.version || '';
  // 一次性兼容代码：旧版迁移组件缺少缓存适配器时，repair/enable 先通过更新组件包补齐适配器缓存。
  // 后续版本删除旧版迁移逻辑时恢复为要求本地适配器缓存。
  if (action === 'repair' && !resolveAdapterDir(id, version)) {
    const result = await updateComponent(id, app);
    return { id, enabled: result.enabled, uninstalled: false };
  }
  if (action === 'enable' && !resolveAdapterDir(id, version)) {
    await updateComponent(id, app);
    return lifecycle('enable', id, app);
  }
  const adapter = await acquireAdapterDir(id, app, version);
  let repairSnapshotDir = '';
  let repairSnapshotTaken = false;
  try {
    if (action === 'uninstall') runAdapter(id, 'uninstall', { app, dir: adapter.dir, version });
    else if (action === 'enable' || action === 'disable') {
      const expectedEnabled = action === 'enable';
      runAdapter(id, action, { app, dir: adapter.dir, version });
      const check = inspect(id, app, adapter.dir, version);
      if (!check.ok || check.actual.enabled !== expectedEnabled) {
        throw new Error(`${id} ${expectedEnabled ? '开启' : '关闭'}后状态核对失败：${check.actual.error || `实际状态为${check.actual.enabled ? '开启' : '关闭'}`}`);
      }
    } else if (action === 'repair') {
      const recordEnabled = record.status === 'enabled';
      repairSnapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-repair-snap-'));
      runAdapter(id, 'snapshot', { app, snapshot: repairSnapshotDir, dir: adapter.dir });
      repairSnapshotTaken = true;
      runAdapter(id, 'install', { app, dir: adapter.dir });
      let check = inspect(id, app, adapter.dir);
      if (!check.ok) throw new Error(`${id} 修复后自检失败：${check.actual.error || '状态异常'}`);
      if (check.actual.enabled !== recordEnabled) {
        runAdapter(id, recordEnabled ? 'enable' : 'disable', { app, dir: adapter.dir });
        check = inspect(id, app, adapter.dir);
      }
      if (!check.ok || check.actual.enabled !== recordEnabled) {
        throw new Error(`${id} 修复后开关状态不符：期望${recordEnabled ? '开启' : '关闭'}`);
      }
    } else throw new Error(`不支持的生命周期动作：${action}`);
  } catch (error) {
    if (repairSnapshotTaken) {
      try {
        runAdapter(id, 'restore', { app, snapshot: repairSnapshotDir, dir: adapter.dir });
      } catch (restoreError) {
        error.message += `；修复回滚失败：${restoreError.message}`;
      }
    }
    throw error;
  } finally {
    if (repairSnapshotDir) {
      try { fs.rmSync(repairSnapshotDir, { recursive: true, force: true }); } catch { /* 尽力清理快照 */ }
    }
    adapter.cleanup();
  }
  const current = updateInstalledRecord(id, (existing) => {
    if (action === 'uninstall') return null;
    const base = existing || record;
    if (action === 'enable') return { ...base, status: 'enabled' };
    if (action === 'disable') return { ...base, status: 'disabled' };
    return { ...base, status: record.status };
  });
  if (action === 'uninstall') fs.rmSync(cachedAdapterDir(id), { recursive: true, force: true });
  const enabled = current ? current.status === 'enabled' : null;
  return { id, enabled, uninstalled: action === 'uninstall' };
}

function printStatus(result) {
  const statusText = { 'not-installed': '未安装', declined: '已拒绝', 'up-to-date': '已是最新', update: '可更新', ahead: '本地领先' };
  for (const [id, item] of Object.entries(result.components)) {
    if (downloadOnly(id)) {
      console.log(`${id}  手动安装，远端 ${item.remote}，使用 download ${id} 下载`);
      continue;
    }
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
  try {
    const output = execFileSync(process.execPath, [nextScript, ...forward], {
      env: { ...process.env, KCM_SKILL_UPDATED_REEXEC: '1' },
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: adapterTimeout() * Math.max(1, remainingUpdates),
      killSignal: 'SIGKILL',
    });
    process.stdout.write(output);
  } catch (error) {
    const rawStdout = error && typeof error.stdout === 'string' ? error.stdout.trim() : '';
    let parsed = null;
    if (rawStdout) {
      try { parsed = JSON.parse(rawStdout); } catch { parsed = null; }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      process.stdout.write(error.stdout);
      process.exitCode = Number.isInteger(error.status) && error.status !== 0 ? error.status : 1;
      return true;
    }
    const stderrTail = String(error?.stderr || '').trim().split('\n').map((line) => line.trim()).filter(Boolean).slice(-2).join(' | ').slice(0, 400);
    const statusLabel = Number.isInteger(error?.status) ? String(error.status) : `null（signal=${error?.signal || 'unknown'}）`;
    console.error(`FAIL  update --all 重进新技能脚本异常退出（status=${statusLabel}），子进程未输出完整 JSON${stderrTail ? `：${stderrTail}` : ''}`);
    process.exitCode = Number.isInteger(error?.status) && error.status !== 0 ? error.status : 1;
    return true;
  }
  return true;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.action === 'download') {
    if (!downloadOnly(args.id)) throw new Error('download 仅支持 web 或 cli');
    const registry = await loadRegistry(args.all ? '' : args.id);
    const bytes = await downloadPackage(registry, args.id);
    const remote = registry.components[args.id];
    if (sha256(bytes) !== remote.sha256) throw new Error('下载包 SHA-256 不匹配');
    const folder = path.join(os.homedir(), 'Downloads');
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `kcm-${args.id}-v${remote.version}.zip`);
    try {
      fs.writeFileSync(file, bytes, { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST' || sha256(fs.readFileSync(file)) !== remote.sha256) throw error;
    }
    console.log(JSON.stringify({ ok: true, id: args.id, file, version: remote.version, manual: true }, null, 2));
    return;
  }
  if (downloadOnly(args.id) && !['status', 'list'].includes(args.action)) {
    throw new Error(`${args.id} 仅供手动安装，请使用 download ${args.id}`);
  }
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
    const registry = await loadRegistry(args.all ? '' : args.id);
    const remote = getComponent(registry.components, args.id);
    if (!remote) throw new Error(`注册表中不存在组件：${args.id}`);
    updateInstalledRecord(args.id, () => ({ version: remote.version, status: 'declined' }));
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
    const registry = await loadRegistry(args.all ? '' : args.id);
    if (args.action === 'update' && args.id && !args.all) {
      const local = installedRecord(installed, args.id);
      const remote = getComponent(registry.components, args.id);
      if (local && remote && compareVersions(local.version, remote.version) > 0) {
        console.log(JSON.stringify({
          ok: true,
          results: [{
            id: args.id,
            version: local.version,
            enabled: local.status === 'enabled',
            previousVersion: local.version,
            alreadyUpToDate: true,
            ahead: true,
          }],
        }, null, 2));
        return;
      }
    }
    const ids = args.all
      ? Object.keys(installed.components).filter((id) => {
        if (downloadOnly(id)) return false;
        const remote = getComponent(registry.components, id);
        const local = installedRecord(installed, id);
        return Boolean(remote && local && compareVersions(local.version, remote.version) < 0);
      })
      : [args.id];
    const updatePriority = (id) => (id === 'skill' ? 0 : id === 'panel' ? 1 : 2);
    ids.sort((left, right) => updatePriority(left) - updatePriority(right));
    const results = [];
    const failed = [];
    for (let index = 0; index < ids.length; index += 1) {
      let result;
      try {
        result = args.action === 'install'
          ? await installComponent(ids[index], args.app)
          : await updateComponent(ids[index], args.app);
      } catch (error) {
        if (!args.all) throw error;
        failed.push({ id: ids[index], error: error.message });
        continue;
      }
      results.push(result);
      // reexec 移出单项容错：一旦触发即由新技能子进程完全接管，失败时不得由旧脚本续跑剩余组件
      if (ids[index] === 'skill' && args.all && reexecUpdatedSkill(args, ids.length - index - 1)) return;
    }
    if (failed.length) {
      console.log(JSON.stringify({ ok: false, results, failed }, null, 2));
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify({ ok: true, results }, null, 2));
    }
    return;
  }
  if (args.action === 'repair' && args.all) {
    const installedAll = migrateInstalled('', args.app);
    const repairIds = Object.keys(installedAll.components).filter((id) => {
      if (id === 'skill' || downloadOnly(id)) return false;
      const record = installedRecord(installedAll, id);
      return Boolean(record && record.status !== 'declined');
    });
    repairIds.sort((left, right) => (left === 'panel' ? -1 : right === 'panel' ? 1 : 0));
    const results = [];
    const failed = [];
    for (const id of repairIds) {
      try {
        results.push(await lifecycle('repair', id, args.app));
      } catch (error) {
        failed.push({ id, error: error.message });
      }
    }
    if (failed.length) {
      console.log(JSON.stringify({ ok: false, results, failed }, null, 2));
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify({ ok: true, results }, null, 2));
    }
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
    if (downloadOnly(id)) continue;
    const record = installedRecord(installed, id);
    if (record) {
      components[id] = { ...components[id], ...inspect(id, args.app, '', components[id].local), registered: true };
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
  const result = { ok: true, file: installedPath(), components };
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else printStatus(result);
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
