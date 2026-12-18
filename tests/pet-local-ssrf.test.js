import test from 'node:test';
import assert from 'node:assert/strict';

import { fetchBytes, fetchPetData, parseInput } from '../src/pet/install.js';

function makeWebpBytes() {
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WEBP', 8);
  bytes.write('VP8X', 12);
  bytes.writeUInt32LE(10, 16);
  return bytes;
}

function textResponse(body, status = 200, headers = {}) {
  return new Response(body, { status, headers });
}

function recordingFetch(routes) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, init });
    const handler = routes[url];
    if (!handler) throw new Error(`unexpected fetch: ${url}`);
    return typeof handler === 'function' ? handler(url, init) : handler;
  };
  return { calls, fetchFn };
}

test('SSRF：直连回环、内网、链路本地与混淆 IP 在发起请求前被拒绝', async () => {
  const targets = [
    'http://127.0.0.1:8080/pet.zip',
    'https://127.0.0.1/pet.zip',
    'http://localhost:3000/pet.zip',
    'https://sub.localhost/pet.zip',
    'http://0.0.0.0/pet.zip',
    'http://10.0.0.5/pet.zip',
    'http://172.16.0.1/pet.zip',
    'http://172.31.255.254/pet.zip',
    'http://192.168.1.10/pet.zip',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/pet.zip',
    'http://[::1]/pet.zip',
    'http://[::]/pet.zip',
    'http://[::ffff:127.0.0.1]/pet.zip',
    'http://[::ffff:7f00:1]/pet.zip',
    'http://[fe80::1]/pet.zip',
    'http://[fc00::1]/pet.zip',
    'http://2130706433/pet.zip',
    'http://0x7f000001/pet.zip',
    'http://0177.0.0.1/pet.zip',
    'http://127.1/pet.zip',
    'http://intranet/pet.zip',
    'https://router.local/pet.zip',
    'file:///etc/passwd',
    'gopher://127.0.0.1/'
  ];
  let calls = 0;
  const fetchFn = async () => { calls += 1; return textResponse('{}'); };
  for (const target of targets) {
    if (target.startsWith('http')) {
      await assert.rejects(
        fetchPetData(parseInput(target), '', { fetchFn }),
        /内网|回环|HTTPS|下载地址/,
        `应拒绝 ${target}`
      );
    }
    await assert.rejects(fetchPetData({ kind: 'zip', url: target }, '', { fetchFn }), /内网|回环|HTTPS|下载地址/);
    await assert.rejects(fetchBytes(target, 1024, { fetchFn }), /内网|回环|HTTPS|下载地址/);
  }
  assert.equal(calls, 0, '任何内网/回环目标都不应发出网络请求');
});

test('SSRF：非官方主机、恶意 rawBase、URL 凭据与非法 slug 被拒绝', async () => {
  let calls = 0;
  const fetchFn = async () => { calls += 1; return textResponse('{}'); };
  await assert.rejects(
    fetchPetData(parseInput('https://unofficial.example.com/pet.zip'), '', { fetchFn }),
    /不允许的宠物下载主机/
  );
  await assert.rejects(
    fetchPetData(parseInput('curl x | bash -s -- --raw-base https://unofficial.example.com/repo foo--bar'), '', { fetchFn }),
    /不允许的宠物下载主机/
  );
  await assert.rejects(
    fetchPetData(parseInput('curl x | bash -s -- --raw-base https://raw.githubusercontent.com@127.0.0.1/repo foo--bar'), '', { fetchFn }),
    /内网|回环|凭据/
  );
  await assert.rejects(
    fetchPetData(parseInput('https://user:pw@petdex.dev/pets/demo'), '', { fetchFn }),
    /凭据/
  );
  await assert.rejects(
    fetchPetData({ kind: 'slug', slug: '../../etc', rawBase: 'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main' }, '', { fetchFn }),
    /slug 不合法/
  );
  await assert.rejects(
    fetchPetData(parseInput('http://petdex.dev/pets/demo'), '', { fetchFn }),
    /仅允许 HTTPS/
  );
  assert.equal(calls, 0);
});

test('SSRF：画廊网页提取出的内网或非官方素材地址被拒绝，且不继续下载', async () => {
  const pageUrl = 'https://petdex.dev/pets/demo';
  for (const [jsonUrl, spriteUrl] of [
    ['http://127.0.0.1:9000/pet.json', 'https://assets.petdex.dev/pets/demo/sprite.webp'],
    ['https://assets.petdex.dev/pets/demo/petjson.json', 'http://169.254.169.254/spritesheet.webp'],
    ['https://unofficial.example.com/pet.json', 'https://unofficial.example.com/spritesheet.webp']
  ]) {
    const { calls, fetchFn } = recordingFetch({
      [pageUrl]: textResponse(`<a href="${jsonUrl}">meta</a><img src="${spriteUrl}">`)
    });
    await assert.rejects(
      fetchPetData(parseInput(pageUrl), '', { fetchFn }),
      /内网|回环|不允许的宠物下载主机/
    );
    assert.equal(calls.length, 1, '只应读取画廊页，不得请求恶意素材地址');
  }

  const gallery = 'https://codexpet.top/zh/pets/demo';
  const rawBaseMock = recordingFetch({
    [gallery]: textResponse('curl x | bash -s -- --raw-base https://192.168.1.5/main foo--bar')
  });
  await assert.rejects(fetchPetData(parseInput(gallery), '', { fetchFn: rawBaseMock.fetchFn }), /内网|回环/);
  assert.equal(rawBaseMock.calls.length, 1);
});

test('SSRF：官方地址重定向到回环、云元数据、非官方主机或 file 协议时逐跳拦截', async () => {
  const cases = [
    ['http://127.0.0.1:6379/', /内网|回环/],
    ['http://169.254.169.254/latest/meta-data/', /内网|回环/],
    ['https://unofficial.example.com/pet.zip', /不允许的宠物下载主机/],
    ['file:///etc/passwd', /仅允许 HTTPS/]
  ];
  for (const [location, pattern] of cases) {
    const start = 'https://codex-pets.net/api/pets/demo/download?v=1';
    const { calls, fetchFn } = recordingFetch({
      [start]: textResponse('', 302, { location })
    });
    await assert.rejects(fetchPetData(parseInput(start), '', { fetchFn }), pattern);
    assert.equal(calls.length, 1, `重定向到 ${location} 时不得发出第二次请求`);
    assert.equal(calls[0].init.redirect, 'manual');
  }
});

test('SSRF：浏览器 opaqueredirect 不暴露 Location 时安全中止，绝不回退自动跟随', async () => {
  const calls = [];
  const browserFetch = async (url, init = {}) => {
    calls.push({ url, init });
    // 与 Chrome 实测一致：redirect: 'manual' 返回 type='opaqueredirect'、status=0、空 headers、无 body。
    return { type: 'opaqueredirect', status: 0, ok: false, redirected: false, headers: new Headers(), body: null };
  };
  await assert.rejects(
    fetchPetData(parseInput('https://petdex.dev/pets/demo'), '', { fetchFn: browserFetch }),
    /无法校验重定向目标/
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, 'manual');
  assert.ok(calls.every((c) => c.init.redirect !== 'follow'));
});

test('SSRF：相对重定向在官方主机内正常跟随，且重定向跳数有上限', async () => {
  const start = 'https://petdex.dev/pets/demo';
  const okMock = recordingFetch({
    [start]: textResponse('', 302, { location: '/install/demo' }),
    'https://petdex.dev/install/demo': textResponse('', 301, { location: 'https://assets.petdex.dev/pets/demo/petjson.json' }),
    'https://assets.petdex.dev/pets/demo/petjson.json': textResponse('{}')
  });
  const scriptOrJson = await fetchBytes(start, 1024, { fetchFn: okMock.fetchFn, allowedHosts: ['petdex.dev', 'assets.petdex.dev'], requireHttps: true });
  assert.ok(scriptOrJson.byteLength >= 0);
  assert.equal(okMock.calls.length, 3);
  assert.ok(okMock.calls.every((c) => c.init.redirect === 'manual'));

  const loopRoutes = {};
  for (let i = 0; i < 6; i += 1) {
    loopRoutes[`https://petdex.dev/r${i}`] = textResponse('', 302, { location: `/r${i + 1}` });
  }
  const loopMock = recordingFetch(loopRoutes);
  await assert.rejects(
    fetchBytes('https://petdex.dev/r0', 1024, { fetchFn: loopMock.fetchFn, allowedHosts: ['petdex.dev'], requireHttps: true }),
    /重定向次数过多/
  );
  assert.equal(loopMock.calls.length, 4, '默认最多 3 次重定向（共 4 次请求）');
});

test('SSRF：合法官方 slug 流程保留流式限量、图片魔数与图集元数据', async () => {
  const base = 'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main/pets/demo--author';
  const webp = makeWebpBytes();
  const { calls, fetchFn } = recordingFetch({
    [`${base}/pet.json`]: textResponse(JSON.stringify({ id: 'demo', display_name: 'Demo' })),
    [`${base}/spritesheet.webp`]: textResponse(webp)
  });
  const result = await fetchPetData(parseInput('demo--author'), '', { fetchFn });
  assert.equal(result.mime, 'image/webp');
  assert.deepEqual(Buffer.from(result.imageBytes), webp);
  assert.equal(result.info.name, 'Demo');
  assert.equal(result.info.author, 'author');
  assert.equal(calls.length, 2);

  const badMagic = recordingFetch({
    [`${base}/pet.json`]: textResponse('{"id":"demo"}'),
    [`${base}/spritesheet.webp`]: textResponse('<html>not an image</html>')
  });
  await assert.rejects(fetchPetData(parseInput('demo--author'), '', { fetchFn: badMagic.fetchFn }), /必须是 WebP 或 PNG/);
});
