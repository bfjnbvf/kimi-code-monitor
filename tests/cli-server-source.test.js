import test from 'node:test';
import assert from 'node:assert/strict';

import { createIndexedDBMock } from './background-test-helper.js';
import { normalizeLoopbackOrigin } from '../src/cli-server-scan.js';
import { usageDayKey } from '../src/metrics.js';

const ORIGIN = 'http://127.0.0.1:58627';
const TOKEN = 'server-test-token-xyz';
const HOME_DIR = '/virtual-home/.kimi-code';
const SESSIONS_DIR = `${HOME_DIR}/sessions`;

const virtualFiles = new Map(); // absPath -> { bytes: Uint8Array, mtime: number }
let serverDown = false;
const counters = { meta: 0, browse: 0, head: 0, get: 0, getBytes: 0, wrongAuth: 0 };
const ranges = [];
let metaOmitsHomeDir = false;
const storageData = new Map();

globalThis.indexedDB = createIndexedDBMock();

function resetCounters() {
  for (const key of Object.keys(counters)) counters[key] = 0;
  ranges.length = 0;
}

function encodeLine(obj) {
  return Buffer.from(JSON.stringify(obj) + '\n');
}

function usageRecord(time, output) {
  return encodeLine({ type: 'usage.record', model: 'kimi-code/test', usage: { inputOther: 10, output }, usageScope: 'turn', time });
}

function setVirtualFile(absPath, content, mtime = Date.now()) {
  const bytes = typeof content === 'string' || content instanceof Uint8Array ? Buffer.from(content) : content;
  const prev = virtualFiles.get(absPath);
  virtualFiles.set(absPath, { bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), mtime: mtime || (prev ? prev.mtime + 1000 : Date.now()) });
}

function immediateChildDirs(parentAbs) {
  const prefix = parentAbs.endsWith('/') ? parentAbs : `${parentAbs}/`;
  const names = new Map();
  for (const key of virtualFiles.keys()) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const seg = rest.split('/')[0];
    if (seg && rest.includes('/')) names.set(seg, `${prefix}${seg}`);
  }
  return [...names.entries()].map(([name, path]) => ({ name, path, is_dir: true }));
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}

async function fakeLocalFetch(rawUrl, init = {}) {
  const url = new URL(String(rawUrl));
  if (serverDown) return jsonResponse({ code: 500, msg: 'down' }, 500);
  const auth = init.headers?.Authorization || (init.headers?.get && init.headers.get('Authorization')) || '';
  if (auth !== `Bearer ${TOKEN}`) counters.wrongAuth += 1;

  if (url.pathname === '/api/v1/meta') {
    counters.meta += 1;
    return jsonResponse({ code: 0, data: metaOmitsHomeDir ? { product: 'kimi-code-cli' } : { home_dir: HOME_DIR } });
  }
  if (url.pathname === '/api/v1/fs:home') {
    return jsonResponse({ code: 0, data: { home: '/virtual-home' } });
  }
  if (url.pathname === '/api/v1/fs:browse') {
    counters.browse += 1;
    const dir = url.searchParams.get('path') || '';
    return jsonResponse({ code: 0, data: { path: dir, entries: immediateChildDirs(dir) } });
  }
  if (url.pathname === '/api/v1/fs:content') {
    const abs = url.searchParams.get('path') || '';
    const record = virtualFiles.get(abs);
    if (!record) return new Response('not found', { status: 404 });
    const etag = `etag-${record.mtime}-${record.bytes.byteLength}`;
    const headers = {
      'content-length': String(record.bytes.byteLength),
      'last-modified': new Date(record.mtime).toUTCString(),
      etag
    };
    if ((init.method || 'GET') === 'HEAD') {
      counters.head += 1;
      return new Response(null, { status: 200, headers });
    }
    const range = (init.headers?.Range || init.headers?.range || '');
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = record.bytes.subarray(start, end + 1);
      counters.get += 1;
      counters.getBytes += slice.byteLength;
      ranges.push({ start, bytes: slice.byteLength });
      return new Response(slice, { status: 206, headers: { ...headers, 'content-range': `bytes ${start}-${end}/${record.bytes.byteLength}` } });
    }
    counters.get += 1;
    counters.getBytes += record.bytes.byteLength;
    return new Response(record.bytes, { status: 200, headers });
  }
  return new Response('unknown route', { status: 404 });
}

globalThis.fetch = async (rawUrl, init) => {
  const url = String(rawUrl);
  if (url.startsWith(ORIGIN + '/')) return fakeLocalFetch(url, init);
  throw new Error(`unexpected external fetch in test: ${url}`);
};

globalThis.chrome = {
  permissions: { onRemoved: { addListener() {} } },
  runtime: { id: 'test-ext', getManifest() { return { version: '4.0.1' }; } },
  tabs: { async query() { return []; }, async sendMessage() {} },
  storage: {
    local: {
      async get(keys) {
        if (keys == null) return Object.fromEntries(storageData);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (storageData.has(k)) out[k] = storageData.get(k);
        return out;
      },
      async set(items) { for (const [k, v] of Object.entries(items)) storageData.set(k, v); },
      async remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) storageData.delete(k); }
    },
    session: {
      async get() { return {}; },
      async set() {},
      async remove() {}
    }
  }
};

const {
  setCliServerSource,
  getCliUsageStatus,
  refreshCliUsage,
  disconnectCliUsage
} = await import('../src/background/cli-scan.js');

test('normalizeLoopbackOrigin 只放行无路径的回环 http origin', () => {
  assert.equal(normalizeLoopbackOrigin('http://127.0.0.1:58627/'), ORIGIN);
  assert.equal(normalizeLoopbackOrigin('http://localhost:58627'), 'http://localhost:58627');
  for (const bad of ['https://127.0.0.1:58627', 'http://evil.example.com:58627', 'http://user:pass@127.0.0.1:58627', 'http://127.0.0.1:58627/path', 'not-url', '']) {
    assert.throws(() => normalizeLoopbackOrigin(bad), /回环|地址/);
  }
});

test('本地服务直读：token 加密落盘、状态自动连接、增量只拉变更尾部字节、304/HEAD 不下载未变文件', async (t) => {
  await disconnectCliUsage();
  await setCliServerSource({ resume: true });
  virtualFiles.clear();
  const now = Date.now() - 60_000;
  const dayKey = usageDayKey(new Date(now));
  const wireA = `${SESSIONS_DIR}/wd_one/session_1/agents/main/wire.jsonl`;
  const wireSub = `${SESSIONS_DIR}/wd_one/session_1/agents/agent-1/wire.jsonl`;
  setVirtualFile(wireA, Buffer.concat([usageRecord(now, 100), usageRecord(now, 20)]));
  setVirtualFile(wireSub, usageRecord(now, 30));
  // 放一个不是 session_ 前缀的目录，验证扫描忽略它
  setVirtualFile(`${SESSIONS_DIR}/wd_one/not-session/agents/main/wire.jsonl`, usageRecord(now, 999));

  const saved = await setCliServerSource({ origin: ORIGIN, token: TOKEN });
  assert.equal(saved.ok, true, saved.error);
  const rawStored = storageData.get('kimiCliServerSourceEnc');
  assert.ok(rawStored?.tokenEnc, '应加密存储 token');
  assert.ok(!JSON.stringify(rawStored).includes(TOKEN), '落盘内容不得包含明文 token');

  const status = await getCliUsageStatus();
  assert.equal(status.connected, true);
  assert.equal(status.canRefresh, true);
  assert.equal(status.mode, 'server');

  resetCounters();
  const first = await refreshCliUsage({ force: true });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.mode, 'server');
  assert.equal(first.fileCount, 2, '只统计 session_ 前缀会话下的 wire.jsonl');
  assert.equal(storageData.get('kimiCliUsageDaily')[dayKey].output, 150, '主代理 120 + 子代理 30 = 150');
  assert.equal(storageData.get('kimiCliUsageDaily')[dayKey].sub.output, 30);
  assert.ok(counters.getBytes > 0 && counters.head === 2, '首轮每个 wire 仅一次 HEAD 加正文读取');

  // 第二轮文件完全未变：只走 HEAD + 目录列表，正文 GET 字节数为 0
  resetCounters();
  const second = await refreshCliUsage({ force: true });
  assert.equal(second.ok, true);
  assert.equal(second.changedFiles, 0);
  assert.equal(counters.get, 0, '未变化文件不应发起正文 GET');
  assert.equal(counters.getBytes, 0);

  // 第三轮流追加新行：只通过 Range 拉取新增尾部字节（远小于整文件），统计累加精确
  const wireABefore = virtualFiles.get(wireA).bytes.byteLength;
  const appended = usageRecord(now + 1000, 25);
  setVirtualFile(wireA, Buffer.concat([virtualFiles.get(wireA).bytes, appended]), virtualFiles.get(wireA).mtime + 5000);
  resetCounters();
  const third = await refreshCliUsage({ force: true });
  assert.equal(third.ok, true);
  assert.equal(third.changedFiles, 1);
  // 除一次 ≤4KB 头哈希校验读取外，尾部续扫只按旧偏移拉取追加字节，绝不整文件重下
  const tailRanges = ranges.filter((r) => r.start > 0);
  assert.deepEqual(tailRanges, [{ start: wireABefore, bytes: appended.byteLength }], '尾部 Range 起点为旧 offset 且只含新增字节');
  assert.equal(ranges.length - tailRanges.length, 1, '追加前仅多发一次头部一致性哈希读取');
  assert.ok(ranges.find((r) => r.start === 0)?.bytes <= 4096, '头部哈希读取不超过 4KB');
  assert.equal(storageData.get('kimiCliUsageDaily')[dayKey].output, 175);
});

test('kimi web（CLI）meta 无 home_dir 时回退 fs:home + 校验 sessions 目录后直读', async () => {
  await disconnectCliUsage();
  await setCliServerSource({ resume: true });
  virtualFiles.clear();
  const now = Date.now() - 60_000;
  const dayKey = usageDayKey(new Date(now));
  setVirtualFile(`${SESSIONS_DIR}/wd_cli/session_cli_1/agents/main/wire.jsonl`, usageRecord(now, 64));
  metaOmitsHomeDir = true;
  try {
    const r = await setCliServerSource({ origin: ORIGIN, token: TOKEN });
    assert.equal(r.ok, true);
    const res = await refreshCliUsage({ force: true });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.fileCount, 1);
    assert.equal(storageData.get('kimiCliUsageDaily')[dayKey].output, 64);
  } finally {
    metaOmitsHomeDir = false;
  }
});

test('本地服务故障：进入冷却并回退句柄逻辑，保留旧统计缓存不清零；断开暂停自动重连直至恢复', async () => {
  await disconnectCliUsage();
  await setCliServerSource({ resume: true });
  virtualFiles.clear();
  const now = Date.now() - 30_000;
  const dayKey = usageDayKey(new Date(now));
  const wireA = `${SESSIONS_DIR}/wd_one/session_9/agents/main/wire.jsonl`;
  setVirtualFile(wireA, usageRecord(now, 77));

  await setCliServerSource({ origin: ORIGIN, token: TOKEN });
  const first = await refreshCliUsage({ force: true });
  assert.equal(first.ok, true);
  const cachedDaily = storageData.get('kimiCliUsageDaily');
  assert.equal(cachedDaily[dayKey].output, 77);

  // 非回环 origin 拒绝且不覆盖已存配置
  const bad = await setCliServerSource({ origin: 'https://evil.example.com', token: 'evil' });
  assert.equal(bad.ok, false);

  serverDown = true;
  try {
    const failed = await refreshCliUsage({ force: true });
    assert.equal(failed.ok, false);
    assert.ok(storageData.get('kimiCliUsageDaily')[dayKey].output === 77, '服务端故障不得清空已有统计');
  } finally {
    serverDown = false;
  }

  // 手动断开：设置暂停标志并清空本地存储与缓存
  await disconnectCliUsage();
  assert.equal(storageData.get('kimiCliUsageDaily'), undefined);
  const ignored = await setCliServerSource({ origin: ORIGIN, token: TOKEN });
  assert.equal(ignored.ignored, true, '用户主动断开后非显式自动上报应被忽略');
  const statusAfterDisconnect = await getCliUsageStatus();
  assert.notEqual(statusAfterDisconnect.mode, 'server');

  // 显式 resume 后恢复自动接入与直读
  await setCliServerSource({ resume: true });
  await setCliServerSource({ origin: ORIGIN, token: TOKEN });
  await refreshCliUsage({ force: true });
  assert.equal(storageData.get('kimiCliUsageDaily')[dayKey].output, 77);
});
