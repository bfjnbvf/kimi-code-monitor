import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { managePet } from '../components/pet/pet-manager.mjs';
import { fetchBytes, fetchPetData, parseInput } from '../src/pet/install.js';
import { INDEX_VERSION, scanFile } from '../src/cli-usage.js';
import { cellWidth, moduleOptions, readQuota, render } from '../src/cli-hud/hud.mjs';
import { refreshQuota } from '../src/cli-hud/quota-worker.mjs';
import { install } from '../scripts/install-cli-hud.mjs';

function makeClient(root) {
  const dist = path.join(root, 'app', 'Contents', 'Resources', 'desktop-dist');
  fs.mkdirSync(path.join(dist, 'kcm'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(dist, 'kcm', 'loader.js'), '// loader');
  return path.join(root, 'app');
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcBuf), 0);
  return Buffer.concat([length, crcBuf, crc]);
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePng(width = 1536, height = 1872, rawData = null) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = rawData || Buffer.alloc(height * (1 + width * 4));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function makeWebp(canvasWidth, canvasHeight, innerWidth, innerHeight) {
  const vp8lSize = 5;
  const bytes = Buffer.alloc(12 + 8 + 10 + 8 + vp8lSize + 1);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WEBP', 8);
  bytes.write('VP8X', 12);
  bytes.writeUInt32LE(10, 16);
  const cw = canvasWidth - 1;
  const ch = canvasHeight - 1;
  bytes[24] = cw & 255;
  bytes[25] = (cw >> 8) & 255;
  bytes[26] = (cw >> 16) & 255;
  bytes[27] = ch & 255;
  bytes[28] = (ch >> 8) & 255;
  bytes[29] = (ch >> 16) & 255;
  const chunk = 30;
  bytes.write('VP8L', chunk);
  bytes.writeUInt32LE(vp8lSize, chunk + 4);
  const p = chunk + 8;
  bytes[p] = 0x2f;
  const bits = ((innerWidth - 1) | ((innerHeight - 1) << 14)) >>> 0;
  bytes[p + 1] = bits & 255;
  bytes[p + 2] = (bits >> 8) & 255;
  bytes[p + 3] = (bits >> 16) & 255;
  bytes[p + 4] = (bits >> 24) & 255;
  return bytes;
}

function petFetchFor(imageBytes, mime = 'image/webp', petJsonUrl = 'https://assets.petdex.dev/pets/demo/pet.json') {
  const isPng = mime === 'image/png';
  const spriteUrl = isPng ? 'https://assets.petdex.dev/pets/demo/spritesheet.png' : 'https://assets.petdex.dev/pets/demo/sprite.webp';
  return async (url) => {
    if (url === petJsonUrl) {
      return new Response(JSON.stringify({ id: 'demo', display_name: 'Demo' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === spriteUrl) {
      return new Response(imageBytes, { status: 200, headers: { 'content-type': mime } });
    }
    if (url.startsWith('https://petdex.dev/')) {
      return new Response(`<a href="${petJsonUrl}">meta</a><img src="${spriteUrl}">`, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return new Response('not found', { status: 404 });
  };
}

function runLoaderHarness() {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><aside class="side"><div class="col"></div></aside></body></html>', {
    url: 'http://localhost:3000/?kimi_origin=http%3A%2F%2F127.0.0.1%3A61545',
    pretendToBeVisual: true, runScripts: 'outside-only'
  });
  const { window } = dom;
  const timers = new Map();
  let timerId = 0;
  window.setTimeout = (cb, ms) => { const id = ++timerId; timers.set(id, { cb, ms }); return id; };
  window.clearTimeout = (id) => timers.delete(id);
  window.setInterval = () => ++timerId;
  window.clearInterval = () => {};

  const pushes = [];
  window.__kcm = { push: (msg) => pushes.push(msg) };
  const petScripts = [];
  const walletScripts = [];
  const append = window.document.head.appendChild.bind(window.document.head);
  window.document.head.appendChild = (node) => {
    if (node.tagName !== 'SCRIPT') return append(node);
    if (node.src.includes('/kcm/pet/config.js')) petScripts.push(node);
    else if (node.src.includes('/kcm/wallet.js')) walletScripts.push(node);
    return node;
  };

  window.eval(fs.readFileSync(new URL('../src/panel-app/patch/loader.js', import.meta.url), 'utf8'));
  const flushMicrotasks = async () => { await Promise.resolve(); await Promise.resolve(); };
  const stepTimer = async () => {
    const due = [...timers.entries()].filter(([, item]) => item.ms < 60_000);
    assert.ok(due.length > 0, 'expected a due poll timer');
    for (const [id, item] of due) {
      timers.delete(id);
      item.cb();
    }
    await flushMicrotasks();
  };
  return {
    window, petScripts, walletScripts, flushMicrotasks, stepTimer,
    petPushes: () => pushes.filter((p) => p.type === 'petConfig'),
    walletPushes: () => pushes.filter((p) => p.type === 'quota' && p.quota && 'wallet' in p.quota),
    close: () => dom.window.close()
  };
}

test('1. petPoller 兜底关闭后即使原配置内容/revision 完全不变也会强制恢复推送，wallet 去重不变', async () => {
  const h = runLoaderHarness();
  try {
    await h.flushMicrotasks();
    const cfg = { enabled: true, activeId: 'pet-1', scale: 100, revision: 7, assetExt: 'webp' };
    h.window.__kcmPetConfig = { ...cfg };
    h.petScripts.at(-1).onload();
    assert.equal(h.petPushes().filter((p) => p.config.enabled === true).length, 1);

    for (let i = 0; i < 2; i += 1) {
      h.petScripts.at(-1).onerror();
      await h.stepTimer();
    }
    h.petScripts.at(-1).onerror();
    await h.flushMicrotasks();
    assert.equal(h.petPushes().filter((p) => p.config.enabled === false).length, 1, '3 次失败应推兜底关闭');

    // 退避定时器触发新一轮 load 后，恢复内容完全相同的 rev7 配置（不改 revision）
    await h.stepTimer();
    h.window.__kcmPetConfig = { ...cfg };
    h.petScripts.at(-1).onload();
    await h.flushMicrotasks();
    const enabledPushes = h.petPushes().filter((p) => p.config.enabled === true);
    assert.equal(enabledPushes.length, 2, '恢复同一 rev7 配置必须绕过 lastText 去重再推一次 enabled:true');
    assert.equal(h.petPushes().at(-1).config.enabled, true);

    // wallet 仍按文本去重：同内容连续 onload 不重复推送
    h.window.__kcmWallet = { wallet: 12.5, fetchedAt: 123 };
    h.walletScripts.at(-1).onload();
    h.walletScripts.at(-1).onload();
    assert.equal(h.walletPushes().length, 1, 'wallet 的 lastText 去重不受影响');
  } finally {
    h.close();
  }
});

function textFile(text, lastModified = 1000) {
  const bytes = Buffer.from(text);
  const slices = [];
  return {
    slices,
    size: bytes.length,
    lastModified,
    slice(start, end) {
      slices.push([start, end]);
      const part = bytes.subarray(start, end);
      return { arrayBuffer: async () => part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) };
    }
  };
}

const usageRecord = (input, time) => JSON.stringify({ type: 'usage.record', time, usage: { inputOther: input } });

test('2. scanFile：更大的原子替换文件回退全扫不残留旧桶，纯追加仅检查头尾与新增记录，旧无 headHash 索引回退全扫', async () => {
  const now = Date.now();
  const nextDay = now + 24 * 3600 * 1000;
  const oldText = Array.from({ length: 12 }, () => usageRecord(10, now)).join('\n') + '\n';
  const initial = await scanFile(textFile(oldText), null);
  assert.ok(initial.headHash, 'scanFile 返回 headHash');
  assert.equal(INDEX_VERSION, 7);

  // 更大文件替换：长度更长但头部完全不同
  const newText = [
    usageRecord(999, nextDay),
    ...Array.from({ length: 40 }, () => usageRecord(20, nextDay))
  ].join('\n') + '\n';
  const replaced = textFile(newText);
  assert.ok(replaced.size > oldText.length);
  const afterReplace = await scanFile(replaced, initial);
  const d = new Date(nextDay);
  const nextDayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.equal(afterReplace.usageRecords, 41);
  assert.deepEqual(afterReplace.daily[nextDayKey], { input: 1799, output: 0, cacheRead: 0 });
  assert.deepEqual(Object.keys(afterReplace.daily), [nextDayKey], '旧天桶不得残留');

  // 纯追加（文件 <4KB 也正确比对同区间前缀）
  const appendedText = newText + usageRecord(33, nextDay) + '\n';
  const appended = textFile(appendedText);
  const appendSlices = appended.slices;
  const afterAppend = await scanFile(appended, afterReplace);
  assert.equal(afterAppend.usageRecords, 42);
  assert.equal(appendSlices.length, 2, '纯追加只有 1 次头哈希读取 + 1 次尾部续读');
  assert.equal(appendSlices[0][0], 0);
  assert.ok(appendSlices[0][1] <= 4096);
  assert.equal(appendSlices[1][0], afterReplace.offset, '尾部 range 起点等于旧 offset');

  // 旧索引缺 headHash：回退全量重扫一次并重建桶
  const legacyPrevious = { ...afterAppend, daily: { '1999-01-01': { input: 555, output: 0, cacheRead: 0 } } };
  delete legacyPrevious.headHash;
  const legacyFile = textFile(appendedText);
  const rebuilt = await scanFile(legacyFile, legacyPrevious);
  assert.equal(rebuilt.usageRecords, 42);
  assert.equal(rebuilt.daily['1999-01-01'], undefined, '旧伪造/残留桶在全量重建后清除');
  assert.ok(legacyFile.slices.some(([start]) => start === 0));

  // 大文件（>4KB）纯追加：头哈希固定读 4096 字节，尾部只读新增部分
  const bigOld = Array.from({ length: 200 }, () => usageRecord(10, now)).join('\n') + '\n';
  const bigInitial = await scanFile(textFile(bigOld), null);
  const bigAppendedText = `${bigOld}${usageRecord(77, now + 1000)}\n`;
  const bigAppended = textFile(bigAppendedText);
  const bigAfter = await scanFile(bigAppended, bigInitial);
  assert.equal(bigAfter.usageRecords, 201);
  assert.equal(bigAfter.daily[bigInitialDateKey(bigOld, now)].input, bigInitial.daily[bigInitialDateKey(bigOld, now)].input + 77);
  assert.deepEqual(bigAppended.slices, [[0, 4096], [bigInitial.offset - 4096, bigInitial.offset], [bigInitial.offset, bigAppended.size], [bigAppended.size - 4096, bigAppended.size]]);
});

function bigInitialDateKey(text, fallbackTime) {
  const time = JSON.parse(text.split('\n')[0]).time || fallbackTime;
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

test('3. managePet 并发 install 不丢记录、不互踩临时文件，并自动回收死进程残留锁', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pet-concurrent-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const app = makeClient(path.join(work, 'client'));
  const home = path.join(work, 'pets');

  // 预置一个已死进程留下的陈旧锁，验证可自动回收
  const deadPid = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  fs.mkdirSync(path.join(home, '.manage.lock'), { recursive: true });
  fs.writeFileSync(path.join(home, '.manage.lock', 'owner.json'), JSON.stringify({ pid: deadPid, token: 'stale-token', createdAt: Date.now() - 60_000 }));

  const customInstaller = async (dir, config, pets, value) => {
    const name = String(value);
    await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 20)));
    const id = `pet-${name}`;
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'assets', `${id}.webp`), `asset-${name}`);
    const record = { id, name, sourceUrl: `https://assets.petdex.dev/${name}/pet.json`, assetExt: 'webp' };
    pets.push(record);
    config.activeId = id;
    return record;
  };

  const results = await Promise.all(['a', 'b', 'c', 'd'].map((name) =>
    managePet('install', name, { home, app, installer: customInstaller })
  ));
  assert.equal(results.length, 4);
  const listed = await managePet('list', '', { home, app });
  assert.equal(listed.pets.length, 4, '并发 install 4 只后记录数应为 4');
  for (const pet of listed.pets) {
    assert.ok(fs.existsSync(path.join(home, 'assets', `${pet.id}.webp`)), `素材文件存在：${pet.id}`);
  }
  assert.equal(fs.existsSync(path.join(home, '.manage.lock')), false, '完成后释放锁目录');
  const leftovers = fs.readdirSync(home).filter((entry) => entry.includes('.tmp-'));
  assert.deepEqual(leftovers, [], '不留临时文件');

  await Promise.all([
    managePet('scale', '130', { home, app }),
    managePet('disable', '', { home, app }),
    managePet('enable', '', { home, app })
  ]);
  const status = await managePet('status', '', { home, app });
  assert.equal(status.pets.length, 4);
  assert.equal(status.config.scale, 130);
  assert.equal(status.config.enabled, true);
});

test('3b. managePet 跨进程互斥：3 个子进程并发安装不丢记录，失败回滚保持原子一致', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-multiproc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = makeClient(path.join(root, 'client'));
  const home = path.join(root, 'pets');
  const managerUrl = pathToFileURL(path.resolve('components/pet/pet-manager.mjs')).href;
  const scriptPath = path.join(root, 'worker.mjs');
  fs.writeFileSync(scriptPath, `
    import fs from 'node:fs'; import path from 'node:path';
    import { managePet } from ${JSON.stringify(managerUrl)};
    const [home, app, prefix] = process.argv.slice(2);
    const installer = async (h, c, pets, value) => {
      const id = 'pet-' + value;
      fs.mkdirSync(path.join(h, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(h, 'assets', id + '.webp'), value);
      await new Promise(r => setTimeout(r, 10));
      pets.push({ id, name: value, sourceUrl: 'https://assets.petdex.dev/' + value, assetExt: 'webp' });
      c.activeId = id;
    };
    await managePet('install', prefix + '-1', { home, app, installer });
    await managePet('install', prefix + '-2', { home, app, installer });
  `);
  await Promise.all(['p0', 'p1', 'p2'].map((prefix) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, home, app, prefix], { stdio: 'pipe' });
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`child exited ${code}`)));
  })));
  const listed = await managePet('list', '', { home, app });
  assert.equal(listed.pets.length, 6);
  assert.equal(fs.existsSync(path.join(home, '.manage.lock')), false);

  const before = fs.readFileSync(path.join(home, 'pets.json'));
  await assert.rejects(managePet('install', 'boom', {
    home, app,
    installer: async (h, c, pets) => {
      pets.push({ id: 'pet-bad', name: 'bad' });
      c.activeId = 'pet-bad';
      throw new Error('inject fail');
    }
  }), /inject fail/);
  assert.ok(before.equals(fs.readFileSync(path.join(home, 'pets.json'))));
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.includes('.tmp-')), []);
});

test('4. validateAtlas 拒绝坏 IDAT 压缩流/错误解压长度/不一致 WebP 内层尺寸，不误伤合法图片', async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pet-atlas-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const app = makeClient(path.join(work, 'client'));
  const home = path.join(work, 'pets');

  const goodPng = makePng();
  const okPng = await managePet('install', 'https://petdex.dev/gallery/good', {
    home, app, fetchOptions: { fetchFn: petFetchFor(goodPng, 'image/png', 'https://assets.petdex.dev/good/pet.json') }
  });
  assert.ok(okPng.active.id);

  // 1) IDAT 不是合法 zlib 流（重新封装合法 CRC）
  const badZlibPng = Buffer.concat([
    goodPng.subarray(0, 8),
    goodPng.subarray(8, 33),
    pngChunk('IDAT', Buffer.from('not-a-valid-zlib-stream')),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  await assert.rejects(managePet('install', 'https://petdex.dev/gallery/bad-zlib', {
    home, app,
    fetchOptions: { fetchFn: petFetchFor(badZlibPng, 'image/png', 'https://assets.petdex.dev/bad-zlib/pet.json') }
  }), /IDAT/);

  // 2) zlib 合法但解压长度远小于 RGBA scanline 期望长度（旧的 1 字节假像素夹具）
  const shortPng = makePng(1536, 1872, Buffer.from([0]));
  await assert.rejects(managePet('install', 'https://petdex.dev/gallery/short', {
    home, app,
    fetchOptions: { fetchFn: petFetchFor(shortPng, 'image/png', 'https://assets.petdex.dev/short/pet.json') }
  }), /IDAT/);

  // 3) WebP VP8X 画布 1536x1872 但内层 VP8L 尺寸 640x480
  const mismatchedWebp = makeWebp(1536, 1872, 640, 480);
  await assert.rejects(managePet('install', 'https://petdex.dev/gallery/bad-webp', {
    home, app,
    fetchOptions: { fetchFn: petFetchFor(mismatchedWebp, 'image/webp', 'https://assets.petdex.dev/bad-webp/pet.json') }
  }), /WebP.*尺寸/);

  const after = await managePet('list', '', { home, app });
  assert.equal(after.pets.length, 1, '坏图集不得入库发布');
});

test('5. quota 锁 token 所有权：refreshQuota 不删他人或新接管的锁，只删自己 token 的锁', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-quota-lock-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'hud', 'kimi-code-monitor');
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'quota-refresh.lock');

  fs.writeFileSync(lock, JSON.stringify({ token: 'other-token', pid: 111, createdAt: Date.now() }));
  await refreshQuota(home, { lockToken: 'my-token' });
  assert.equal(fs.existsSync(lock), true, '非自己 token 的锁不被 worker 删除');

  fs.writeFileSync(lock, JSON.stringify({ token: 'my-token', pid: process.pid, createdAt: Date.now() }));
  await refreshQuota(home, { lockToken: 'my-token' });
  assert.equal(fs.existsSync(lock), false, '匹配的 token 锁在 worker 完成后释放');

  fs.writeFileSync(lock, JSON.stringify({ token: 'manual-other', pid: 222, createdAt: Date.now() }));
  await refreshQuota(home);
  assert.equal(fs.existsSync(lock), true, '无 lockToken 的手动刷新不动锁文件');
});

test('5b. readQuota 不删预存的新锁；真实 spawn worker 退出后自动释放自己的锁；spawn 失败也清理自己创建的锁', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-hud-lock-e2e-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const hudFile = path.join(temp, 'hud.cjs');
  fs.copyFileSync('dist/hud.cjs', hudFile);
  fs.copyFileSync('dist/quota-worker.cjs', path.join(temp, 'quota-worker.cjs'));
  const home = path.join(temp, 'home');
  const cache = path.join(home, 'hud', 'kimi-code-monitor');
  fs.mkdirSync(cache, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(cache, 'quota.json'), JSON.stringify({ quota: { fiveHour: { percent: 10 } }, fetchedAt: now, updatedAt: 0, status: 'ok' }));
  const lock = path.join(cache, 'quota-refresh.lock');

  // 预存他人新锁 + 指向不存在 worker 的配置：锁保持不动，也不会拉起 worker
  fs.writeFileSync(path.join(temp, 'quota-worker.json'), JSON.stringify({ node: process.execPath, script: path.join(temp, 'missing-worker.cjs') }));
  fs.writeFileSync(lock, JSON.stringify({ token: 'fresh-other-lock', createdAt: now }), { mtime: new Date(now) });
  const first = spawnSync(process.execPath, [hudFile, '--no-wire', '--plain'], {
    input: JSON.stringify({ model: 'Kimi' }), encoding: 'utf8',
    env: { ...process.env, KIMI_CODE_HOME: home, KIMI_CODE_STATUS_LINE: '1' }
  });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.readFileSync(lock, 'utf8').includes('fresh-other-lock'), '预存新锁不被 readQuota 删除或覆盖');

  // 换成真实 worker：过期旧锁被替换为自己的 token 锁，worker 完成后释放锁并更新 quota.json
  fs.unlinkSync(lock);
  fs.writeFileSync(path.join(temp, 'quota-worker.json'), JSON.stringify({
    node: process.execPath, script: path.join(temp, 'quota-worker.cjs')
  }));
  const second = spawnSync(process.execPath, [hudFile, '--no-wire', '--plain'], {
    input: JSON.stringify({ model: 'Kimi' }), encoding: 'utf8',
    env: { ...process.env, KIMI_CODE_HOME: home, KIMI_CODE_STATUS_LINE: '1' }
  });
  assert.equal(second.status, 0, second.stderr);
  let released = false;
  for (let i = 0; i < 100; i += 1) {
    const updated = JSON.parse(fs.readFileSync(path.join(cache, 'quota.json'), 'utf8'));
    if (!fs.existsSync(lock) && updated.updatedAt > 0) { released = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(released, 'worker 完成后锁被自己释放且 quota.json 已更新');

  // spawn 出错（不存在的 node 可执行文件）：锁由 readQuota 的 error/catch 分支清理
  fs.writeFileSync(path.join(cache, 'quota.json'), JSON.stringify({ quota: null, fetchedAt: 0, updatedAt: 0, status: 'offline' }));
  fs.writeFileSync(path.join(temp, 'quota-worker.json'), JSON.stringify({
    node: path.join(temp, 'nonexistent-node-binary'), script: path.join(temp, 'quota-worker.cjs')
  }));
  const third = spawnSync(process.execPath, [hudFile, '--no-wire', '--plain'], {
    input: JSON.stringify({ model: 'Kimi' }), encoding: 'utf8',
    env: { ...process.env, KIMI_CODE_HOME: home, KIMI_CODE_STATUS_LINE: '1' }
  });
  assert.equal(third.status, 0, third.stderr);
  let cleaned = false;
  for (let i = 0; i < 50; i += 1) {
    if (!fs.existsSync(lock)) { cleaned = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(cleaned, 'spawn error 后自己创建的锁被清理');
});

test('6. HUD stdin 空/非 JSON/超 2MB 输入仍输出非空降级行且退出码为 0', () => {
  for (const input of ['not json at all', '', '2.3MB:' + 'x'.repeat(2 * 1024 * 1024 + 5000)]) {
    const result = spawnSync(process.execPath, ['dist/hud.cjs', '--no-quota', '--plain'], { input, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim().length > 0, '降级 HUD 行非空');
  }
});

test('7. pair 页面安装 sourceUrl 统一取素材 petJsonUrl，同一素材不同页面不重复入库', async (t) => {
  const petJsonUrl = 'https://assets.petdex.dev/pets/shared/pet.json';
  const spriteUrl = 'https://assets.petdex.dev/pets/shared/sprite.webp';
  const html = `<html><a href="${petJsonUrl}">meta</a><img src="${spriteUrl}"></html>`;
  const webp = makeWebp(1536, 1872, 1536, 1872);
  const fetchFn = async (url) => {
    if (url === petJsonUrl) return new Response(JSON.stringify({ id: 'shared', display_name: 'Shared' }), { status: 200 });
    if (url === spriteUrl) return new Response(webp, { status: 200, headers: { 'content-type': 'image/webp' } });
    return new Response(html, { status: 200 });
  };

  const a = await fetchPetData(parseInput('https://petdex.dev/gallery/one'), '', { fetchFn });
  const b = await fetchPetData(parseInput('https://petdex.dev/gallery/two'), '', { fetchFn });
  assert.equal(a.info.sourceUrl, petJsonUrl);
  assert.equal(b.info.sourceUrl, petJsonUrl);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pair-dedup-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const app = makeClient(path.join(work, 'client'));
  const home = path.join(work, 'pets');
  await managePet('install', 'https://petdex.dev/gallery/one', { home, app, fetchOptions: { fetchFn } });
  const second = await managePet('install', 'https://petdex.dev/gallery/two', { home, app, fetchOptions: { fetchFn } });
  assert.equal(second.pets.length, 1, '同一 petJsonUrl 从两个不同画廊页安装只入一条记录');
  assert.equal(second.pets[0].sourceUrl, petJsonUrl);
});

test('8. moduleOptions 缺参数报可读错误，pinned 模块在窄宽下不超出预算', () => {
  assert.throws(() => moduleOptions(['--modules']), /Missing value for --modules/);
  assert.throws(() => moduleOptions(['--order']), /Missing value for --order/);
  assert.throws(() => moduleOptions(['--modules', '--width']), /Invalid --modules module list/);

  for (const width of [40, 30, 20]) {
    for (const modules of [null, ['status', 'model', 'quota5h', 'quotaWeek'], ['model', 'quota5h', 'status']]) {
      const line = render({ model: 'ExtremelyLongModelNameForNarrowTerminalTest' }, { quota: { fiveHour: { percent: 25 }, week: { percent: 80 } } }, width, false, modules);
      assert.ok(cellWidth(line) <= width, `width=${width} cells=${cellWidth(line)} line=${line}`);
      assert.ok(cellWidth(render({ model: 'm' }, {}, width, true, modules)) <= width);
    }
  }
});

test('9. HUD 安装器原子写 tui.toml/receipt、备份保留 0600 权限、损坏 receipt 给清晰报错且不覆盖配置', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-hud-installer-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, 'tui.toml');
  const installRoot = path.join(home, 'hud', 'kimi-code-monitor');
  fs.mkdirSync(installRoot, { recursive: true });
  const before = 'theme = "dark"\n[status_line]\ncommand = "old"\n';
  fs.writeFileSync(config, before, { mode: 0o600 });
  fs.chmodSync(config, 0o600);

  // 损坏 receipt：清晰报错包含路径，tui.toml 不变
  const receiptFile = path.join(installRoot, 'current.json');
  fs.writeFileSync(receiptFile, '{ broken json');
  await assert.rejects(install({ home }), new RegExp(receiptFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(fs.readFileSync(config, 'utf8'), before, 'receipt 损坏时不得覆盖用户配置');
  fs.rmSync(receiptFile);

  const fakeKimi = path.join(home, 'fake-kimi');
  fs.writeFileSync(fakeKimi, '#!/bin/sh\necho 2.3.0\n', { mode: 0o755 });
  fs.chmodSync(fakeKimi, 0o755);

  const installed = await install({ home, kimi: fakeKimi });
  assert.equal(fs.statSync(config).mode & 0o777, 0o600, '重写后 tui.toml 权限保持 0600');
  assert.equal(fs.statSync(installed.backup).mode & 0o777, 0o600, '备份保留原 tui.toml 0600 权限');
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  assert.equal(receipt.command, installed.command);

  const uninstalled = await install({ home, kimi: fakeKimi, uninstall: true });
  assert.equal(uninstalled.uninstalled, true);
  assert.equal(fs.readFileSync(config, 'utf8'), before, '卸载恢复原始配置');
  assert.equal(fs.statSync(config).mode & 0o777, 0o600, '卸载写回仍保持 0600');
  const strayTemp = fs.readdirSync(installRoot).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(strayTemp, [], '无残留原子写临时文件');
});

test('10. allowedHosts 默认端口 443 限制与显式 host:port 白名单匹配', async () => {
  let called = 0;
  const fetchFn = async () => {
    called += 1;
    return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(4) };
  };
  await assert.rejects(
    fetchBytes('https://petdex.dev:8443/pet.json', 1024, { fetchFn, allowedHosts: ['petdex.dev'], requireHttps: true }),
    /不允许的宠物下载主机/
  );
  assert.equal(called, 0, '非 443 端口在请求发出前拒绝');

  await fetchBytes('https://petdex.dev:443/pet.json', 1024, { fetchFn, allowedHosts: ['petdex.dev'], requireHttps: true });
  assert.equal(called, 1, '显式 :443 与默认端口等价放行');

  await fetchBytes('https://petdex.dev:8443/pet.json', 1024, { fetchFn, allowedHosts: ['petdex.dev:8443'], requireHttps: true });
  assert.equal(called, 2, '白名单显式 host:port 可放行指定端口');
  await assert.rejects(
    fetchBytes('https://petdex.dev:8444/pet.json', 1024, { fetchFn, allowedHosts: ['petdex.dev:8443'], requireHttps: true }),
    /不允许的宠物下载主机/
  );
  assert.equal(called, 2);
});

// 确保导出的 readQuota 在直接调用时不抛异常（保持导入引用有效且 smoke 覆盖）
test('readQuota 直接读取缓存正常返回', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-readquota-smoke-'));
  try {
    assert.equal(readQuota(home), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
