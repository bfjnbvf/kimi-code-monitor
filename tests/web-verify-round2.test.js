// 独立核验第二轮：8 个候选问题的隔离复现与回归测试。
// 全部使用内存 IndexedDB / storage / fetch / WebSocket 替身与 esbuild write:false 内存打包，
// 不读写真实 ~/.kimi-code、浏览器 profile 或共享 dist/。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createIndexedDBMock } from './background-test-helper.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN_A = 'http://127.0.0.1:58627';
const HOME_DIR = '/virtual-home/.kimi-code';
const SESSIONS_DIR = `${HOME_DIR}/sessions`;

const bgBundle = await build({
  stdin: {
    contents: `
      export * from './src/background/cli-scan.js';
      export { encryptSecret, decryptSecret } from './src/background/vault.js';
      export * as usage from './src/cli-usage.js';
    `,
    resolveDir: ROOT,
    loader: 'js'
  },
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'browser'
});
const BG_CODE = bgBundle.outputFiles[0].text;
let bgBundleSeq = 0;

function installChromeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  const hooks = { beforeGet: null };
  const local = {
    async get(keys) {
      const list = keys == null
        ? [...data.keys()]
        : Array.isArray(keys)
          ? keys
          : typeof keys === 'string'
            ? [keys]
            : Object.keys(keys);
      const snapshot = {};
      for (const key of list) if (data.has(key)) snapshot[key] = structuredClone(data.get(key));
      if (hooks.beforeGet) await hooks.beforeGet(keys, snapshot);
      return snapshot;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) data.set(key, structuredClone(value));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    }
  };
  return { data, local, hooks };
}

async function loadBg(t, storage = installChromeStorage()) {
  globalThis.indexedDB = createIndexedDBMock();
  globalThis.chrome = {
    runtime: { id: 'test-ext', getManifest: () => ({ version: '4.0.1' }), getURL: (p) => p },
    tabs: { query: async () => [], sendMessage: async () => {} },
    permissions: { onRemoved: { addListener() {} } },
    storage: { local: storage.local, session: { async get() { return {}; }, async set() {}, async remove() {} } }
  };
  const mod = await import(`data:text/javascript;base64,${Buffer.from(BG_CODE).toString('base64')}#bg-${++bgBundleSeq}`);
  t.after(() => {
    storage.hooks.beforeGet = null;
  });
  return { mod, storage };
}

function encodeLine(obj) {
  return Buffer.from(JSON.stringify(obj) + '\n');
}

function usageRecord(time, inputOther, output) {
  return encodeLine({
    type: 'usage.record',
    model: 'kimi-code/test',
    usage: { inputOther, output },
    usageScope: 'turn',
    time
  });
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}

// 可控的本地服务虚拟文件系统
function createVirtualServer() {
  const files = new Map();
  const state = {
    agentsBrowseStatus: 0,
    headStatus: 0,
    omitMtime: false,
    ignoreRange: false,
    failGetFile: false
  };
  const immediateChildDirs = (parentAbs) => {
    const prefix = parentAbs.endsWith('/') ? parentAbs : `${parentAbs}/`;
    const names = new Map();
    for (const key of files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const seg = rest.split('/')[0];
      if (seg && rest.includes('/')) names.set(seg, `${prefix}${seg}`);
    }
    return [...names.entries()].map(([name, path]) => ({ name, path, is_dir: true }));
  };

  const fetchImpl = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl));
    if (url.pathname === '/api/v1/meta') return jsonResponse({ code: 0, data: { home_dir: HOME_DIR } });
    if (url.pathname === '/api/v1/fs:home') return jsonResponse({ code: 0, data: { home: '/virtual-home' } });
    if (url.pathname === '/api/v1/fs:browse') {
      const dir = url.searchParams.get('path') || '';
      if (dir.endsWith('/agents') && state.agentsBrowseStatus) {
        return jsonResponse({ code: state.agentsBrowseStatus, msg: `agents browse HTTP ${state.agentsBrowseStatus}` }, state.agentsBrowseStatus);
      }
      return jsonResponse({ code: 0, data: { path: dir, entries: immediateChildDirs(dir) } });
    }
    if (url.pathname === '/api/v1/fs:content') {
      const abs = url.searchParams.get('path') || '';
      const record = files.get(abs);
      const headers = { 'Content-Type': 'application/octet-stream' };
      if (record) {
        headers['content-length'] = String(record.bytes.byteLength);
        if (!state.omitMtime) headers['last-modified'] = new Date(record.mtime).toUTCString();
      }
      if ((init.method || 'GET') === 'HEAD') {
        if (state.headStatus) return new Response('head error', { status: state.headStatus });
        if (!record) return new Response('not found', { status: 404 });
        return new Response(null, { status: 200, headers });
      }
      if (state.failGetFile) return new Response('read failed', { status: 500 });
      if (!record) return new Response('not found', { status: 404 });
      if (!state.ignoreRange) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range || '');
        if (match) {
          const start = Number(match[1]);
          const end = Number(match[2]);
          return new Response(record.bytes.subarray(start, end + 1), { status: 206, headers });
        }
      }
      return new Response(record.bytes, { status: 200, headers });
    }
    return new Response('unknown route', { status: 404 });
  };

  return { files, state, fetchImpl };
}

async function putDirectoryHandle(handle) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('kimi-code-monitor');
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('file-handles')) req.result.createObjectStore('file-handles');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise((resolve, reject) => {
    const req = db.transaction('file-handles', 'readwrite').objectStore('file-handles')
      .put(handle, 'kimi-cli-sessions');
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  db.close();
}

async function clearStoredDirectoryHandle() {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('kimi-code-monitor');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise((resolve, reject) => {
    const req = db.transaction('file-handles', 'readwrite').objectStore('file-handles').delete('kimi-cli-sessions');
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  db.close();
}

function makeLocalDirHandle(bytes) {
  const fileHandle = {
    name: 'wire.jsonl',
    kind: 'file',
    async getFile() {
      return {
        size: bytes.byteLength,
        lastModified: 1_700_000_000_000,
        slice: (s, e) => ({ arrayBuffer: async () => Uint8Array.from(bytes.slice(s, e)).buffer })
      };
    }
  };
  const getFileHandle = async (name) => {
    if (name !== 'wire.jsonl') throw Object.assign(new Error('not found'), { status: 404 });
    return fileHandle;
  };
  const agentsDirHandle = {
    name: 'agents', kind: 'directory',
    async *entries() {
      yield ['main', { name: 'main', kind: 'directory', getFileHandle }];
    }
  };
  const sessionHandle = {
    name: 'session_local', kind: 'directory',
    async getDirectoryHandle(name) {
      if (name !== 'agents') throw new Error('not found');
      return agentsDirHandle;
    }
  };
  const workspaceHandle = {
    name: 'wd_local', kind: 'directory',
    async *entries() { yield ['session_local', sessionHandle]; }
  };
  return {
    name: 'sessions', kind: 'directory',
    queryPermission: async () => 'granted',
    async *entries() { yield ['wd_local', workspaceHandle]; }
  };
}

/* ================= 问题 1：服务端扫描静默空统计与缓存覆盖 ================= */

test('1a: agents browse 500/401 与 HEAD 非 404 错误带 status 向上抛', async () => {
  const { createServerSessionsHandle } = await import('../src/cli-server-scan.js');
  const { scanSessionsDirectory } = await import('../src/cli-usage.js');
  const vs = createVirtualServer();
  const now = Date.now();
  vs.files.set(`${SESSIONS_DIR}/wd_1/session_1/agents/main/wire.jsonl`, {
    bytes: usageRecord(now, 800, 200), mtime: now
  });
  const info = await createServerSessionsHandle({ origin: ORIGIN_A, token: 'tok', fetchImpl: vs.fetchImpl });
  const first = await scanSessionsDirectory(info.rootHandle, null);
  assert.equal(first.fileCount, 1);
  assert.equal(first.skippedFiles, 0);

  for (const status of [500, 401]) {
    vs.state.agentsBrowseStatus = status;
    await assert.rejects(
      () => scanSessionsDirectory(info.rootHandle, first.index),
      (err) => err?.status === status,
      `agents browse ${status} 必须抛错且携带 err.status`
    );
    vs.state.agentsBrowseStatus = 0;

    vs.state.headStatus = status;
    const rootSessions = await info.rootHandle.getDirectoryHandle('sessions');
    let wsHandle;
    for await (const [, ws] of rootSessions.entries()) { wsHandle = ws; break; }
    let sHandle;
    for await (const [, s] of wsHandle.entries()) { sHandle = s; break; }
    const agentsHandle = await sHandle.getDirectoryHandle('agents');
    let agentHandle;
    for await (const [, a] of agentsHandle.entries()) { agentHandle = a; break; }
    await assert.rejects(
      () => agentHandle.getFileHandle('wire.jsonl'),
      (err) => err?.status === status,
      `HEAD ${status} 必须抛带 status 的错误`
    );
    vs.state.headStatus = 0;
  }

  vs.state.headStatus = 404;
  const rootSessions = await info.rootHandle.getDirectoryHandle('sessions');
  let wsHandle;
  for await (const [, ws] of rootSessions.entries()) { wsHandle = ws; break; }
  let sHandle;
  for await (const [, s] of wsHandle.entries()) { sHandle = s; break; }
  const agentsHandle = await sHandle.getDirectoryHandle('agents');
  let agentHandle;
  for await (const [, a] of agentsHandle.entries()) { agentHandle = a; break; }
  await assert.rejects(() => agentHandle.getFileHandle('wire.jsonl'), (err) => err?.status === 404);
  vs.state.headStatus = 0;
});

test('1b: 服务端扫描 agents browse 失败与部分文件读取失败保留好缓存并回退句柄', async (t) => {
  const vs = createVirtualServer();
  const now = Date.now() - 30_000;
  const wirePath = `${SESSIONS_DIR}/wd_1/session_1/agents/main/wire.jsonl`;
  vs.files.set(wirePath, { bytes: usageRecord(now, 800, 200), mtime: now });
  globalThis.fetch = vs.fetchImpl;

  // 场景 A：无目录句柄，agents browse 500 -> refreshCliUsage 失败且保留旧 DAILY
  {
    const { mod, storage } = await loadBg(t);
    const info = await createServerHandleOrigin(mod);
    assert.ok(info.ok);
    const first = await mod.refreshCliUsage({ force: true });
    assert.equal(first.ok, true, first.error);
    const cachedDaily = storage.data.get('kimiCliUsageDaily');
    const cachedIndex = storage.data.get('kimiCliUsageIndex');

    vs.state.agentsBrowseStatus = 500;
    try {
      const failed = await mod.refreshCliUsage({ force: true });
      assert.equal(failed.ok, false, 'agents browse 500 不得返回成功');
      assert.deepEqual(storage.data.get('kimiCliUsageDaily'), cachedDaily, '失败不得覆盖 DAILY 缓存');
      assert.deepEqual(storage.data.get('kimiCliUsageIndex'), cachedIndex, '失败不得覆盖 INDEX 缓存');
    } finally {
      vs.state.agentsBrowseStatus = 0;
    }
  }

  // 场景 B：部分文件 getFile 读取失败（skippedFiles > 0）不得用残缺 daily 覆盖缓存；有句柄时回退句柄成功
  {
    const { mod, storage } = await loadBg(t);
    await createServerHandleOrigin(mod);
    const first = await mod.refreshCliUsage({ force: true });
    assert.equal(first.ok, true, first.error);
    const cachedDaily = storage.data.get('kimiCliUsageDaily');

    const localBytes = usageRecord(now, 10, 32);
    await putDirectoryHandle(makeLocalDirHandle(localBytes));

    vs.files.set(wirePath, { bytes: usageRecord(now, 800, 200) && Buffer.concat([vs.files.get(wirePath).bytes, usageRecord(now + 1000, 100, 50)]), mtime: now + 10_000 });
    vs.state.failGetFile = true;
    try {
      const res = await mod.refreshCliUsage({ force: true });
      assert.equal(res.ok, true, '服务端部分读取失败时应回退本地句柄');
      assert.equal(storage.data.get('kimiCliUsageState').sourceKey, 'handle', '应回退到目录句柄模式');
      assert.notDeepEqual(storage.data.get('kimiCliUsageDaily'), cachedDaily);
    } finally {
      vs.state.failGetFile = false;
    }

    // 无可用句柄且无冷却时部分失败也不得覆盖 DAILY 好缓存（用全新模块实例消除冷却）
    await clearStoredDirectoryHandle();
    const fresh = await loadBg(t);
    await createServerHandleOrigin(fresh.mod);
    vs.state.failGetFile = false;
    vs.files.set(wirePath, { bytes: usageRecord(now, 800, 200), mtime: now });
    const base = await fresh.mod.refreshCliUsage({ force: true });
    assert.equal(base.ok, true, base.error);
    const goodDaily = fresh.storage.data.get('kimiCliUsageDaily');
    assert.ok(Object.keys(goodDaily).length > 0);
    vs.files.set(wirePath, { bytes: Buffer.concat([vs.files.get(wirePath).bytes, usageRecord(now + 500, 30, 30)]), mtime: now + 20_000 });
    vs.state.failGetFile = true;
    try {
      const failed = await fresh.mod.refreshCliUsage({ force: true });
      assert.equal(failed.ok, false, '部分文件失败且无回退句柄时应报告失败');
      assert.deepEqual(fresh.storage.data.get('kimiCliUsageDaily'), goodDaily, '部分失败不得覆盖 DAILY 好缓存');
    } finally {
      vs.state.failGetFile = false;
    }
  }

  // 场景 C：用户真的清空所有会话 wire 文件（HEAD 404，无 failures）-> 允许更新为空
  {
    const { mod, storage } = await loadBg(t);
    await createServerHandleOrigin(mod);
    const first = await mod.refreshCliUsage({ force: true });
    assert.equal(first.ok, true);
    assert.ok(Object.keys(storage.data.get('kimiCliUsageDaily')).length > 0);

    vs.files.delete(wirePath);
    const cleared = await mod.refreshCliUsage({ force: true });
    assert.equal(cleared.ok, true, cleared.error);
    assert.equal(cleared.fileCount, 0);
    assert.deepEqual(storage.data.get('kimiCliUsageDaily'), {});
  }
});

async function createServerHandleOrigin(mod) {
  await mod.setCliServerSource({ resume: true });
  return mod.setCliServerSource({ origin: ORIGIN_A, token: 'tok', explicit: true });
}

/* ================= 问题 6：readRangeBytes 非 206 流式切片与缺 mtime ================= */

test('6: 非 206 大响应走流式切片提前 cancel，缺 last-modified 不触发 unchanged 短路', async () => {
  const { createServerSessionsHandle } = await import('../src/cli-server-scan.js');
  const { scanSessionsDirectory } = await import('../src/cli-usage.js');

  const totalSize = 5 * 1024 * 1024;
  const fullBytes = new Uint8Array(totalSize);
  for (let i = 0; i < totalSize; i += 1) fullBytes[i] = i % 251;

  const readerStats = { reads: 0, cancelled: false, arrayBufferCalled: false };
  const chunkSize = 64 * 1024;
  const streamFetch = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl));
    if (url.pathname === '/api/v1/meta') return jsonResponse({ code: 0, data: { home_dir: HOME_DIR } });
    if (url.pathname === '/api/v1/fs:browse') {
      const dir = url.searchParams.get('path') || '';
      const entries = dir.endsWith('/sessions')
        ? [{ name: 'wd_1', path: `${dir}/wd_1`, is_dir: true }]
        : dir.endsWith('wd_1')
          ? [{ name: 'session_1', path: `${dir}/session_1`, is_dir: true }]
          : dir.endsWith('/agents')
            ? [{ name: 'main', path: `${dir}/main`, is_dir: true }]
            : [];
      return jsonResponse({ code: 0, data: { entries } });
    }
    if (url.pathname === '/api/v1/fs:content') {
      if ((init.method || 'GET') === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'content-length': String(totalSize) } // 故意不带 last-modified
        });
      }
      let pos = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(totalSize) : null) },
        async arrayBuffer() {
          readerStats.arrayBufferCalled = true;
          return fullBytes.buffer.slice(0);
        },
        body: {
          getReader() {
            return {
              async read() {
                readerStats.reads += 1;
                if (pos >= fullBytes.byteLength) return { done: true, value: undefined };
                const value = fullBytes.subarray(pos, Math.min(pos + chunkSize, fullBytes.byteLength));
                pos += chunkSize;
                return { done: false, value };
              },
              async cancel() { readerStats.cancelled = true; },
              releaseLock() {}
            };
          }
        }
      };
    }
    return new Response('unknown', { status: 404 });
  };

  const info = await createServerSessionsHandle({ origin: ORIGIN_A, token: 'tok', fetchImpl: streamFetch });
  const rootSessions = await info.rootHandle.getDirectoryHandle('sessions');
  let wsHandle;
  for await (const [, ws] of rootSessions.entries()) { wsHandle = ws; break; }
  let sHandle;
  for await (const [, s] of wsHandle.entries()) { sHandle = s; break; }
  const agentsHandle = await sHandle.getDirectoryHandle('agents');
  let agentHandle;
  for await (const [, a] of agentsHandle.entries()) { agentHandle = a; break; }
  const wireHandle = await agentHandle.getFileHandle('wire.jsonl');
  const file = await wireHandle.getFile();

  const sliceBuf = await file.slice(4096, 4196).arrayBuffer();
  assert.equal(sliceBuf.byteLength, 100);
  assert.deepEqual(new Uint8Array(sliceBuf), fullBytes.subarray(4096, 4196));
  assert.equal(readerStats.arrayBufferCalled, false, '非 206 不应整文件 arrayBuffer');
  assert.equal(readerStats.cancelled, true, '读够目标区间后必须 cancel 流');
  assert.ok(readerStats.reads <= 3, `应尽早停止流读取，实际读块数 ${readerStats.reads}`);

  // 缺 mtime：同一文件连续两次扫描不得 unchanged 短路（第二次仍 changedFiles=1）
  // 使用带正常 206 的简单 fetch 验证扫描层 unchanged 条件
  const wireBytes = usageRecord(Date.now(), 50, 60);
  const noMtimeFetch = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl));
    if (url.pathname === '/api/v1/meta') return jsonResponse({ code: 0, data: { home_dir: HOME_DIR } });
    if (url.pathname === '/api/v1/fs:browse') {
      const dir = url.searchParams.get('path') || '';
      const entries = dir.endsWith('/sessions')
        ? [{ name: 'wd_1', path: `${dir}/wd_1`, is_dir: true }]
        : dir.endsWith('wd_1')
          ? [{ name: 'session_1', path: `${dir}/session_1`, is_dir: true }]
          : dir.endsWith('/agents')
            ? [{ name: 'main', path: `${dir}/main`, is_dir: true }]
            : [];
      return jsonResponse({ code: 0, data: { entries } });
    }
    if (url.pathname === '/api/v1/fs:content') {
      if ((init.method || 'GET') === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'content-length': String(wireBytes.byteLength) } });
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range || '');
      if (match) {
        return new Response(wireBytes.subarray(Number(match[1]), Number(match[2]) + 1), { status: 206 });
      }
      return new Response(wireBytes, { status: 200 });
    }
    return new Response('unknown', { status: 404 });
  };
  const info2 = await createServerSessionsHandle({ origin: ORIGIN_A, token: 'tok', fetchImpl: noMtimeFetch });
  const s1 = await scanSessionsDirectory(info2.rootHandle, null);
  const s2 = await scanSessionsDirectory(info2.rootHandle, s1.index);
  assert.equal(s2.changedFiles, 1, '缺少 last-modified 时每次都应重扫而不是误判 unchanged');
});

/* ================= 问题 5：loadServerSource 慢读竞态与瞬时失败 ================= */

test('5: loadServerSource 在途慢读不覆盖 setCliServerSource 刚写入的新来源，瞬时解密失败不缓存 null', async (t) => {
  // Part 1：延迟第一次 storage.get 的返回（返回快照里的旧记录），期间 setCliServerSource 写入新值
  const storage = installChromeStorage();
  const preMod = (await loadBg(t, storage)).mod;
  const validOldEnc = await preMod.encryptSecret('old-token');
  storage.data.set('kimiCliServerSourceEnc', { origin: 'http://127.0.0.1:11111', tokenEnc: validOldEnc });
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let hitSlowGet = false;
  storage.hooks.beforeGet = async (keys) => {
    const isSourceRead = keys === 'kimiCliServerSourceEnc'
      || (Array.isArray(keys) && keys.includes('kimiCliServerSourceEnc'));
    if (isSourceRead && !hitSlowGet) {
      hitSlowGet = true;
      await gate;
    }
  };
  const { mod } = await loadBg(t, storage);
  const probes = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.startsWith('http://127.0.0.1:11111') || url.startsWith('http://127.0.0.1:22222')) {
      probes.push({ url, auth: init.headers?.Authorization || '' });
      if (url.includes('/api/v1/meta')) return jsonResponse({ code: 0, data: { home_dir: HOME_DIR } });
      if (url.includes('/api/v1/fs:browse')) return jsonResponse({ code: 0, data: { entries: [] } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const statusPromise = mod.getCliUsageStatus();
    for (let i = 0; i < 20 && !hitSlowGet; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(hitSlowGet, true, '慢读已开始');

    const setRes = await mod.setCliServerSource({ origin: 'http://127.0.0.1:22222', token: 'new-token', explicit: true });
    assert.equal(setRes.ok, true);
    releaseGate();
    await statusPromise;
    const status = await mod.getCliUsageStatus();
    assert.equal(status.mode, 'server');
    assert.ok(probes.length > 0, '应发起服务探测');
    assert.ok(probes.every((p) => p.url.startsWith('http://127.0.0.1:22222')), `必须探测新 origin，实际 ${JSON.stringify(probes)}`);
    assert.ok(probes.every((p) => p.auth === 'Bearer new-token'), `必须携带新 token，实际 ${JSON.stringify(probes)}`);
  } finally {
    globalThis.fetch = oldFetch;
  }

  // Part 2：首次 decrypt 失败不永久缓存 null，之后修复记录可恢复 server 模式
  {
    const storage2 = installChromeStorage({
      kimiCliServerSourceEnc: { origin: ORIGIN_A, tokenEnc: { v: 1, iv: 'bad', data: 'bad' } }
    });
    const { mod: mod2 } = await loadBg(t, storage2);
    const goodEnc = await mod2.encryptSecret('good-token');
    const oldFetch2 = globalThis.fetch;
    globalThis.fetch = async (rawUrl) => {
      const url = String(rawUrl);
      if (url.startsWith(ORIGIN_A + '/')) {
        if (url.includes('/api/v1/meta')) return jsonResponse({ code: 0, data: { home_dir: HOME_DIR } });
        if (url.includes('/api/v1/fs:browse')) return jsonResponse({ code: 0, data: { entries: [] } });
      }
      return new Response('nf', { status: 404 });
    };
    try {
      const first = await mod2.getCliUsageStatus();
      assert.equal(first.mode, 'handle', '解密失败本次退回 handle');
      storage2.data.set('kimiCliServerSourceEnc', { origin: ORIGIN_A, tokenEnc: goodEnc });
      const second = await mod2.getCliUsageStatus();
      assert.equal(second.mode, 'server', '瞬时解密失败不得永久缓存 null');
    } finally {
      globalThis.fetch = oldFetch2;
    }
  }
});

/* ================= 问题 7：recoverInterruptedCliScan 原子性 ================= */

test('7: recoverInterruptedCliScan 不覆盖正在运行扫描的 scanning:true，空闲中断状态仍正常恢复', async (t) => {
  const { mod, storage } = await loadBg(t);
  storage.data.set('kimiCliUsageState', { connected: true, scanning: false, fileCount: 0, progress: 0 });

  // 构造一个在 entries 处挂起的目录句柄，让 refreshCliUsage 真正处于扫描中
  let releaseScan;
  const scanGate = new Promise((resolve) => { releaseScan = resolve; });
  let scanEntered;
  const enteredPromise = new Promise((resolve) => { scanEntered = resolve; });
  const slowHandle = {
    name: 'sessions', kind: 'directory',
    queryPermission: async () => 'granted',
    async *entries() {
      scanEntered();
      await scanGate;
    }
  };
  await putDirectoryHandle(slowHandle);
  const scanPromise = mod.refreshCliUsage({ force: true });
  await enteredPromise;
  assert.equal(storage.data.get('kimiCliUsageState')?.scanning, true, '扫描进行中 storage 为 scanning:true');

  await mod.recoverInterruptedCliScan();
  assert.equal(
    storage.data.get('kimiCliUsageState')?.scanning,
    true,
    '正在进行的扫描不能被 recoverInterruptedCliScan 改成 scanning:false'
  );

  releaseScan();
  await scanPromise;

  // 模拟 SW 重启遗留（无在跑 promise）仍能恢复
  storage.data.set('kimiCliUsageState', { connected: true, scanning: true, fileCount: 4, progress: 42 });
  await mod.recoverInterruptedCliScan();
  const recovered = storage.data.get('kimiCliUsageState');
  assert.equal(recovered.scanning, false);
  assert.equal(recovered.progress, 42);
  assert.match(recovered.error, /中断/);
});

/* ================= WebSocket / 协议 3 / session 测试辅助 ================= */

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  message(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
  close(code = 1000, reason = '') {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

function setupContentGlobals(chromeStorageLocal) {
  const documentMock = new globalThis.EventTarget();
  documentMock.hidden = false;
  globalThis.document = documentMock;
  globalThis.location = {
    protocol: 'http:', hostname: '127.0.0.1', port: '58627',
    host: '127.0.0.1:58627', pathname: '/sessions/s1'
  };
  globalThis.chrome = {
    runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) },
    storage: { local: chromeStorageLocal || { async get() { return {}; }, async set() {}, async remove() {} } }
  };
  globalThis.WebSocket = FakeWebSocket;
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  FakeWebSocket.instances = [];
}

async function createWsSession(t) {
  setupContentGlobals();
  const { createWebSocketSession } = await import('../src/content/websocket-session.js');
  const { panel, resetMetrics } = await import('../src/content/panel-state.js');
  resetMetrics();
  panel.petTurnActive = false;
  panel.agentModelHint = { main: 'k3' };
  let disposed = false;
  const conn = createWebSocketSession({
    isDisposed: () => disposed,
    getToken: () => 'tok',
    getSessionId: () => 's1',
    setConnectionHint: () => {},
    handleAgentStatus: () => {},
    scheduleCliUsageRefresh: () => {}
  });
  conn.resetCursors();
  t.after(() => {
    disposed = true;
    conn.dispose();
    panel.petTurnActive = false;
  });
  return { conn, panel };
}

/* ================= 问题 2：turn.step.timing 迟到回填 ================= */

test('2: 协议 3 turn.step.timing 与重复完成事件迟到计时回填速度/TTFT 且不双算 token', async (t) => {
  const { conn, panel } = await createWsSession(t);
  const { metrics, sessionSamples } = panel;
  metrics.inputTokens = 1000;
  metrics.outputTokens = 100;

  conn.connect();
  const ws = FakeWebSocket.instances.at(-1);
  ws.open();
  // 等待协议 3 探测（500ms）
  for (let i = 0; i < 80; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
    if (ws.sent.some((f) => f.type === 'subscribe' && f.request_id)) break;
  }
  const sub = ws.sent.find((f) => f.type === 'subscribe' && f.request_id);
  assert.ok(sub, '应发送协议 3 subscribe');
  ws.message({ type: 'response', request_id: sub.request_id, code: 0 });
  ws.message({ type: 'agent', session_id: 's1', agent_id: 'main', status: 'thinking', model: 'k3' });

  const usage = { input_other: 500, output: 300, input_cache_read: 100, input_cache_creation: 0 };
  ws.message({
    type: 'turn.updated', session_id: 's1', agent_id: 'main', turn_id: 't1',
    step: { index: 1, outcome: 'completed', usage }
  });
  assert.equal(metrics.inputTokens, 1000 + 500, '步骤完成后立即累计非缓存 input token');
  assert.equal(metrics.cacheReadTokens, 100);
  assert.equal(sessionSamples.length, 1);
  assert.equal(sessionSamples[0].speed, null, '无 timing 时速度暂为 null');
  assert.equal(sessionSamples[0].ttft, null);

  // item.ended 无 timing，随后 item.updated 补 timing -> 产出 turn.step.timing
  ws.message({
    type: 'item.ended', session_id: 's1', agent_id: 'main', turn_id: 't1',
    item: { item_id: 'item-a1', type: 'assistant_message', step_index: 1, status: 'ended' }
  });
  ws.message({
    type: 'item.updated', session_id: 's1', agent_id: 'main', turn_id: 't1', item_id: 'item-a1',
    set: { debug: { timing: { stream_ms: 2000, first_token_ms: 420 } } }
  });
  assert.equal(sessionSamples.length, 1, '迟到 timing 不新增样本');
  assert.equal(sessionSamples[0].speed, 150, '速度按 300/(2000ms) = 150tok/s 回填');
  assert.equal(sessionSamples[0].ttft, 420, 'TTFT 回填');
  assert.equal(metrics.inputTokens, 1500, 'timing 不改变 inputTokens');
  assert.equal(metrics.outputTokens, 400, 'timing 不改变 outputTokens');

  // 场景 2：重复收到带 llmTiming 的完成事件（handleStepCompleted 已存在分支）也回填且不双算
  ws.message({
    type: 'turn.updated', session_id: 's1', agent_id: 'main', turn_id: 't1',
    step: { index: 2, outcome: 'completed', usage }
  });
  assert.equal(metrics.inputTokens, 2000);
  assert.equal(sessionSamples.length, 2);
  assert.equal(sessionSamples[1].speed, null);
  // 用协议 2 transcript.ops 重复 upsert 同 stepId 且带 llmTiming 触发 handleStepCompleted 已存在分支
  const ctx2 = await createWsSession(t);
  ctx2.conn.connect();
  const ws2 = FakeWebSocket.instances.at(-1);
  ws2.open();
  ws2.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 2 } });
  const sub2 = ws2.sent.find((f) => f.type === 'subscribe_v2');
  ws2.message({ type: 'ack', session_id: 's1', id: sub2.id, code: 0 });
  const opsWith = (llmTiming) => ({
    type: 'transcript.ops', session_id: 's1',
    payload: {
      agent_id: 'main',
      ops: [{
        op: 'step.upsert', turnId: 't9',
        step: { kind: 'step', stepId: 't9.1', turnId: 't9', state: 'completed', usage: { inputOther: 200, output: 300 }, llmTiming }
      }]
    }
  });
  ws2.message(opsWith(undefined));
  assert.equal(ctx2.panel.sessionSamples.at(-1).speed, null);
  ws2.message(opsWith({ llmStreamDurationMs: 1500, llmFirstTokenLatencyMs: 250 }));
  const updatedSample = ctx2.panel.sessionSamples.at(-1);
  assert.equal(updatedSample.speed, 200, '重复完成事件携带 llmTiming 应回填 300/(1.5s)=200');
  assert.equal(updatedSample.ttft, 250);
  assert.equal(ctx2.panel.metrics.outputTokens, 300, '重复完成事件不得双算 output');
  assert.equal(ctx2.panel.metrics.inputTokens, 200, '重复完成事件不得双算 input');
  assert.equal(ctx2.panel.sessionSamples.filter((sm) => sm.stepId === 't9.1').length, 1);
});

/* ================= 问题 3 + 8：wsSeq 游标去重与 outcome 终态 ================= */

test('8: protocol3StepEvent 拒绝非终态 outcome 的部分 usage 占位', async (t) => {
  const { createProtocol3Transcript } = await import('../src/transcript.js');
  const transcript = createProtocol3Transcript();
  const running = transcript.events({
    type: 'turn.updated', session_id: 's1', agent_id: 'main', turn_id: 't1',
    step: { index: 1, outcome: 'running', usage: { input_other: 10, output: 10 } }
  });
  assert.deepEqual(running, [], 'running outcome 不得提前产出完成事件');

  const completed = transcript.events({
    type: 'turn.updated', session_id: 's1', agent_id: 'main', turn_id: 't1',
    step: { index: 1, outcome: 'completed', usage: { input_other: 480, output: 45 } }
  });
  assert.equal(completed.length, 1, '真正 completed 的完整 usage 不被去重吞掉');
  assert.equal(completed[0].payload.usage.output, 45);

  // 集成到 WS：input 最终按完整 480+45 计入一次
  const { conn, panel } = await createWsSession(t);
  panel.metrics.inputTokens = 0;
  panel.metrics.outputTokens = 0;
  conn.connect();
  const ws = FakeWebSocket.instances.at(-1);
  ws.open();
  for (let i = 0; i < 80; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
    if (ws.sent.some((f) => f.type === 'subscribe' && f.request_id)) break;
  }
  const sub = ws.sent.find((f) => f.type === 'subscribe' && f.request_id);
  ws.message({ type: 'response', request_id: sub.request_id, code: 0 });
  ws.message({
    type: 'turn.updated', session_id: 's1', agent_id: 'main', turn_id: 't8',
    step: { index: 1, outcome: 'running', usage: { input_other: 100, output: 10 } }
  });
  assert.equal(panel.metrics.inputTokens, 0);
  ws.message({
    type: 'turn.updated', session_id: 's1', agent_id: 'main', turn_id: 't8',
    step: { index: 1, outcome: 'completed', usage: { input_other: 500, output: 50, input_cache_read: 0, input_cache_creation: 0 } }
  });
  assert.equal(panel.metrics.inputTokens, 500);
  assert.equal(panel.metrics.outputTokens, 50);
});

test('3a: transcript.js event() 只从顶层 message.seq 生成 wsSeq，不取 payload.seq', async () => {
  const { transcriptEvents } = await import('../src/transcript.js');
  const fromPayloadOnly = transcriptEvents({
    type: 'transcript.ops', session_id: 's1',
    payload: { seq: 77, ops: [{ op: 'step.upsert', turnId: 't1', step: { kind: 'step', stepId: 's1', state: 'completed', usage: { output: 5 } } }] }
  });
  assert.equal(fromPayloadOnly.length, 1);
  assert.equal(fromPayloadOnly[0].wsSeq, undefined, '只有 payload.seq 时不得生成 wsSeq');

  const withTopSeq = transcriptEvents({
    type: 'transcript.ops', session_id: 's1', seq: 1234,
    payload: { seq: 77, ops: [{ op: 'step.upsert', turnId: 't1', step: { kind: 'step', stepId: 's1', state: 'completed', usage: { output: 5 } } }] }
  });
  assert.equal(withTopSeq[0].wsSeq, 1234, 'wsSeq 取顶层 message.seq 而非共享 payload.seq');
});

test('3b: >500 实时 transcript.ops（带顶层 seq）后重连 ack 前重放旧 step 不双算，漏掉的更大 seq 步骤能补进', async (t) => {
  const { conn, panel } = await createWsSession(t);
  // 协议 2 握手：快照 last_seq=5，先 ack 放行实时
  conn.connect();
  let ws = FakeWebSocket.instances.at(-1);
  ws.open();
  ws.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 2 } });
  const sub1 = ws.sent.find((f) => f.type === 'subscribe_v2');
  ws.message({ type: 'ack', session_id: 's1', id: sub1.id, code: 0 });

  const stepMsg = (seq, stepId, out = 1) => ({
    type: 'transcript.ops', session_id: 's1', seq,
    payload: {
      agent_id: 'main', seq: 9999, // 故意让批次 seq 与顶层 seq 无关
      ops: [{
        op: 'step.upsert',
        step: { kind: 'step', stepId, turnId: 't1', ordinal: seq, state: 'completed', usage: { inputOther: 10, output: out } }
      }]
    }
  });

  // 先发 505 个实时步骤：durable 顶层 seq 10..514
  for (let i = 0; i < 505; i += 1) {
    ws.message(stepMsg(10 + i, `t1.step-${i}`, 10));
  }
  // 515 个步骤（505 个 output=10），每个步骤 input 合计 10 -> 总 input = 5050 + cache? inputOther=10, cacheRead 缺省 0
  // inputTokens 公式 = inputOther + cacheRead，初始 0，故 5050
  assert.equal(panel.metrics.outputTokens, 5050, `505 个步骤应各计一次，实际 ${panel.metrics.outputTokens}`);

  // 模拟断线重连（游标非 0）
  ws.close(1006, 'drop');
  conn.connect();
  ws = FakeWebSocket.instances.at(-1);
  ws.open();
  ws.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 2 } });
  const sub2 = ws.sent.filter((f) => f.type === 'subscribe_v2').at(-1);

  // ack 之前补发：旧的 step-0（顶层 seq 10，已超出 500 集合）+ 真正漏掉的 seq=600 新步骤
  ws.message({ ...stepMsg(10, 't1.step-0', 10) });
  ws.message({ ...stepMsg(600, 't1.step-missed', 77) });
  ws.message({ type: 'ack', session_id: 's1', id: sub2.id, code: 0 });

  assert.equal(panel.metrics.outputTokens, 5050 + 77, `旧重放不得双算、漏掉的 seq 更大步骤应补进，实际 output=${panel.metrics.outputTokens}`);
});

test('3c: 只有 payload.seq 的 kcmTranscript 事件保持原有 hasCompletedStep 去重且不推进游标', async (t) => {
  const { conn, panel } = await createWsSession(t);
  conn.connect();
  const ws = FakeWebSocket.instances.at(-1);
  ws.open();
  ws.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 2 } });
  const sub = ws.sent.find((f) => f.type === 'subscribe_v2');
  ws.message({ type: 'ack', session_id: 's1', id: sub.id, code: 0 });

  const make = (id) => ({
    type: 'transcript.ops', session_id: 's1',
    payload: {
      agent_id: 'main', seq: 30,
      ops: [{ op: 'step.upsert', step: { kind: 'step', stepId: id, turnId: 't1', state: 'completed', usage: { inputOther: 100, output: 50 } } }]
    }
  });
  ws.message(make('t1.a'));
  ws.message(make('t1.a'));
  ws.message(make('t1.b')); // 共享 payload.seq=30 也不互相挤掉
  assert.equal(panel.metrics.outputTokens, 100, '同 payload.seq 的不同 step 各自计入一次且重复 stepId 去重');
});

/* ================= 问题 4：refreshSessionSeedFromScan await 竞态 ================= */

test('4: refreshSessionSeedFromScan 在 storage.get await 期间到达新 token 或忙碌状态则放弃旧 seed', async (t) => {
  const storage = installChromeStorage({
    kimiCliUsageSessions: {
      s4: { input: 5000, output: 3000, cacheRead: 0, agents: { main: { models: { k3: { output: 3000 } } } } }
    }
  });
  setupContentGlobals(storage.local);
  const { initSession, startSession, refreshSessionSeedFromScan } = await import('../src/content/session.js');
  const { panel, resetMetrics } = await import('../src/content/panel-state.js');
  const { metrics } = panel;

  const connStub = {
    disconnect() {}, connect() {}, clearToolStatus() {}, resetCursors() {}, advanceCursors() {}, setAgentWorkStatus() {}
  };
  initSession({ isDisposed: () => false, conn: connStub });
  resetMetrics();
  await startSession('s4');
  panel.petTurnActive = false;

  // 基线：无变化时应应用 seed（验证测试确实能触发覆盖）
  metrics.inputTokens = 10;
  metrics.outputTokens = 10;
  await refreshSessionSeedFromScan();
  assert.equal(metrics.inputTokens, 5000, '无并发变化时 seed 正常应用');

  // 场景 1：await 期间新实时 token +500
  metrics.inputTokens = 100;
  metrics.outputTokens = 50;
  metrics.cacheReadTokens = 0;
  metrics.cacheCreationTokens = 0;
  let releaseGet;
  const gate = new Promise((resolve) => { releaseGet = resolve; });
  storage.local.get = async (keys) => {
    await gate;
    return { kimiCliUsageSessions: storage.data.get('kimiCliUsageSessions') };
  };
  const pending = refreshSessionSeedFromScan();
  await new Promise((r) => setTimeout(r, 10));
  metrics.inputTokens += 500; // 模拟期间到达实时 step
  metrics.outputTokens += 20;
  releaseGet();
  await pending;
  assert.equal(metrics.inputTokens, 600, 'await 期间新增的 input token 不得被旧 seed 覆盖');
  assert.equal(metrics.outputTokens, 70, 'await 期间新增的 output token 不得被旧 seed 覆盖');

  // 场景 2：await 期间变成 petTurnActive=true
  metrics.inputTokens = 111;
  storage.local.get = async () => {
    await new Promise((r) => setTimeout(r, 20));
    return { kimiCliUsageSessions: storage.data.get('kimiCliUsageSessions') };
  };
  const pending2 = refreshSessionSeedFromScan();
  await new Promise((r) => setTimeout(r, 5));
  panel.petTurnActive = true;
  await pending2;
  assert.equal(metrics.inputTokens, 111, 'await 期间进入忙碌不得应用空闲 seed');
  panel.petTurnActive = false;
});

test('2b: 原生（非 kcmTranscript）turn.step.timing 在 live 与 replay 分支均回填且不双算 token', async (t) => {
  const { conn, panel } = await createWsSession(t);
  panel.metrics.inputTokens = 500;
  panel.metrics.outputTokens = 200;
  conn.connect();
  const ws = FakeWebSocket.instances.at(-1);
  ws.open();
  ws.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 1 } });
  const hello = ws.sent.find((f) => f.type === 'client_hello');
  ws.message({ type: 'ack', session_id: 's1', id: hello.id, code: 0 });
  ws.message({
    type: 'turn.step.completed', session_id: 's1', seq: 20,
    payload: { stepId: 'live-s1', turnId: 't1', usage: { inputOther: 300, output: 150 } }
  });
  assert.equal(panel.sessionSamples.length, 1);
  assert.equal(panel.sessionSamples[0].speed, null);
  ws.message({
    type: 'turn.step.timing', session_id: 's1',
    payload: { stepId: 'live-s1', turnId: 't1', llmStreamDurationMs: 3000, llmFirstTokenLatencyMs: 300 }
  });
  assert.equal(panel.sessionSamples[0].speed, 50);
  assert.equal(panel.sessionSamples[0].ttft, 300);

  // replay 分支（forceReplay）：样本已存在时只回填计时
  ws.message({
    type: 'turn.step.timing', session_id: 's1', kcmForceReplay: true,
    payload: { stepId: 'live-s1', turnId: 't1', llmStreamDurationMs: 1000, llmFirstTokenLatencyMs: 120 }
  });
  assert.equal(panel.sessionSamples.length, 1);
  assert.equal(panel.sessionSamples[0].speed, 150);
  assert.equal(panel.sessionSamples[0].ttft, 120);
  assert.equal(panel.metrics.outputTokens, 350);
  assert.equal(panel.metrics.inputTokens, 800);
});

test('审计：首次读取全部失败时回退目录', async (t) => {
  const vs = createVirtualServer();
  const now = Date.now();
  vs.files.set(SESSIONS_DIR + '/wd_1/session_1/agents/main/wire.jsonl',
    { bytes: usageRecord(now, 800, 200), mtime: now });
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = vs.fetchImpl;
  const { mod, storage } = await loadBg(t);
  await createServerHandleOrigin(mod);
  await putDirectoryHandle(makeLocalDirHandle(Uint8Array.from(usageRecord(now, 10, 32))));
  vs.state.failGetFile = true;
  const result = await mod.refreshCliUsage({ force: true });
  assert.equal(result.ok, true);
  assert.equal(storage.data.get('kimiCliUsageState').sourceKey, 'handle');
});
