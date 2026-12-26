#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { findClientApp, distDirOf } from '../../src/client-app.mjs';
import { fetchPetData, parseInput } from '../../src/pet/install.js';

const CELL_HEIGHT = 208;
const ATLAS_WIDTH = 1536;
const MIN_ATLAS_HEIGHT = 1872;

export function petHome(env = process.env) {
  const kimiHome = env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
  return path.join(kimiHome, 'kcm', 'pets');
}

function defaultConfig() {
  return { enabled: false, activeId: '', scale: 100, revision: 0 };
}

function normalizeConfig(raw) {
  const scale = Number(raw?.scale);
  return {
    enabled: raw?.enabled === true,
    activeId: typeof raw?.activeId === 'string' ? raw.activeId : '',
    scale: Number.isFinite(scale) ? Math.min(150, Math.max(50, Math.round(scale))) : 100,
    revision: Number.isFinite(raw?.revision) ? raw.revision : 0
  };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function writeJson(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readLibrary(home) {
  const config = normalizeConfig(readJson(path.join(home, 'config.json'), {}));
  const rawPets = readJson(path.join(home, 'pets.json'), []);
  const pets = Array.isArray(rawPets) ? rawPets.filter((pet) =>
    pet && /^pet-[a-z0-9-]+$/.test(pet.id) && typeof pet.name === 'string'
  ) : [];
  if (config.activeId && !pets.some((pet) => pet.id === config.activeId)) config.activeId = '';
  if (!config.activeId) config.enabled = false;
  return { config, pets };
}

function saveLibrary(home, config, pets) {
  writeJson(path.join(home, 'pets.json'), pets);
  writeJson(path.join(home, 'config.json'), config);
}

function syncRegisteredPetStatus(home, enabled) {
  const file = path.join(path.dirname(home), 'installed.json');
  if (!fs.existsSync(file)) return;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const record = data?.components?.pet;
    if (!record || (record.status !== 'enabled' && record.status !== 'disabled')) return;
    const nextStatus = enabled ? 'enabled' : 'disabled';
    if (record.status === nextStatus) return;
    record.status = nextStatus;
    writeJson(file, data);
  } catch (error) {
    console.warn(`宠物登记状态同步失败：${error.message}`);
  }
}

function snapshotAssets(home) {
  const dir = path.join(home, 'assets');
  const files = new Map();
  if (!fs.existsSync(dir)) return { existed: false, files };
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) files.set(entry.name, fs.readFileSync(path.join(dir, entry.name)));
  }
  return { existed: true, files };
}

function restoreAssets(home, snapshot) {
  const dir = path.join(home, 'assets');
  if (!snapshot.existed) {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && !snapshot.files.has(entry.name)) fs.rmSync(path.join(dir, entry.name), { force: true });
  }
  for (const [name, bytes] of snapshot.files) {
    const file = path.join(dir, name);
    const current = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (!current || !current.equals(bytes)) writeFileAtomic(file, bytes);
  }
}

function restoreRawFile(file, bytes) {
  if (bytes === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  writeFileAtomic(file, bytes);
}

function touch(config) {
  config.revision = Math.max(Date.now(), config.revision + 1);
}

function assetExtension(pet) {
  return pet?.assetExt === 'png' ? 'png' : 'webp';
}

function assetPath(home, pet) {
  return path.join(home, 'assets', `${pet.id}.${assetExtension(pet)}`);
}

export function webpDimensions(bytes) {
  const data = Uint8Array.from(bytes);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const text = (offset, length) => String.fromCharCode(...data.subarray(offset, offset + length));
  if (data.length < 20 || text(0, 4) !== 'RIFF' || text(8, 4) !== 'WEBP') {
    throw new Error('spritesheet.webp 不是有效 WebP 图片');
  }
  let offset = 12;
  while (offset + 8 <= data.length) {
    const type = text(offset, 4);
    const size = view.getUint32(offset + 4, true);
    const payload = offset + 8;
    if (payload + size > data.length) break;
    if (type === 'VP8X' && size >= 10) {
      return {
        width: 1 + data[payload + 4] + (data[payload + 5] << 8) + (data[payload + 6] << 16),
        height: 1 + data[payload + 7] + (data[payload + 8] << 8) + (data[payload + 9] << 16)
      };
    }
    if (type === 'VP8 ' && size >= 10 && data[payload + 3] === 0x9d && data[payload + 4] === 0x01 && data[payload + 5] === 0x2a) {
      return {
        width: view.getUint16(payload + 6, true) & 0x3fff,
        height: view.getUint16(payload + 8, true) & 0x3fff
      };
    }
    if (type === 'VP8L' && size >= 5 && data[payload] === 0x2f) {
      const bits = data[payload + 1] + (data[payload + 2] << 8) + (data[payload + 3] << 16) + (data[payload + 4] << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    offset = payload + size + (size % 2);
  }
  throw new Error('无法读取 WebP 图集尺寸');
}

export function pngDimensions(bytes) {
  const data = Uint8Array.from(bytes);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (data.length < 24 || !signature.every((value, index) => data[index] === value) || String.fromCharCode(...data.subarray(12, 16)) !== 'IHDR') {
    throw new Error('spritesheet.png 不是有效 PNG 图片');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

function imageDimensions(bytes, mime) {
  return mime === 'image/png' ? pngDimensions(bytes) : webpDimensions(bytes);
}

let crcTable = null;
function crc32(bytes, start, end) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function validatePngStructure(bytes) {
  const data = Uint8Array.from(bytes);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 8;
  let sawIend = false;
  let sawIdat = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  const idatParts = [];
  while (offset < data.length) {
    if (offset + 12 > data.length) throw new Error('PNG 数据块不完整');
    const length = view.getUint32(offset, false);
    if (length > 0x7fffffff || offset + 12 + length > data.length) throw new Error('PNG 数据块长度越界');
    const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
    const expectedCrc = view.getUint32(offset + 8 + length, false);
    if (crc32(data, offset + 4, offset + 8 + length) !== expectedCrc) throw new Error(`PNG ${type} CRC 校验失败`);
    if (type === 'IHDR') {
      if (offset !== 8 || length !== 13) throw new Error('PNG IHDR 头异常');
      width = view.getUint32(offset + 8, false);
      height = view.getUint32(offset + 12, false);
      bitDepth = data[offset + 16];
      colorType = data[offset + 17];
      interlace = data[offset + 20];
      const validDepths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!validDepths[colorType]?.includes(bitDepth) || !(interlace === 0 || interlace === 1)) {
        throw new Error('PNG IHDR 参数非法');
      }
    }
    if (type === 'IDAT') {
      sawIdat = true;
      idatParts.push(Buffer.from(data.subarray(offset + 8, offset + 8 + length)));
    }
    if (type === 'IEND') {
      if (length !== 0) throw new Error('PNG IEND 长度异常');
      sawIend = true;
      break;
    }
    offset += 12 + length;
  }
  if (!sawIend || !sawIdat) throw new Error('PNG 缺少图像数据或 IEND 结束块');
  let expectedLength = 0;
  if (interlace === 0) {
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
    expectedLength = height * (rowBytes + 1);
  }
  let inflated;
  try {
    inflated = inflateSync(Buffer.concat(idatParts), {
      maxOutputLength: interlace === 0 ? Math.min(Math.max(1, expectedLength), 256 * 1024 * 1024) : 256 * 1024 * 1024
    });
  } catch {
    throw new Error('PNG IDAT 数据流损坏或超出预期长度');
  }
  if (inflated.length === 0 || (interlace === 0 && inflated.length !== expectedLength)) {
    throw new Error('PNG IDAT 解压长度与图像尺寸不符');
  }
}

function validateWebpStructure(bytes) {
  const data = Uint8Array.from(bytes);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(4, true) + 8 > data.length) throw new Error('WebP RIFF 长度越界');
  let offset = 12;
  let hasImage = false;
  let canvas = null;
  let frameSize = null;
  while (offset < data.length) {
    if (offset + 8 > data.length) {
      if (offset + 1 === data.length && data[offset] === 0) break;
      throw new Error('WebP 尾部数据不完整');
    }
    const type = String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    const payload = offset + 8;
    if (payload + size > data.length) throw new Error('WebP 数据块长度越界');
    if (type === 'VP8X' && size >= 10) {
      canvas = {
        width: 1 + data[payload + 4] + (data[payload + 5] << 8) + (data[payload + 6] << 16),
        height: 1 + data[payload + 7] + (data[payload + 8] << 8) + (data[payload + 9] << 16)
      };
    }
    if (type === 'VP8 ' && size >= 10 && (data[payload] & 1) === 0
      && data[payload + 3] === 0x9d && data[payload + 4] === 0x01 && data[payload + 5] === 0x2a) {
      hasImage = true;
      frameSize = { width: view.getUint16(payload + 6, true) & 0x3fff, height: view.getUint16(payload + 8, true) & 0x3fff };
    }
    if (type === 'VP8L' && size >= 5 && data[payload] === 0x2f) {
      hasImage = true;
      const bits = data[payload + 1] + (data[payload + 2] << 8) + (data[payload + 3] << 16) + (data[payload + 4] << 24);
      frameSize = { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (type === 'ANMF' && size >= 16) hasImage = true;
    offset = payload + size + (size % 2);
  }
  if (!hasImage) throw new Error('WebP 缺少有效的 VP8/VP8L 图像数据块');
  if (canvas && frameSize && (canvas.width !== frameSize.width || canvas.height !== frameSize.height)) {
    throw new Error('WebP 内层图像尺寸与 VP8X 画布不一致');
  }
}

function validateAtlas(bytes, mime) {
  const { width, height } = imageDimensions(bytes, mime);
  if (width !== ATLAS_WIDTH || height % CELL_HEIGHT !== 0 || height < MIN_ATLAS_HEIGHT) {
    throw new Error(`图集尺寸 ${width}x${height} 不符合 Codex 契约（${ATLAS_WIDTH}x${MIN_ATLAS_HEIGHT} 起）`);
  }
  if (mime === 'image/png') validatePngStructure(bytes);
  else validateWebpStructure(bytes);
}

export function publishPet(home, config, pets, appArg = '') {
  const app = findClientApp({ app: appArg });
  if (!app) throw new Error('未找到 Kimi Code 客户端；可用 --app 指定客户端目录');
  const payload = path.join(distDirOf(app), 'kcm');
  if (!fs.existsSync(path.join(payload, 'loader.js'))) throw new Error('客户端尚未安装面板补丁，请先安装面板');
  const runtime = path.join(payload, 'pet');
  fs.mkdirSync(runtime, { recursive: true });
  const active = pets.find((pet) => pet.id === config.activeId);
  if (config.enabled && !active) throw new Error('当前宠物不存在，请先安装或切换宠物');
  const assetExt = active ? assetExtension(active) : 'webp';
  if (active) {
    const source = assetPath(home, active);
    if (!fs.existsSync(source)) throw new Error(`宠物素材缺失：${active.name}，请重新安装`);
    const temp = path.join(runtime, `active.tmp-${process.pid}-${randomUUID().slice(0, 8)}.${assetExt}`);
    fs.copyFileSync(source, temp);
    fs.renameSync(temp, path.join(runtime, `active.${assetExt}`));
    const otherExt = assetExt === 'png' ? 'webp' : 'png';
    fs.rmSync(path.join(runtime, `active.${otherExt}`), { force: true });
  } else {
    fs.rmSync(path.join(runtime, 'active.webp'), { force: true });
    fs.rmSync(path.join(runtime, 'active.png'), { force: true });
  }
  const publicConfig = {
    enabled: config.enabled,
    activeId: config.activeId,
    scale: config.scale,
    revision: config.revision,
    assetExt
  };
  const target = path.join(runtime, 'config.js');
  const temp = path.join(runtime, `config.tmp-${process.pid}-${randomUUID().slice(0, 8)}.js`);
  fs.writeFileSync(temp, `window.__kcmPetConfig = ${JSON.stringify(publicConfig)};\n`);
  fs.renameSync(temp, target);
  return { app, runtime, config: publicConfig };
}

async function downloadAndAdd(home, config, pets, input, fetchOptions) {
  const { imageBytes, mime, info } = await fetchPetData(parseInput(input), '', fetchOptions);
  validateAtlas(imageBytes, mime);
  const existing = info.sourceUrl
    ? pets.find((pet) => pet.sourceUrl && pet.sourceUrl !== 'awesome-codex-pet' && pet.sourceUrl === info.sourceUrl)
    : undefined;
  const id = existing?.id || `pet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const record = {
    id,
    originalId: String(info.id || '').slice(0, 200),
    name: String(info.name || '未命名').slice(0, 200),
    author: String(info.author || '').slice(0, 200),
    source: String(info.source || '').slice(0, 200),
    sourceUrl: String(info.sourceUrl || '').slice(0, 2000),
    addedAt: existing?.addedAt || Date.now(),
    assetExt: mime === 'image/png' ? 'png' : 'webp'
  };
  const previousTarget = existing ? assetPath(home, existing) : '';
  const target = assetPath(home, record);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(temp, imageBytes);
  fs.renameSync(temp, target);
  if (previousTarget && previousTarget !== target) fs.rmSync(previousTarget, { force: true });
  const index = pets.findIndex((pet) => pet.id === id);
  if (index >= 0) pets[index] = record;
  else pets.push(record);
  config.activeId = id;
  touch(config);
  return record;
}

function findPet(pets, value) {
  const needle = String(value || '').trim().toLowerCase();
  const matches = pets.filter((pet) => pet.id.toLowerCase() === needle || pet.name.toLowerCase() === needle);
  if (!matches.length) throw new Error(`没有找到宠物：${value}`);
  if (matches.length > 1) throw new Error(`名称不唯一，请使用宠物 ID：${matches.map((pet) => pet.id).join(', ')}`);
  return matches[0];
}

const HOME_LOCK_STALE_MS = 5 * 60_000;
const HOME_LOCK_TIMEOUT_MS = 60_000;
const HOME_LOCK_RETRY_MS = 25;
const homeQueues = new Map();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function isHomeLockStale(lockDir) {
  let stat;
  try { stat = fs.statSync(lockDir); } catch { return false; }
  const owner = readJson(path.join(lockDir, 'owner.json'), null);
  const age = Date.now() - Number(stat.mtimeMs || 0);
  if (owner && Number.isInteger(owner.pid) && owner.pid !== process.pid && !isPidAlive(owner.pid)) return true;
  if (!owner) return age > 5_000;
  return age > HOME_LOCK_STALE_MS;
}

async function acquireHomeLock(home) {
  fs.mkdirSync(home, { recursive: true });
  const lockDir = path.join(home, '.manage.lock');
  const token = randomUUID();
  const deadline = Date.now() + HOME_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      fs.mkdirSync(lockDir);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (isHomeLockStale(lockDir)) {
        const trash = `${lockDir}.stale-${token.slice(0, 8)}`;
        try {
          fs.renameSync(lockDir, trash);
          fs.rmSync(trash, { recursive: true, force: true });
        } catch {}
        continue;
      }
      if (Date.now() >= deadline) throw new Error('宠物素材库正在被其他进程修改，等待锁超时');
      await new Promise((resolve) => setTimeout(resolve, HOME_LOCK_RETRY_MS));
      continue;
    }
    try {
      fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
    } catch (error) {
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
      throw error;
    }
    return () => {
      const current = readJson(path.join(lockDir, 'owner.json'), null);
      if (current?.token !== token) return;
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
    };
  }
}

export function managePet(action, value, options = {}) {
  const opts = { home: petHome(), app: '', installer: downloadAndAdd, fetchOptions: undefined, ...options };
  const key = path.resolve(opts.home);
  const readOnly = action === 'status' || action === 'list';
  const task = (homeQueues.get(key) || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (readOnly) return runManagePet(action, value, opts);
      const release = await acquireHomeLock(opts.home);
      try {
        return await runManagePet(action, value, opts);
      } finally {
        release();
      }
    });
  homeQueues.set(key, task);
  const cleanup = () => { if (homeQueues.get(key) === task) homeQueues.delete(key); };
  task.then(cleanup, cleanup);
  return task;
}

async function runManagePet(action, value, { home = petHome(), app = '', installer = downloadAndAdd, fetchOptions } = {}) {
  const { config, pets } = readLibrary(home);
  if (action === 'status') return { config, pets };
  if (action === 'list') return { pets };
  const previousEnabled = config.enabled;
  const configFile = path.join(home, 'config.json');
  const petsFile = path.join(home, 'pets.json');
  const originalConfigBytes = fs.existsSync(configFile) ? fs.readFileSync(configFile) : null;
  const originalPetsBytes = fs.existsSync(petsFile) ? fs.readFileSync(petsFile) : null;
  const originalAssets = snapshotAssets(home);
  const removeAfterPublish = [];
  try {
    if (action === 'enable') {
      if (!findClientApp({ app })) throw new Error('未找到 Kimi Code 客户端；可用 --app 指定客户端目录');
      if (!config.activeId && pets.length) config.activeId = pets[0].id;
      if (!config.activeId) return { config, pets, active: null, needsInstall: true };
      config.enabled = true;
    } else if (action === 'disable') config.enabled = false;
    else if (action === 'install') {
      if (!value) throw new Error('请提供宠物网页链接、安装命令或 slug');
      await installer(home, config, pets, value, fetchOptions);
      config.enabled = true;
    } else if (action === 'switch') {
      config.activeId = findPet(pets, value).id;
    } else if (action === 'scale') {
      const scale = Number(value);
      if (!Number.isFinite(scale)) throw new Error('大小必须是 50–150 的数字');
      config.scale = Math.min(150, Math.max(50, Math.round(scale)));
    } else if (action === 'remove') {
      const pet = findPet(pets, value);
      pets.splice(pets.indexOf(pet), 1);
      removeAfterPublish.push(assetPath(home, pet));
      if (config.activeId === pet.id) config.activeId = pets[0]?.id || '';
      if (!config.activeId) config.enabled = false;
    } else if (action !== 'repair') throw new Error(`未知操作：${action}`);
    touch(config);
    saveLibrary(home, config, pets);
    const published = publishPet(home, config, pets, app);
    for (const asset of removeAfterPublish) fs.rmSync(asset, { force: true });
    if (previousEnabled !== config.enabled) syncRegisteredPetStatus(home, config.enabled);
    return { config, pets, active: pets.find((pet) => pet.id === config.activeId) || null, runtime: published.runtime };
  } catch (error) {
    try {
      restoreRawFile(configFile, originalConfigBytes);
      restoreRawFile(petsFile, originalPetsBytes);
      restoreAssets(home, originalAssets);
    } catch (restoreError) {
      error.message += `；素材库回滚失败：${restoreError.message}`;
    }
    try {
      const oldLibrary = readLibrary(home);
      publishPet(home, oldLibrary.config, oldLibrary.pets, app);
    } catch { /* 尽力恢复运行副本 */ }
    throw error;
  }
}

function parseArgs(argv) {
  const positional = [];
  let app = '';
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--app') app = argv[++i] || '';
    else if (argv[i].startsWith('--app=')) app = argv[i].slice(6);
    else if (argv[i] === '--json') json = true;
    else positional.push(argv[i]);
  }
  return { action: positional[0] || 'status', value: positional.slice(1).join(' '), app, json };
}

function printHuman(action, result) {
  if (action === 'list') {
    if (!result.pets.length) console.log('尚未安装宠物');
    for (const pet of result.pets) console.log(`${pet.id}\t${pet.name}${pet.author ? ` by ${pet.author}` : ''}`);
    return;
  }
  if (result.needsInstall) {
    console.log('尚未安装宠物，请先提供宠物网页链接；不会自动下载默认宠物。');
    return;
  }
  const active = result.active || result.pets.find((pet) => pet.id === result.config.activeId);
  console.log(`宠物功能：${result.config.enabled ? '已开启' : '已关闭'}`);
  console.log(`当前宠物：${active?.name || '无'}`);
  console.log(`大小：${result.config.scale}%`);
  console.log(`已安装：${result.pets.length} 只`);
  if (result.runtime) console.log('客户端配置已更新，宠物会在约 1 秒内生效');
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  managePet(args.action, args.value, { app: args.app }).then((result) => {
    if (args.json) console.log(JSON.stringify({ ok: true, action: args.action, ...result }, null, 2));
    else printHuman(args.action, result);
  }).catch((error) => {
    console.error(`FAIL  ${error.message}`);
    process.exitCode = 1;
  });
}
