import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { unzip } from './pet/install.js';

export const REGISTRY_SCHEMA_VERSION = 1;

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

function safeRelative(value, { zip = false } = {}) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0')) return false;
  if (value.startsWith('/') || value.split('/').some((part) => !part || part === '.' || part === '..')) return false;
  return !zip || value.endsWith('.zip');
}

export function parseRegistry(text) {
  const registry = typeof text === 'string' ? JSON.parse(text) : text;
  if (registry?.schemaVersion !== REGISTRY_SCHEMA_VERSION) throw new Error('注册表 schemaVersion 不受支持');
  let repo;
  try { repo = new URL(registry.repo); } catch { throw new Error('注册表 repo 无效'); }
  if (repo.protocol !== 'https:' || repo.host !== 'github.com' || repo.username || repo.password || repo.search || repo.hash) {
    throw new Error('注册表 repo 必须是有效的 GitHub 仓库地址');
  }
  if (!/^\/[\w.-]+\/[\w.-]+\/?$/.test(repo.pathname)) throw new Error('注册表 repo 路径无效');
  if (!registry.components || typeof registry.components !== 'object' || Array.isArray(registry.components)) {
    throw new Error('注册表 components 无效');
  }
  for (const [id, component] of Object.entries(registry.components)) {
    if (!/^[a-z][a-z0-9-]*$/.test(id) || !component || typeof component !== 'object') throw new Error(`组件 ID 无效：${id}`);
    compareVersions(component.version, component.version);
    if (!/^[a-f0-9]{40}$/.test(component.ref || '')) throw new Error(`${id} 缺少完整 commit ref`);
    if (!safeRelative(component.payload, { zip: true })) throw new Error(`${id} payload 必须是安全的 ZIP 路径`);
    if (!/^[a-f0-9]{64}$/.test(component.sha256 || '')) throw new Error(`${id} sha256 无效`);
    if (!safeRelative(component.changelog)) throw new Error(`${id} changelog 路径无效`);
  }
  return registry;
}

export function packageUrl(registry, id) {
  const component = registry.components[id];
  if (!component) throw new Error(`注册表中不存在组件：${id}`);
  const repo = new URL(registry.repo).pathname.replace(/^\//, '').replace(/\/$/, '');
  return `https://raw.githubusercontent.com/${repo}/${component.ref}/${component.payload}`;
}

export function changelogUrl(registry, id) {
  const component = registry.components[id];
  if (!component) throw new Error(`注册表中不存在组件：${id}`);
  const repo = new URL(registry.repo).pathname.replace(/^\//, '').replace(/\/$/, '');
  return `https://raw.githubusercontent.com/${repo}/${component.ref}/${component.changelog}`;
}

export function componentStatus(local, remote) {
  if (!local) return 'not-installed';
  const comparison = compareVersions(local.version, remote.version);
  return comparison < 0 ? 'update' : comparison > 0 ? 'ahead' : 'up-to-date';
}

export function decideComponents(registry, installed) {
  return Object.fromEntries(Object.entries(registry.components).map(([id, remote]) => {
    const local = installed.components[id] || null;
    return [id, {
      status: componentStatus(local, remote),
      local: local?.version || null,
      remote: remote.version,
      enabled: local?.enabled ?? null,
      action: local ? (componentStatus(local, remote) === 'update' ? 'update' : null) : null,
    }];
  }));
}

export function installedPath(home = '') {
  const root = home || process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
  return path.join(root, 'kcm', 'installed.json');
}

export function readInstalled(home = '') {
  const file = installedPath(home);
  if (!fs.existsSync(file)) return { schemaVersion: 1, components: {} };
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (value?.schemaVersion !== 1 || !value.components || typeof value.components !== 'object' || Array.isArray(value.components)) {
    throw new Error('本地 installed.json 格式无效');
  }
  for (const [id, record] of Object.entries(value.components)) {
    if (!/^[a-z][a-z0-9-]*$/.test(id) || !record || typeof record !== 'object') throw new Error(`本地组件记录无效：${id}`);
    compareVersions(record.version, record.version);
    if (typeof record.enabled !== 'boolean') throw new Error(`本地组件开关无效：${id}`);
  }
  return value;
}

export function writeInstalled(value, home = '') {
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

export async function extractPackage(bytes, destination) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const files = await unzip(buffer, { maxTotalBytes: 512 * 1024 * 1024, maxEntryBytes: 256 * 1024 * 1024 });
  const componentFile = [...files.keys()]
    .filter((name) => name === 'component.json' || name.endsWith('/component.json'))
    .sort((left, right) => left.length - right.length)[0];
  if (!componentFile) throw new Error('组件包缺少 component.json');
  const manifest = JSON.parse(new TextDecoder().decode(files.get(componentFile)));
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.id || '') || !manifest.version || !manifest.adapter?.entry) {
    throw new Error('组件包 component.json 不完整');
  }
  const root = componentFile === 'component.json' ? '' : componentFile.slice(0, -'component.json'.length);
  fs.mkdirSync(destination, { recursive: true });
  for (const [name, content] of files) {
    if (!name.startsWith(root)) continue;
    const relative = name.slice(root.length);
    if (!relative || relative.endsWith('/')) continue;
    const target = path.join(destination, relative);
    if (path.relative(destination, target).startsWith('..')) throw new Error(`组件包路径越界：${name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { mode: 0o600 });
  }
  return manifest;
}

export function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
