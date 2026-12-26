import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { managePet, petHome, webpDimensions, pngDimensions } from '../components/pet/pet-manager.mjs';

function mockGalleryFetch(routes) {
  return async (url) => {
    const pathname = new URL(url).pathname;
    const route = routes[pathname];
    if (!route) return new Response('not found', { status: 404 });
    return new Response(route.body, { status: 200, headers: { 'content-type': route.type } });
  };
}

function makeAtlas(width = 1536, height = 1872) {
  const vp8lSize = 5;
  const bytes = Buffer.alloc(12 + 8 + 10 + 8 + vp8lSize + 1);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WEBP', 8);
  bytes.write('VP8X', 12);
  bytes.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 255;
  bytes[25] = (w >> 8) & 255;
  bytes[26] = (w >> 16) & 255;
  bytes[27] = h & 255;
  bytes[28] = (h >> 8) & 255;
  bytes[29] = (h >> 16) & 255;
  const chunk = 30;
  bytes.write('VP8L', chunk);
  bytes.writeUInt32LE(vp8lSize, chunk + 4);
  const p = chunk + 8;
  bytes[p] = 0x2f;
  const bits = (w | (h << 14)) >>> 0;
  bytes[p + 1] = bits & 255;
  bytes[p + 2] = (bits >> 8) & 255;
  bytes[p + 3] = (bits >> 16) & 255;
  bytes[p + 4] = (bits >> 24) & 255;
  return bytes;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function makePngAtlas(width = 1536, height = 1872) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(height * (1 + width * 4)))),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function makeClient(root) {
  const dist = path.join(root, 'app', 'Contents', 'Resources', 'desktop-dist');
  fs.mkdirSync(path.join(dist, 'kcm'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(dist, 'kcm', 'loader.js'), '// loader');
  return { app: path.join(root, 'app'), runtime: path.join(dist, 'kcm', 'pet') };
}

test('WebP 尺寸读取：支持 VP8X 并拒绝非 WebP', () => {
  assert.deepEqual(webpDimensions(makeAtlas()), { width: 1536, height: 1872 });
  assert.throws(() => webpDimensions(Buffer.from('not an image')), /WebP/);
});

test('PNG 尺寸读取：支持 IHDR 并拒绝非 PNG', () => {
  assert.deepEqual(pngDimensions(makePngAtlas()), { width: 1536, height: 1872 });
  assert.throws(() => pngDimensions(Buffer.from('not an image')), /PNG/);
});

test('宠物管理：网页安装、持久化、启停、缩放、修复与删除', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pet-manager-'));
  const atlas = makeAtlas();
  let requests = 0;
  const fetchFn = mockGalleryFetch({
    '/gallery/demo': { type: 'text/html', body: '<a href="/meta/pet.json">资料</a><img src="/images/spritesheet.webp">' },
    '/meta/pet.json': { type: 'application/json', body: JSON.stringify({ id: 'demo', display_name: 'Demo Pet' }) },
    '/images/spritesheet.webp': { type: 'image/webp', body: atlas }
  });
  const countingFetch = async (...args) => { requests += 1; return fetchFn(...args); };
  const fetchOptions = { fetchFn: countingFetch };
  const kimiHome = path.join(work, 'home');
  const home = petHome({ KIMI_CODE_HOME: kimiHome });
  const { app, runtime } = makeClient(work);
  try {
    const empty = await managePet('status', '', { home, app });
    assert.equal(empty.config.enabled, false);
    assert.equal(requests, 0, '默认状态查询不应下载任何内容');

    const emptyEnable = await managePet('enable', '', { home, app });
    assert.equal(emptyEnable.needsInstall, true);
    assert.equal(emptyEnable.config.enabled, false);
    assert.equal(emptyEnable.active, null);
    assert.equal(requests, 0, '空宠物库开启时不得自动下载默认宠物');

    const installed = await managePet('install', 'https://petdex.dev/gallery/demo', { home, app, fetchOptions });
    assert.equal(installed.active.name, 'Demo Pet');
    assert.equal(installed.config.enabled, true, '安装后应直接开启宠物');
    assert.ok(fs.existsSync(path.join(home, 'assets', `${installed.active.id}.webp`)));
    assert.match(fs.readFileSync(path.join(runtime, 'config.js'), 'utf8'), /"enabled":true/);

    const enabled = await managePet('enable', '', { home, app });
    assert.equal(enabled.config.enabled, true);
    assert.ok(fs.existsSync(path.join(runtime, 'active.webp')));

    const scaled = await managePet('scale', '140', { home, app });
    assert.equal(scaled.config.scale, 140);
    assert.match(fs.readFileSync(path.join(runtime, 'config.js'), 'utf8'), /"scale":140/);

    fs.rmSync(path.join(runtime, 'active.webp'));
    await managePet('repair', '', { home, app });
    assert.ok(fs.existsSync(path.join(runtime, 'active.webp')), 'repair 应从长期库恢复运行素材');

    const disabled = await managePet('disable', '', { home, app });
    assert.equal(disabled.config.enabled, false);
    assert.ok(fs.existsSync(path.join(runtime, 'active.webp')), '关闭保留素材');

    const removed = await managePet('remove', 'Demo Pet', { home, app });
    assert.equal(removed.pets.length, 0);
    assert.equal(removed.config.activeId, '');
    assert.ok(!fs.existsSync(path.join(runtime, 'active.webp')));
    assert.equal(home, path.join(kimiHome, 'kcm', 'pets'));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('PNG 宠物：网页安装并发布对应格式的运行素材', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pet-png-'));
  const atlas = makePngAtlas();
  const fetchOptions = {
    fetchFn: mockGalleryFetch({
      '/gallery/demo': { type: 'text/html', body: '<a href="/meta/pet.json">资料</a><img src="/images/spritesheet.png">' },
      '/meta/pet.json': { type: 'application/json', body: JSON.stringify({ id: 'png-demo', display_name: 'PNG Pet' }) },
      '/images/spritesheet.png': { type: 'image/png', body: atlas }
    })
  };
  const home = petHome({ KIMI_CODE_HOME: path.join(work, 'home') });
  const { app, runtime } = makeClient(work);
  try {
    const installed = await managePet('install', 'https://petdex.dev/gallery/demo', { home, app, fetchOptions });
    assert.equal(installed.active.assetExt, 'png');
    assert.ok(fs.existsSync(path.join(home, 'assets', `${installed.active.id}.png`)));
    assert.ok(fs.existsSync(path.join(runtime, 'active.png')));
    assert.ok(!fs.existsSync(path.join(runtime, 'active.webp')));
    assert.match(fs.readFileSync(path.join(runtime, 'config.js'), 'utf8'), /"assetExt":"png"/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

function mockSlugGallery(records) {
  return async (url) => {
    const pathname = new URL(url).pathname;
    for (const [slug, value] of Object.entries(records)) {
      if (pathname.endsWith(`/pets/${slug}/pet.json`)) {
        return new Response(JSON.stringify({ id: slug, display_name: value.name }), { status: 200 });
      }
      if (pathname.endsWith(`/pets/${slug}/spritesheet.webp`)) {
        return new Response(value.atlas, { status: 200, headers: { 'content-type': 'image/webp' } });
      }
    }
    return new Response('not found', { status: 404 });
  };
}

test('宠物管理：按 slug 连装不同宠物互不覆盖，重装只更新对应那只，且不污染存量旧记录', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pet-slug-'));
  const home = petHome({ KIMI_CODE_HOME: path.join(work, 'home') });
  const { app } = makeClient(work);
  const gallery = {
    'cat--alice': { name: 'Alice Cat', atlas: makeAtlas(1536, 1872) },
    'dog--bob': { name: 'Bob Dog', atlas: makeAtlas(1536, 2080) }
  };
  const fetchOptions = { fetchFn: mockSlugGallery(gallery) };
  try {
    await managePet('install', 'cat--alice', { home, app, fetchOptions });
    const second = await managePet('install', 'dog--bob', { home, app, fetchOptions });
    assert.equal(second.pets.length, 2, '连装两个不同 slug 后库里应有 2 条记录');
    const cat = second.pets.find((pet) => pet.name === 'Alice Cat');
    const dog = second.pets.find((pet) => pet.name === 'Bob Dog');
    assert.ok(cat && dog, '两只宠物的名字都应保留');
    assert.notEqual(cat.id, dog.id);
    assert.notEqual(cat.sourceUrl, dog.sourceUrl);
    assert.equal(cat.sourceUrl, 'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main/pets/cat--alice/pet.json');
    assert.equal(dog.sourceUrl, 'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main/pets/dog--bob/pet.json');
    const catAsset = path.join(home, 'assets', `${cat.id}.webp`);
    const dogAsset = path.join(home, 'assets', `${dog.id}.webp`);
    assert.ok(fs.existsSync(catAsset) && fs.existsSync(dogAsset), '两只宠物的图集文件都应存在');
    const dogAssetBytes = fs.readFileSync(dogAsset);

    gallery['cat--alice'] = { name: 'Alice Cat V2', atlas: makeAtlas(1536, 2288) };
    const reinstalled = await managePet('install', 'cat--alice', { home, app, fetchOptions });
    assert.equal(reinstalled.pets.length, 2, '重装同一 slug 只更新原记录，不新增');
    const updatedCat = reinstalled.pets.find((pet) => pet.id === cat.id);
    assert.equal(updatedCat.name, 'Alice Cat V2');
    assert.ok(fs.existsSync(catAsset) && fs.existsSync(dogAsset), '重装后两个图集文件仍在');
    assert.ok(fs.readFileSync(dogAsset).equals(dogAssetBytes), '重装 cat--alice 不得改动 dog--bob 的图集');
    assert.equal(reinstalled.pets.find((pet) => pet.name === 'Bob Dog')?.id, dog.id);

    const legacyId = 'pet-legacy0001-aabbcc';
    const legacyRecord = {
      id: legacyId,
      originalId: 'old-cat',
      name: 'Legacy Cat',
      author: 'alice',
      source: 'awesome-codex-pet',
      sourceUrl: 'awesome-codex-pet',
      addedAt: 1000,
      assetExt: 'webp'
    };
    fs.writeFileSync(path.join(home, 'pets.json'), JSON.stringify([...reinstalled.pets, legacyRecord]));
    const legacyAsset = path.join(home, 'assets', `${legacyId}.webp`);
    fs.copyFileSync(dogAsset, legacyAsset);

    gallery['cat--alice'] = { name: 'Alice Cat V3', atlas: makeAtlas(1536, 2496) };
    await managePet('install', 'cat--alice', { home, app, fetchOptions });
    await managePet('install', 'fox--carol', {
      home,
      app,
      fetchOptions: { fetchFn: mockSlugGallery({ ...gallery, 'fox--carol': { name: 'Carol Fox', atlas: makeAtlas() } }) }
    });
    const afterLegacy = await managePet('list', '', { home, app });
    assert.equal(afterLegacy.pets.length, 4, '存量 sourceUrl 为 awesome-codex-pet 的旧记录不得被新安装合并或覆盖');
    const stillLegacy = afterLegacy.pets.find((pet) => pet.id === legacyId);
    assert.equal(stillLegacy.name, 'Legacy Cat');
    assert.equal(stillLegacy.sourceUrl, 'awesome-codex-pet');
    assert.ok(fs.existsSync(legacyAsset), '旧记录图集不得被覆盖删除');
    assert.ok(afterLegacy.pets.some((pet) => pet.name === 'Alice Cat V3'));
    assert.ok(afterLegacy.pets.some((pet) => pet.name === 'Bob Dog'));
    assert.ok(afterLegacy.pets.some((pet) => pet.name === 'Carol Fox'));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
