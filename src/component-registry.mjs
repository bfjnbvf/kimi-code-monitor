import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { unzip } from './pet/install.js';

export const REGISTRY_SCHEMA_VERSION = 1;

const COMPONENT_ID_RE = /^[a-z][a-z0-9-]*$/;
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const RELEASE_TAG_RE = /^(?!.*\.\.)(?!\.)(?!.*\.$)[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RELEASE_ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/;

export function isValidComponentId(id) {
  return typeof id === 'string' && COMPONENT_ID_RE.test(id) && !RESERVED_KEYS.has(id);
}

export function assertValidComponentId(id) {
  if (!isValidComponentId(id)) throw new Error(`组件 ID 无效：${String(id)}`);
}

function readOwn(map, key) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  if (!Object.prototype.hasOwnProperty.call(map, key)) return null;
  return map[key];
}

export function getComponent(components, id) {
  assertValidComponentId(id);
  return readOwn(components, id);
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function compareVersions(left, right) {
  const parse = (value) => {
    const text = String(value).trim();
    if (!/^\d+(?:\.\d+)*$/.test(text)) throw new Error(`无效版本号：${value}`);
    return text.split('.').map(Number);
  };
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function isSafeRelativePath(value, { zip = false } = {}) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0')) return false;
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)) return false;
  if (value.split('/').some((part) => !part || part === '.' || part === '..')) return false;
  return !zip || value.endsWith('.zip');
}

function isInsideDirectory(base, target) {
  const relative = path.relative(base, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function parseRepoPath(value) {
  let repo;
  try { repo = new URL(value); } catch { throw new Error('注册表 repo 无效'); }
  if (repo.protocol !== 'https:' || repo.host !== 'github.com' || repo.username || repo.password || repo.search || repo.hash) {
    throw new Error('注册表 repo 必须是有效的 GitHub 仓库地址');
  }
  if (!/^\/[\w.-]+\/[\w.-]+\/?$/.test(repo.pathname) || repo.pathname.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error('注册表 repo 路径无效');
  }
  return repo.pathname.replace(/^\//, '').replace(/\/$/, '');
}

function hasReleaseAsset(component) {
  return Boolean(component) && (component.tag !== undefined || component.asset !== undefined);
}

function validateReleaseAsset(component, id) {
  if (!hasReleaseAsset(component)) return;
  if (typeof component.tag !== 'string' || !RELEASE_TAG_RE.test(component.tag)) {
    throw new Error(`${id} release tag 无效`);
  }
  if (typeof component.asset !== 'string' || !RELEASE_ASSET_RE.test(component.asset) || component.asset.includes('..')) {
    throw new Error(`${id} release asset 无效`);
  }
}

export function parseRegistry(text) {
  const registry = typeof text === 'string' ? JSON.parse(text) : text;
  if (registry?.schemaVersion !== REGISTRY_SCHEMA_VERSION) throw new Error('注册表 schemaVersion 不受支持');
  parseRepoPath(registry.repo);
  if (!registry.components || typeof registry.components !== 'object' || Array.isArray(registry.components)) {
    throw new Error('注册表 components 无效');
  }
  for (const [id, component] of Object.entries(registry.components)) {
    assertValidComponentId(id);
    if (!component || typeof component !== 'object' || Array.isArray(component)) throw new Error(`组件记录无效：${id}`);
    compareVersions(component.version, component.version);
    if (!/^[a-f0-9]{40}$/.test(component.ref || '')) throw new Error(`${id} 缺少完整 commit ref`);
    if (!isSafeRelativePath(component.payload, { zip: true })) throw new Error(`${id} payload 必须是安全的 ZIP 路径`);
    if (!/^[a-f0-9]{64}$/.test(component.sha256 || '')) throw new Error(`${id} sha256 无效`);
    if (!isSafeRelativePath(component.changelog)) throw new Error(`${id} changelog 路径无效`);
    validateReleaseAsset(component, id);
  }
  return registry;
}

export function packageUrl(registry, id) {
  const component = getComponent(registry?.components, id);
  if (!component) throw new Error(`注册表中不存在组件：${id}`);
  const repo = parseRepoPath(registry.repo);
  if (hasReleaseAsset(component)) {
    validateReleaseAsset(component, id);
    return `https://github.com/${repo}/releases/download/${component.tag}/${component.asset}`;
  }
  if (!/^[a-f0-9]{40}$/.test(component.ref || '') || !isSafeRelativePath(component.payload, { zip: true })) {
    throw new Error(`${id} 下载信息无效`);
  }
  return `https://raw.githubusercontent.com/${repo}/${component.ref}/${component.payload}`;
}

export function changelogUrl(registry, id) {
  const component = getComponent(registry?.components, id);
  if (!component) throw new Error(`注册表中不存在组件：${id}`);
  if (!/^[a-f0-9]{40}$/.test(component.ref || '') || !isSafeRelativePath(component.changelog)) {
    throw new Error(`${id} changelog 信息无效`);
  }
  const repo = parseRepoPath(registry.repo);
  return `https://raw.githubusercontent.com/${repo}/${component.ref}/${component.changelog}`;
}

export function componentStatus(local, remote) {
  if (!local) return 'not-installed';
  const comparison = compareVersions(local.version, remote.version);
  return comparison < 0 ? 'update' : comparison > 0 ? 'ahead' : 'up-to-date';
}

export function decideComponents(registry, installed) {
  const result = {};
  for (const [id, remote] of Object.entries(registry.components)) {
    assertValidComponentId(id);
    const local = readOwn(installed?.components, id);
    const status = componentStatus(local, remote);
    setOwn(result, id, {
      status,
      local: local?.version || null,
      remote: remote.version,
      enabled: local?.enabled ?? null,
      action: local && status === 'update' ? 'update' : null,
    });
  }
  return result;
}

export function installedPath(home = '') {
  const root = home || process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
  return path.join(root, 'kcm', 'installed.json');
}

function validateInstalled(value) {
  if (value?.schemaVersion !== 1 || !value.components || typeof value.components !== 'object' || Array.isArray(value.components)) {
    throw new Error('本地 installed.json 格式无效');
  }
  for (const [id, record] of Object.entries(value.components)) {
    assertValidComponentId(id);
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error(`本地组件记录无效：${id}`);
    compareVersions(record.version, record.version);
    if (typeof record.enabled !== 'boolean') throw new Error(`本地组件开关无效：${id}`);
  }
  return value;
}

export function readInstalled(home = '') {
  const file = installedPath(home);
  if (!fs.existsSync(file)) return { schemaVersion: 1, components: {} };
  return validateInstalled(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function writeInstalled(value, home = '') {
  validateInstalled(value);
  const file = installedPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function extractChangelog(text, fromVersion, toVersion) {
  const entries = [];
  const pattern = /^## v?(\d+(?:\.\d+)*)(?:\s|[（(])/gm;
  const matches = [...String(text).matchAll(pattern)];
  for (let i = 0; i < matches.length; i += 1) {
    const version = matches[i][1];
    const included = (!fromVersion || compareVersions(version, fromVersion) > 0)
      && compareVersions(version, toVersion) <= 0;
    if (!included) continue;
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    entries.push(text.slice(start, end).trim());
  }
  return entries;
}

function readZipEntryModes(buffer) {
  const modes = new Map();
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 22) return modes;
  const view = new DataView(buffer);
  const start = Math.max(0, bytes.length - 22 - 65535);
  let eocd = -1;
  for (let pos = bytes.length - 22; pos >= start; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50 && pos + 22 + view.getUint16(pos + 20, true) === bytes.length) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) return modes;
  const count = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i += 1) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) break;
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    if (pos + 46 + nameLen + extraLen + commentLen > bytes.length) break;
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    const hostOs = view.getUint16(pos + 4, true) >>> 8;
    if (hostOs === 3) modes.set(name, (view.getUint32(pos + 38, true) >>> 16) & 0xffff);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return modes;
}

function validateManifest(manifest) {
  assertValidComponentId(manifest?.id);
  compareVersions(manifest.version, manifest.version);
  if (manifest.defaultEnabled !== undefined && typeof manifest.defaultEnabled !== 'boolean') {
    throw new Error('组件包 defaultEnabled 必须是布尔值');
  }
  const adapter = manifest.adapter;
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter) || typeof adapter.entry !== 'string' || !adapter.entry) {
    throw new Error('组件包 component.json 不完整');
  }
  if (adapter.runtime !== undefined && adapter.runtime !== 'node' && adapter.runtime !== 'python') {
    throw new Error(`组件包运行时不支持：${adapter.runtime}`);
  }
  if (adapter.entry.startsWith('builtin:')) {
    if (manifest.id !== 'skill' || adapter.entry !== 'builtin:skill') {
      throw new Error(`组件包内置入口无效：${adapter.entry}`);
    }
  } else if (!isSafeRelativePath(adapter.entry)) {
    throw new Error(`组件包适配器入口路径无效：${adapter.entry}`);
  }
}

export async function extractPackage(bytes, destination) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const modes = readZipEntryModes(buffer);
  const files = await unzip(buffer, { maxTotalBytes: 512 * 1024 * 1024, maxEntryBytes: 256 * 1024 * 1024 });
  const componentFile = [...files.keys()]
    .filter((name) => name === 'component.json' || name.endsWith('/component.json'))
    .sort((left, right) => left.length - right.length)[0];
  if (!componentFile) throw new Error('组件包缺少 component.json');
  const manifest = JSON.parse(new TextDecoder().decode(files.get(componentFile)));
  validateManifest(manifest);
  const root = componentFile === 'component.json' ? '' : componentFile.slice(0, -'component.json'.length);
  const base = path.resolve(destination);
  fs.mkdirSync(base, { recursive: true, mode: 0o755 });
  for (const [name, content] of files) {
    if (!name.startsWith(root)) continue;
    const relative = name.slice(root.length);
    if (!relative || relative.endsWith('/')) continue;
    if (!isSafeRelativePath(relative)) throw new Error(`组件包路径不合法：${name}`);
    const target = path.resolve(base, relative);
    if (!isInsideDirectory(base, target)) throw new Error(`组件包路径越界：${name}`);
    const executable = Boolean(modes.get(name) & 0o111) || /\.(?:sh|bash)$/i.test(relative);
    const mode = executable ? 0o755 : 0o600;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    fs.writeFileSync(target, content, { mode });
    fs.chmodSync(target, mode);
  }
  return manifest;
}

export function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
