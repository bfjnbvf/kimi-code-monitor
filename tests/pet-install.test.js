import test from 'node:test';
import assert from 'node:assert/strict';

import { unzip, parseInput, parsePetdexScript, parsePage, fetchBytes } from '../src/pet/install.js';

function u16(v) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v, 0);
  return b;
}

function u32(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v, 0);
  return b;
}

function localFileHeader(name, method, compressedSize, uncompressedSize, data) {
  const nameBuf = Buffer.from(name, 'utf-8');
  return Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(method),
    u16(0),
    u16(0),
    u32(0),
    u32(compressedSize),
    u32(uncompressedSize),
    u16(nameBuf.length),
    u16(0),
    nameBuf,
    Buffer.from(data)
  ]);
}

function centralDirectoryHeader(name, method, compressedSize, uncompressedSize, offset) {
  const nameBuf = Buffer.from(name, 'utf-8');
  return Buffer.concat([
    u32(0x02014b50),
    u16(20),
    u16(20),
    u16(0),
    u16(method),
    u16(0),
    u16(0),
    u32(0),
    u32(compressedSize),
    u32(uncompressedSize),
    u16(nameBuf.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(offset),
    nameBuf
  ]);
}

function eocd(cdOffset, cdSize, totalRecords) {
  return Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(totalRecords),
    u16(totalRecords),
    u32(cdSize),
    u32(cdOffset),
    u16(0)
  ]);
}

function toArrayBuffer(buf) {
  const ab = new ArrayBuffer(buf.length);
  new Uint8Array(ab).set(buf);
  return ab;
}

async function deflateRaw(data) {
  const ds = new CompressionStream('deflate-raw');
  const stream = new Blob([data]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function makeZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const { name, method, data } of entries) {
    const raw = Buffer.from(data);
    let compressed = raw;
    if (method === 8) {
      compressed = Buffer.from(await deflateRaw(raw));
    }
    const lfh = localFileHeader(name, method, compressed.length, raw.length, compressed);
    localParts.push(lfh);
    cdParts.push(centralDirectoryHeader(name, method, compressed.length, raw.length, offset));
    offset += lfh.length;
  }
  const local = Buffer.concat(localParts);
  const cd = Buffer.concat(cdParts);
  return Buffer.concat([local, cd, eocd(local.length, cd.length, entries.length)]);
}

test('unzip：正常解析 store 与 deflate 条目，并按 basename 匹配', async () => {
  const zip = await makeZip([
    { name: 'pets/my-pet/pet.json', method: 8, data: '{"id":"test"}' },
    { name: 'pets/my-pet/spritesheet.webp', method: 0, data: 'RIFF....WEBP' }
  ]);
  const files = await unzip(toArrayBuffer(zip));
  assert.equal(files.size, 2);
  assert.ok(files.has('pets/my-pet/pet.json'));
  assert.ok(files.has('pets/my-pet/spritesheet.webp'));
  assert.equal(Buffer.from(files.get('pets/my-pet/pet.json')).toString(), '{"id":"test"}');
});

test('unzip：拒绝路径中含有 .. 的条目', async () => {
  const zip = await makeZip([
    { name: '../etc/passwd', method: 0, data: 'evil' },
    { name: 'pet.json', method: 0, data: '{}' }
  ]);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /不合法/);
});

test('unzip：拒绝绝对路径条目', async () => {
  const zip = await makeZip([
    { name: '/etc/passwd', method: 0, data: 'evil' },
    { name: 'pet.json', method: 0, data: '{}' }
  ]);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /不合法/);
});

test('unzip：拒绝含空字节的路径', async () => {
  const zip = await makeZip([
    { name: 'pet\0.json', method: 0, data: 'evil' },
    { name: 'pet.json', method: 0, data: '{}' }
  ]);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /不合法/);
});

test('unzip：单文件解压大小超出上限时报错', async () => {
  const big = Buffer.alloc(17 * 1024 * 1024, 'a');
  const zip = await makeZip([
    { name: 'big.txt', method: 0, data: big }
  ]);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /单文件/);
});

test('unzip：总解压大小超出上限时报错', async () => {
  const part = Buffer.alloc(12 * 1024 * 1024, 'a');
  const zip = await makeZip([
    { name: 'a.txt', method: 0, data: part },
    { name: 'b.txt', method: 0, data: part },
    { name: 'c.txt', method: 0, data: part }
  ]);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /总解压/);
});

test('unzip：store 方式 compressed/uncompressed size 不一致时报错', async () => {
  const nameBuf = Buffer.from('bad.txt', 'utf-8');
  const zip = Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(5),
    u32(10),
    u16(nameBuf.length),
    u16(0),
    nameBuf,
    Buffer.from('hello')
  ]);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /不一致/);
});

test('unzip：deflate 解压长度与 header 声明不一致时报错', async () => {
  const name = 'bad.txt';
  const nameBuf = Buffer.from(name, 'utf-8');
  const compressed = Buffer.from(await deflateRaw(Buffer.from('hello')));
  const zip = Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(8),
    u16(0),
    u16(0),
    u32(0),
    u32(compressed.length),
    u32(1000),
    u16(nameBuf.length),
    u16(0),
    nameBuf,
    compressed
  ]);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /解压长度/);
});

test('unzip：central directory 与 local header 不一致时报错', async () => {
  const name = 'pet.json';
  const nameBuf = Buffer.from(name, 'utf-8');
  const data = Buffer.from('{}');
  const local = Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(data.length),
    u32(data.length),
    u16(nameBuf.length),
    u16(0),
    nameBuf,
    data
  ]);
  const cd = Buffer.concat([
    u32(0x02014b50),
    u16(20),
    u16(20),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(data.length),
    u32(999),
    u16(nameBuf.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    nameBuf
  ]);
  const zip = Buffer.concat([local, cd, eocd(local.length, cd.length, 1)]);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /central directory/);
});

test('parseInput：识别 petdex 安装命令', () => {
  const plan = parseInput('curl -sSf https://petdex.dev/install/sasuke-uchiha | sh');
  assert.deepEqual(plan, { kind: 'petdex', url: 'https://petdex.dev/install/sasuke-uchiha' });
});

test('parseInput：识别裸 petdex 安装 URL', () => {
  const plan = parseInput('https://petdex.dev/install/sasuke-uchiha');
  assert.deepEqual(plan, { kind: 'petdex', url: 'https://petdex.dev/install/sasuke-uchiha' });
});

test('parseInput：codex-pets.net 与 slug 格式不受影响', () => {
  assert.equal(parseInput('curl -L "https://codex-pets.net/api/pets/abc/download?v=1" -o x.zip').kind, 'zip');
  assert.equal(parseInput('tanjiro-kamado--wangfan002').kind, 'slug');
});

const PETDEX_SCRIPT = `#!/bin/sh
set -e
PET_DIR="$HOME/.codex/pets/sasuke-uchiha"
curl -fsSL -e "https://petdex.dev/" -o "$PET_DIR/pet.json" 'https://assets.petdex.dev/pets/sasuke-uchiha-1f598b965f64/petjson.json'
curl -fsSL -e "https://petdex.dev/" -o "$PET_DIR/spritesheet.webp" 'https://assets.petdex.dev/pets/sasuke-uchiha-1f598b965f64/sprite.webp'
`;

test('parsePetdexScript：从安装脚本提取素材地址', () => {
  const { petJsonUrl, spriteUrl } = parsePetdexScript(PETDEX_SCRIPT);
  assert.equal(petJsonUrl, 'https://assets.petdex.dev/pets/sasuke-uchiha-1f598b965f64/petjson.json');
  assert.equal(spriteUrl, 'https://assets.petdex.dev/pets/sasuke-uchiha-1f598b965f64/sprite.webp');
});

test('parsePetdexScript：缺少素材地址时报错', () => {
  assert.throws(() => parsePetdexScript('#!/bin/sh\necho hello\n'), /素材地址/);
  assert.throws(() => parsePetdexScript(''), /素材地址/);
});

test('fetchBytes：流式读取超限立即取消，不等待完整响应物化', async () => {
  const originalFetch = globalThis.fetch;
  let cancelled = false;
  let pulls = 0;
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1;
      // 保持流打开，模拟尚未下载完的响应；超限时应由读取方主动取消。
      if (pulls <= 2) controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    cancel() { cancelled = true; }
  });
  globalThis.fetch = async () => ({ ok: true, headers: new Headers(), body });
  try {
    await assert.rejects(fetchBytes('https://example.com/large', 5), /文件过大/);
    assert.equal(cancelled, true);
    // WHATWG Stream 可预取一个块；未关闭的响应能在第二块超限后返回即满足限量契约。
    assert.ok(pulls <= 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('unzip：header 谎报小尺寸时，deflate 实际输出仍受流式上限约束', async () => {
  const raw = Buffer.alloc(17 * 1024 * 1024, 0);
  const compressed = Buffer.from(await deflateRaw(raw));
  const zip = localFileHeader('bomb.txt', 8, compressed.length, 5, compressed);
  await assert.rejects(async () => unzip(toArrayBuffer(zip)), /文件过大/);
});

test('parseInput：普通网页链接进入页面解析，非 HTTP 输入仍拒绝', () => {
  assert.deepEqual(parseInput('https://petdex.dev/pets/jokebear-codexpet'), {
    kind: 'page', url: 'https://petdex.dev/pets/jokebear-codexpet'
  });
  assert.equal(parseInput('https://example.com/pet.zip').kind, 'zip');
  assert.throws(() => parseInput('file:///tmp/pet.html'), /格式错误/);
});

test('parsePage：从网页提取安装入口、相对素材地址，不执行脚本', () => {
  assert.equal(parsePage(PETDEX_SCRIPT, 'https://petdex.dev/pets/demo').kind, 'pair');
  const pair = parsePage(
    '<a href="../meta/pet.json">资料</a><img src="/images/spritesheet.webp">',
    'https://example.com/gallery/demo'
  );
  assert.equal(pair.petJsonUrl, 'https://example.com/meta/pet.json');
  assert.equal(pair.spriteUrl, 'https://example.com/images/spritesheet.webp');
  assert.throws(() => parsePage('<script>throw new Error("不应执行")</script>', 'https://example.com'), /未找到/);
});

test('parsePage：curl 安装命令优先于页面同时提供的 zip', () => {
  const html = `curl -fsSL https://example.com/install-pet.sh | bash -s -- --raw-base https://raw.githubusercontent.com/legeling/awesome-codex-pet/main tanjiro-kamado--wangfan002
    <a href="https://example.com/pet.zip">zip 下载</a>`;
  const plan = parsePage(html, 'https://codexpet.top/zh/pets/demo');
  assert.equal(plan.kind, 'slug');
  assert.equal(plan.slug, 'tanjiro-kamado--wangfan002');
});


test('codexpet.top 详情页通过 install 命令或 URL slug 兜底识别 slug，不再误判失败', () => {
  const html = '<html><script>window.__DATA__={"installCommand":"npx --yes @legeling/codex-pet install gpt-dragon-girl--legeling"}</script></html>';
  assert.deepEqual(parsePage(html, 'https://codexpet.top/pets/gpt-dragon-girl--legeling'), {
    kind: 'slug',
    slug: 'gpt-dragon-girl--legeling',
    rawBase: 'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main',
  });
  assert.equal(parsePage('<html>静态兜底文案</html>', 'https://codexpet.top/zh/pets/anya--chenxin-dlut').slug, 'anya--chenxin-dlut');
  assert.equal(parseInput('https://codexpet.top/pets/gpt-dragon-girl--legeling').kind, 'page');
});

test('parsePage：install 文字不抢占明确素材对（petjson/sprite 与 petjson.json/sprite.webp）', () => {
  const fromAssets = parsePage(
    '<p>Run install foo--bar to get started</p><a href="/files/pet.json">json</a><img src="/files/spritesheet.webp">',
    'https://example.com/gallery/page'
  );
  assert.deepEqual(fromAssets, {
    kind: 'pair',
    petJsonUrl: 'https://example.com/files/pet.json',
    spriteUrl: 'https://example.com/files/spritesheet.webp'
  });

  const scriptLike = `<p>before install foo--bar</p>\n${PETDEX_SCRIPT}`;
  const fromScript = parsePage(scriptLike, 'https://petdex.dev/pets/other');
  assert.equal(fromScript.kind, 'pair');
  assert.equal(fromScript.petJsonUrl, 'https://assets.petdex.dev/pets/sasuke-uchiha-1f598b965f64/petjson.json');
});

test('parsePage：install 文字不抢占有效 zip（codex-pets.net 或普通 .zip 链接）', () => {
  assert.deepEqual(
    parsePage(
      '<p>install foo--bar</p><a href="https://codex-pets.net/api/pets/bar/download?v=2">下载</a>',
      'https://codex-pets.net/pets/bar'
    ),
    { kind: 'zip', url: 'https://codex-pets.net/api/pets/bar/download?v=2' }
  );
  assert.deepEqual(
    parsePage('<p>install foo--bar</p><a href="/dl/pet-pack.zip">下载</a>', 'https://example.com/gallery'),
    { kind: 'zip', url: 'https://example.com/dl/pet-pack.zip' }
  );
});

test('parsePage：URL 末段 slug 兜底仅限 codexpet.top 的 /pets/<slug>（含语言前缀）', () => {
  const expected = { kind: 'slug', slug: 'cat--alice', rawBase: 'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main' };
  assert.deepEqual(parsePage('<html>详情页</html>', 'https://codexpet.top/pets/cat--alice'), expected);
  assert.deepEqual(parsePage('<html>详情页</html>', 'https://www.codexpet.top/zh/pets/cat--alice/'), expected);
  assert.throws(() => parsePage('<html>nothing</html>', 'https://codexpet.top/blog/cat--alice'), /未找到宠物素材或安装入口/);
  assert.throws(() => parsePage('<html>nothing</html>', 'https://codexpet.top/cat--alice'), /未找到宠物素材或安装入口/);
});

test('parsePage / parseInput：GitHub 仓库 URL 末段像 slug 也不走默认仓库兜底', () => {
  assert.deepEqual(parseInput('https://github.com/some-org/my--tool'), {
    kind: 'page',
    url: 'https://github.com/some-org/my--tool'
  });
  assert.throws(
    () => parsePage('<html>nothing</html>', 'https://github.com/some-org/my--tool'),
    /未找到宠物素材或安装入口/
  );
});

test('fetchBytes 正文流停滞超时报下载超时而非 AbortError，外部 signal 取消仍为 AbortError', async () => {
  const keepAlive = setInterval(() => {}, 50);
  try {
    const stalledFetch = async (_url, init) => ({
      ok: true,
      status: 200,
      type: 'default',
      headers: new Headers(),
      body: new ReadableStream({
        start(controller) {
          init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
        },
      }),
    });
    await assert.rejects(
      fetchBytes('https://raw.githubusercontent.com/legeling/awesome-codex-pet/main/pet.json', 1024, {
        timeoutMs: 60,
        fetchFn: stalledFetch,
      }),
      (error) => error.name !== 'AbortError' && /下载超时/.test(error.message),
    );

    const external = new AbortController();
    const timer = setTimeout(() => external.abort(), 30);
    try {
      await assert.rejects(
        fetchBytes('https://raw.githubusercontent.com/legeling/awesome-codex-pet/main/pet.json', 1024, {
          timeoutMs: 5000,
          signal: external.signal,
          fetchFn: stalledFetch,
        }),
        (error) => error.name === 'AbortError',
      );
    } finally {
      clearTimeout(timer);
    }
  } finally {
    clearInterval(keepAlive);
  }
});
