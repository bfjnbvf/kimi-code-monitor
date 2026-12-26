import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createIncrementalUsageScanner } from '../src/panel-app/incremental-usage.js';
import { usageDayKey, usageHourKey } from '../src/metrics.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ORIGIN = 'http://127.0.0.1:63254';
const HOME = '/fake/.kimi-code';
const NOW = Date.now();
const TODAY = usageDayKey(new Date(NOW));
const NOW_HOUR = usageHourKey(new Date(NOW));
const OLD_HOUR = usageHourKey(new Date(NOW - 5 * 3600_000));
const TOKEN_A = 'round4-token-A';
const TOKEN_B = 'round4-token-B';

globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

function usageLine(inputOther, output = 10, time = NOW) {
  return JSON.stringify({
    type: 'usage.record',
    model: 'k3',
    usage: { inputOther, output, inputCacheRead: 0, inputCacheCreation: 0 },
    usageScope: 'turn',
    time
  }) + '\n';
}

function createFakeKap({ token = TOKEN_A } = {}) {
  const files = new Map();
  const dirs = new Set([HOME, `${HOME}/sessions`]);
  const state = {
    token,
    metaHttpStatus: 0,
    rootBrowseError: 0,
    rootBusinessCode: 0,
    wsBrowseErrors: new Map(),
    agentsBrowseErrors: new Map(),
    headErrors: new Map(),
    rangeErrors: new Map(),
    tailRangeFromErrors: new Map()
  };

  function addParents(absPath) {
    const parts = absPath.split('/');
    parts.pop();
    for (let i = 1; i <= parts.length; i += 1) {
      const p = parts.slice(0, i).join('/');
      if (p) dirs.add(p);
    }
  }

  function putFile(absPath, content, mtime = NOW) {
    const prev = files.get(absPath);
    files.set(absPath, { bytes: Buffer.from(content, 'utf8'), mtime: prev ? Math.max(prev.mtime, mtime) : mtime });
    addParents(absPath);
  }

  function appendFile(absPath, text, mtime = NOW) {
    const prev = files.get(absPath);
    const bytes = prev ? Buffer.concat([prev.bytes, Buffer.from(text, 'utf8')]) : Buffer.from(text, 'utf8');
    files.set(absPath, { bytes, mtime: (prev?.mtime || NOW) + (mtime === NOW ? 1_000 : mtime - NOW || 1_000) });
    addParents(absPath);
  }

  function putWire(ws, sid, content, agent = 'main', mtime = NOW) {
    const p = `${HOME}/sessions/${ws}/${sid}/agents/${agent}/wire.jsonl`;
    putFile(p, content, mtime);
    return p;
  }

  function mkdir(rel) {
    dirs.add(`${HOME}/${rel}`);
  }

  function removeTree(prefix) {
    for (const k of [...files.keys()]) if (k === prefix || k.startsWith(`${prefix}/`)) files.delete(k);
    for (const d of [...dirs]) if (d === prefix || d.startsWith(`${prefix}/`)) dirs.delete(d);
  }

  function moveTree(oldPrefix, newPrefix) {
    const movedFiles = [];
    for (const [k, v] of [...files.entries()]) {
      if (k === oldPrefix || k.startsWith(`${oldPrefix}/`)) {
        files.delete(k);
        movedFiles.push([newPrefix + k.slice(oldPrefix.length), v]);
      }
    }
    for (const [k, v] of movedFiles) {
      files.set(k, v);
      addParents(k);
    }
    for (const d of [...dirs]) {
      if (d === oldPrefix || d.startsWith(`${oldPrefix}/`)) dirs.delete(d);
    }
  }

  function jsonResponse(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  }

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const pathname = url.pathname;
    const auth = init.headers?.Authorization || '';
    const authed = auth === `Bearer ${state.token}`;

    if (pathname === '/api/v1/meta') {
      if (state.metaHttpStatus) return new Response('meta error', { status: state.metaHttpStatus });
      if (!authed) return jsonResponse({ code: 40101, msg: 'unauthorized' }, 401);
      return jsonResponse({ code: 0, data: { home_dir: HOME } });
    }
    if (pathname === '/api/v1/fs:home') {
      if (!authed) return jsonResponse({ code: 40301, msg: 'forbidden' }, 403);
      return jsonResponse({ code: 0, data: { home: HOME } });
    }
    if (pathname === '/api/v1/fs:browse') {
      const dir = url.searchParams.get('path') || '';
      const isRoot = dir === `${HOME}/sessions`;
      if (!authed) return jsonResponse({ code: 40101, msg: 'unauthorized' }, 401);
      if (isRoot && state.rootBusinessCode) return jsonResponse({ code: state.rootBusinessCode, msg: 'biz auth' });
      if (isRoot && state.rootBrowseError) return new Response('root browse failed', { status: state.rootBrowseError });
      const rel = dir.startsWith(`${HOME}/sessions/`) ? dir.slice(`${HOME}/sessions/`.length) : dir;
      if (state.wsBrowseErrors.has(rel)) return new Response('ws browse failed', { status: state.wsBrowseErrors.get(rel) });
      for (const [key, code] of state.agentsBrowseErrors) {
        if (dir.endsWith(`/${key}`) || rel === key) {
          return new Response('agents browse failed', { status: code });
        }
      }
      if (!dirs.has(dir)) return jsonResponse({ code: 40409, msg: 'not found' }, 404);
      const prefix = `${dir}/`;
      const children = new Map();
      for (const d of dirs) {
        if (d === dir || !d.startsWith(prefix)) continue;
        const rest = d.slice(prefix.length);
        if (!rest || rest.includes('/')) continue;
        children.set(rest, { name: rest, path: `${prefix}${rest}`, is_dir: true });
      }
      return jsonResponse({ code: 0, data: { path: dir, entries: [...children.values()] } });
    }
    if (pathname === '/api/v1/fs:content') {
      const p = url.searchParams.get('path') || '';
      if (state.headErrors.has(p) && init.method === 'HEAD') {
        return new Response('head error', { status: state.headErrors.get(p) });
      }
      if (!authed) return new Response('unauthorized', { status: 401 });
      const rec = files.get(p);
      if (!rec) return new Response('not found', { status: 404 });
      if (init.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'content-length': String(rec.bytes.byteLength),
            'last-modified': new Date(rec.mtime).toUTCString()
          }
        });
      }
      if (state.rangeErrors.has(p)) return new Response('range error', { status: state.rangeErrors.get(p) });
      const m = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range || '');
      if (m) {
        const start = Number(m[1]);
        if (state.tailRangeFromErrors.has(p) && start >= state.tailRangeFromErrors.get(p) && start > 0) {
          return new Response('tail range failed', { status: state.tailRangeFromErrors.get(p) });
        }
        const slice = rec.bytes.subarray(start, Number(m[2]) + 1);
        return new Response(slice, { status: 206, headers: { 'content-length': String(slice.byteLength) } });
      }
      return new Response(rec.bytes, { status: 200 });
    }
    return new Response('unexpected', { status: 404 });
  };

  return { files, dirs, state, putFile, appendFile, putWire, mkdir, removeTree, moveTree, fetchImpl };
}

const bridgeBundle = await build({
  stdin: {
    contents: `
      export * as bridge from './src/panel-app/bridge.js';
      export { panel } from './src/content/panel-state.js';
      export { initRender } from './src/content/render.js';
      export { resetAccumulatedCache } from './src/panel-app/accumulate.js';
    `,
    resolveDir: ROOT,
    loader: 'js'
  },
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'browser'
});
let runtimeSeq = 0;

async function createBridgeRuntime(t) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    location: globalThis.location,
    chrome: globalThis.chrome,
    kcm: globalThis.__kcm,
    scannerActive: globalThis.__kcmUsageScannerActive,
    debug: globalThis.__kcmDebug
  };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.location = dom.window.location;
  globalThis.chrome = {
    runtime: { getURL: (v) => v },
    storage: { local: { async get() { return {}; }, async set() {} } }
  };
  delete globalThis.__kcmUsageScannerActive;
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(bridgeBundle.outputFiles[0].text).toString('base64')}#r4-${++runtimeSeq}`
  );
  mod.resetAccumulatedCache();
  mod.initRender({ isDisposed: () => false });
  mod.bridge.installBridge();
  mod.bridge.markBridgeReady();
  t.after(() => {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.localStorage = prev.localStorage;
    globalThis.location = prev.location;
    globalThis.chrome = prev.chrome;
    if (prev.kcm === undefined) delete globalThis.__kcm;
    else globalThis.__kcm = prev.kcm;
    if (prev.scannerActive === undefined) delete globalThis.__kcmUsageScannerActive;
    else globalThis.__kcmUsageScannerActive = prev.scannerActive;
    globalThis.__kcmDebug = prev.debug;
    dom.window.close();
  });
  return { mod, panel: mod.panel, push: (msg) => globalThis.__kcm.push(msg) };
}

function legacyUsageDaily(input, extra = {}) {
  return {
    v: 1,
    type: 'usageDaily',
    daily: { [TODAY]: { input, output: 10, cacheRead: 0 } },
    hourly: { [OLD_HOUR]: { input, output: 10, cacheRead: 0 } },
    sessions: {},
    secondaryModel: 'legacy-model',
    connected: true,
    ...extra
  };
}

function wireEnv(endToEnd = false) {
  const env = createFakeKap();
  const results = [];
  const states = [];
  let saved = null;
  let currentToken = env.state.token;
  return {
    env,
    results,
    states,
    getSaved: () => saved,
    setToken: (tok) => { currentToken = tok; },
    create(t, bridgeRt) {
      const scanner = createIncrementalUsageScanner({
        kapOrigin: () => ORIGIN,
        fetchImpl: env.fetchImpl,
        getToken: () => currentToken || env.state.token,
        getFocusedSid: () => '',
        isHidden: () => false,
        loadIndex: async () => saved,
        saveIndex: async (idx) => { saved = structuredClone(idx); },
        onResult: (r) => {
          results.push(r);
          if (bridgeRt) {
            bridgeRt.push({
              v: 1, type: 'usageDaily', source: 'incremental',
              daily: r.daily, hourly: r.hourly, sessions: r.sessions,
              secondaryModel: r.secondaryModel, connected: true
            });
          }
        },
        onState: (s) => {
          states.push(s);
          if (bridgeRt) {
            bridgeRt.push({
              v: 1, type: 'usageScannerState', status: s.status,
              detail: s.detail || '', partial: s.partial === true
            });
          }
        },
        minScanGapMs: 0,
        turnDelayMs: 10,
        coldBatchSize: 20
      });
      t.after(() => scanner.dispose());
      return scanner;
    },
    refresh: (scanner, opts = { quick: false }) => scanner.refreshNow({ force: true, ...opts })
  };
}

test('P1-A：孤儿会话目录无 agents（browse 404）不 degraded、多轮持续 ok 自愈，补建 agents 后能被发现', async (t) => {
  const h = wireEnv();
  const wireOk = h.env.putWire('ws_a', 'session_ok', usageLine(2_000));
  const scanner = h.create(t);
  await h.refresh(scanner);
  assert.equal(h.results.at(-1).daily[TODAY].input, 2_000);
  assert.equal(h.states.at(-1).status, 'ok');

  // 崩溃残留 / 手工 mkdir 的孤儿会话目录：存在 session_orphan，但没有 agents 子目录
  h.env.mkdir('sessions/ws_a/session_orphan');
  const beforeResults = h.results.length;
  for (let i = 0; i < 5; i += 1) {
    await h.refresh(scanner, { quick: false });
    assert.equal(h.states.at(-1).status, 'ok', `第 ${i + 1} 轮孤儿目录不报 degraded`);
    assert.equal(h.states.at(-1).agentsBrowseFailures, undefined);
    assert.equal(h.results.at(-1).daily[TODAY].input, 2_000);
  }
  assert.equal(h.results.length - beforeResults, 5, '每轮都正常产出结果');

  // 孤儿会话随后真正写入了 agents/main/wire.jsonl：下一轮自动纳入索引（未被永久跳过）
  const orphanWire = h.env.putWire('ws_a', 'session_orphan', usageLine(300), 'main', NOW + 10_000);
  await h.refresh(scanner, { quick: true });
  assert.equal(h.states.at(-1).status, 'ok');
  assert.equal(h.results.at(-1).daily[TODAY].input, 2_300);
  assert.ok(h.getSaved().files[`ws_a/session_orphan/agents/main/wire.jsonl`]);
  assert.ok(wireOk && orphanWire);
});

test('P1-B-a：单活跃 wire 持续 HEAD 500 不阻断健康文件增量且永不回退 legacy；恢复后坏文件补齐增量', async (t) => {
  const rt = await createBridgeRuntime(t);
  const h = wireEnv(true);
  const goodWire = h.env.putWire('ws_a', 'session_good', usageLine(2_000), 'main');
  const badWire = h.env.putWire('ws_b', 'session_bad', usageLine(3_000), 'main');
  rt.push(legacyUsageDaily(777));
  const scanner = h.create(t, rt);

  await h.refresh(scanner);
  assert.equal(globalThis.__kcmUsageScannerActive, true);
  assert.equal(rt.panel.usageDailyCache[TODAY].input, 5_000);

  // good 追加 500（真值 5500），bad 追加 700 但 HEAD 持续 500
  h.env.state.headErrors.set(badWire, 500);
  h.env.appendFile(goodWire, usageLine(500));
  h.env.appendFile(badWire, usageLine(700));
  for (let round = 0; round < 6; round += 1) {
    h.env.appendFile(goodWire, usageLine(100));
    await h.refresh(scanner, { quick: true });
    assert.equal(globalThis.__kcmUsageScannerActive, true, `第 ${round + 1} 轮 HEAD 500 未触发 bridge 回退`);
    assert.equal(rt.panel.usageDailyCache[TODAY].input, 5_500 + 100 * (round + 1), '好文件增量逐轮累加，坏文件保留上次 3000 桶');
    assert.equal(h.states.at(-1).status, 'degraded');
    assert.equal(h.states.at(-1).partial, true);
  }

  // 期间 loader 静态快照轮询仍不覆盖接管中的图表；坏文件恢复后一次性补齐漏掉的 700
  rt.push(legacyUsageDaily(777));
  assert.equal(rt.panel.usageDailyCache[TODAY].input, 6_100);
  h.env.state.headErrors.delete(badWire);
  await h.refresh(scanner, { quick: true });
  assert.equal(h.states.at(-1).status, 'ok');
  assert.equal(rt.panel.usageDailyCache[TODAY].input, 6_100 + 700, '坏文件恢复后从旧 offset 补齐 700，无双算无遗漏');
});

test('P1-B-a：单文件 HEAD 403/401 不升级为全局 auth，不回退 legacy，也不覆盖好文件更新', async (t) => {
  const rt = await createBridgeRuntime(t);
  const h = wireEnv(true);
  const goodWire = h.env.putWire('ws_a', 'session_good', usageLine(1_000), 'main');
  const forbiddenWire = h.env.putWire('ws_a', 'session_forbidden', usageLine(4_000), 'main');
  const scanner = h.create(t, rt);

  await h.refresh(scanner);
  assert.equal(rt.panel.usageDailyCache[TODAY].input, 5_000);

  for (const code of [403, 401]) {
    h.env.state.headErrors.set(forbiddenWire, code);
    h.env.appendFile(goodWire, usageLine(250));
    await h.refresh(scanner, { quick: true });
    assert.notEqual(h.states.at(-1).status, 'auth', `单文件 HEAD ${code} 绝不报全局 auth`);
    assert.equal(h.states.at(-1).status, 'degraded');
    assert.equal(h.states.at(-1).partial, true);
    assert.equal(globalThis.__kcmUsageScannerActive, true);
    assert.equal(rt.panel.usageDailyCache[TODAY].input, 5_000 + (code === 403 ? 250 : 500));
  }
  assert.equal(h.states.filter((s) => s.status === 'auth').length, 0);
});

test('P1-B-b：scanFile Range 中途失败保留旧桶与旧 offset，下轮恢复后补齐全部字节且不双算', async (t) => {
  const env = createFakeKap();
  const wireA = env.putWire('ws_a', 'session_a', usageLine(1_000));
  const wireB = env.putWire('ws_a', 'session_b', usageLine(2_000));
  const results = [];
  const states = [];
  let saved = null;
  const scanner = createIncrementalUsageScanner({
    kapOrigin: () => ORIGIN,
    fetchImpl: env.fetchImpl,
    getToken: () => env.state.token,
    loadIndex: async () => saved,
    saveIndex: async (idx) => { saved = structuredClone(idx); },
    onResult: (r) => results.push(r),
    onState: (s) => states.push(s),
    minScanGapMs: 0,
    coldBatchSize: 10
  });
  t.after(() => scanner.dispose());

  await scanner.refreshNow({ quick: false, force: true });
  assert.equal(results.at(-1).daily[TODAY].input, 3_000);
  const oldOffset = saved.files['ws_a/session_a/agents/main/wire.jsonl'].offset;

  // 头部哈希 slice(0, ...) 可过，追加段 Range（start >= oldOffset）返回 500 → scanFile 中途抛错
  env.state.tailRangeFromErrors.set(wireA, oldOffset);
  env.appendFile(wireA, usageLine(400));
  env.appendFile(wireB, usageLine(600));
  await scanner.refreshNow({ quick: true, force: true });
  assert.equal(states.at(-1).status, 'degraded');
  assert.equal(states.at(-1).partial, true);
  assert.equal(results.at(-1).daily[TODAY].input, 3_600, '读取中途失败的文件保留旧桶 1000，健康文件 +600 到账');
  assert.equal(saved.files['ws_a/session_a/agents/main/wire.jsonl'].offset, oldOffset, '旧 offset 完全未推进');

  // 继续追加 200，再恢复 Range：必须从旧 offset 续扫 400+200=600 的全部完整行
  env.appendFile(wireA, usageLine(200));
  env.state.tailRangeFromErrors.delete(wireA);
  await scanner.refreshNow({ quick: true, force: true });
  assert.equal(states.at(-1).status, 'ok');
  assert.equal(results.at(-1).daily[TODAY].input, 4_200, '恢复后 1000+400+200 完整补齐且未重复计算旧 1000');
});

test('P1-B-c：首轮 workspace browse 500 不推残缺值覆盖完整静态快照，下轮恢复后正常首轮接管；后续轮失败保留旧桶', async (t) => {
  const rt = await createBridgeRuntime(t);
  const env = createFakeKap();
  const wireKeep = env.putWire('ws_ok', 'session_ok', usageLine(1_200));
  env.putWire('ws_flaky', 'session_flaky', usageLine(8_000));
  env.state.wsBrowseErrors.set('ws_flaky', 500);
  rt.push(legacyUsageDaily(9_999_999));

  const results = [];
  const states = [];
  let saved = null;
  const scanner = createIncrementalUsageScanner({
    kapOrigin: () => ORIGIN,
    fetchImpl: env.fetchImpl,
    getToken: () => env.state.token,
    loadIndex: async () => saved,
    saveIndex: async (idx) => { saved = structuredClone(idx); },
    onResult: (r) => {
      results.push(r);
      rt.push({
        v: 1, type: 'usageDaily', source: 'incremental',
        daily: r.daily, hourly: r.hourly, sessions: r.sessions, connected: true
      });
    },
    onState: (s) => {
      states.push(s);
      rt.push({ v: 1, type: 'usageScannerState', status: s.status, detail: s.detail || '', partial: s.partial === true });
    },
    minScanGapMs: 0,
    coldBatchSize: 10
  });
  t.after(() => scanner.dispose());

  for (let i = 0; i < 4; i += 1) {
    await scanner.refreshNow({ quick: false, force: true });
    assert.equal(results.length, 0, `第 ${i + 1} 轮首轮缺 workspace 不推残缺值`);
    assert.equal(states.at(-1).status, 'degraded');
    assert.equal(states.at(-1).partial, false);
    assert.equal(globalThis.__kcmUsageScannerActive !== true, true, 'bridge 保持静态快照接管与 loader 轮询');
    assert.equal(rt.panel.usageDailyCache[TODAY].input, 9_999_999, '完整静态快照未被缺 workspace 的值覆盖');
  }

  // 首轮失败后恢复（走 quick:true 也因 sessionDiscoveryDirty 自动重做 discovery）→ 完整首轮接管
  env.state.wsBrowseErrors.clear();
  await scanner.refreshNow({ quick: true, force: true });
  assert.equal(results.length, 1);
  assert.equal(states.at(-1).status, 'ok');
  assert.equal(globalThis.__kcmUsageScannerActive, true);
  assert.equal(rt.panel.usageDailyCache[TODAY].input, 9_200);

  // 后续轮 ws_flaky 再失败：保留其旧桶 8000，健康 ws_ok 追加 300 → 9500 正常推送，bridge 不回退
  env.state.wsBrowseErrors.set('ws_flaky', 500);
  env.appendFile(wireKeep, usageLine(300));
  for (let i = 0; i < 4; i += 1) {
    await scanner.refreshNow({ quick: false, force: true });
    assert.equal(rt.panel.usageDailyCache[TODAY].input, 9_500);
    assert.equal(globalThis.__kcmUsageScannerActive, true, '后续轮局部 workspace 失败有产出不回退');
  }
  assert.equal(states.at(-1).status, 'degraded');
  assert.equal(states.at(-1).partial, true);
});

test('P2：整个 workspace 目录删除后旧 key 清理；目录改名后只算一份不双算', async (t) => {
  const env = createFakeKap();
  env.putWire('ws_keep', 'session_keep', usageLine(100, 5));
  env.putWire('ws_gone', 'session_gone', usageLine(900, 9));
  const results = [];
  const states = [];
  let saved = null;
  const scanner = createIncrementalUsageScanner({
    kapOrigin: () => ORIGIN,
    fetchImpl: env.fetchImpl,
    getToken: () => env.state.token,
    loadIndex: async () => saved,
    saveIndex: async (idx) => { saved = structuredClone(idx); },
    onResult: (r) => results.push(r),
    onState: (s) => states.push(s),
    minScanGapMs: 0,
    coldBatchSize: 10
  });
  t.after(() => scanner.dispose());

  await scanner.refreshNow({ quick: false, force: true });
  assert.equal(results.at(-1).daily[TODAY].input, 1_000);

  // 1) 整个 ws_gone 目录消失（根列表中不再出现）→ daily=100 且 ok，索引 key 清除
  env.removeTree(`${HOME}/sessions/ws_gone`);
  await scanner.refreshNow({ quick: false, force: true });
  assert.equal(states.at(-1).status, 'ok');
  assert.equal(results.at(-1).daily[TODAY].input, 100);
  assert.equal(results.at(-1).sessions.session_gone, undefined);
  assert.ok(Object.keys(saved.files).every((k) => k.startsWith('ws_keep/')), 'ws_gone 旧 key 全部清理');

  // 2) 整目录改名 ws_keep → ws_renamed → 只算一份 100 不双算，旧 ws_keep key 清除
  env.moveTree(`${HOME}/sessions/ws_keep`, `${HOME}/sessions/ws_renamed`);
  await scanner.refreshNow({ quick: false, force: true });
  assert.equal(states.at(-1).status, 'ok');
  assert.equal(results.at(-1).daily[TODAY].input, 100);
  assert.equal(results.at(-1).daily[TODAY].output, 5);
  assert.deepEqual(Object.keys(saved.files), ['ws_renamed/session_keep/agents/main/wire.jsonl']);

  // 3) 仍在根列表但 browse 失败的 ws 保留旧 key 不被误删
  env.state.wsBrowseErrors.set('ws_renamed', 500);
  await scanner.refreshNow({ quick: false, force: true });
  assert.equal(results.at(-1).daily[TODAY].input, 100);
  assert.deepEqual(Object.keys(saved.files), ['ws_renamed/session_keep/agents/main/wire.jsonl']);
});

test('bridge 回退 hourly 保护：全局 auth 回退 daily 底数但保留扫描器最近 hourly，恢复 loader 轮询', async (t) => {
  const rt = await createBridgeRuntime(t);
  const scannerHourly = { [NOW_HOUR]: { input: 66_000, output: 6, cacheRead: 0 } };
  rt.push(legacyUsageDaily(5_000));
  rt.push({
    v: 1, type: 'usageDaily', source: 'incremental',
    daily: { [TODAY]: { input: 66_000, output: 6, cacheRead: 0 } },
    hourly: scannerHourly, sessions: {}, connected: true
  });
  assert.equal(rt.panel.usageHourlyCache[NOW_HOUR].input, 66_000);

  rt.push({ v: 1, type: 'usageScannerState', status: 'auth', detail: 'HTTP 401' });
  assert.equal(globalThis.__kcmUsageScannerActive, false);
  assert.equal(rt.panel.usageDailyCache[TODAY].input, 5_000);
  assert.equal(rt.panel.usageHourlyCache[NOW_HOUR]?.input, 66_000, '回退不被陈旧快照 hourly 覆盖掉最新小时桶');
  assert.equal(rt.panel.usageHourlyCache[OLD_HOUR], undefined);
});

test('端到端：根 sessions browse 401 与 /meta 401 全局 token 失效 → 一次 auth 回退 legacy 恢复 loader 轮询，换有效 token 后重新接管', async (t) => {
  for (const failureKind of ['root-browse-401', 'meta-401']) {
    const rt = await createBridgeRuntime(t);
    const env = createFakeKap({ token: TOKEN_A });
    env.putWire('ws_a', 'session_a', usageLine(123_456));
    rt.push(legacyUsageDaily(777));
    const states = [];
    let currentToken = TOKEN_A;
    const makeOneScanner = () => {
      const s = createIncrementalUsageScanner({
        kapOrigin: () => ORIGIN,
        fetchImpl: env.fetchImpl,
        getToken: () => currentToken,
        loadIndex: async () => null,
        saveIndex: async () => {},
        onResult: (r) => rt.push({
          v: 1, type: 'usageDaily', source: 'incremental',
          daily: r.daily, hourly: r.hourly, sessions: r.sessions,
          secondaryModel: r.secondaryModel, connected: true
        }),
        onState: (s2) => {
          states.push(s2.status);
          rt.push({ v: 1, type: 'usageScannerState', status: s2.status, detail: s2.detail || '', partial: s2.partial === true });
        },
        minScanGapMs: 0
      });
      t.after(() => s.dispose());
      return s;
    };
    let scanner = makeOneScanner();

    await scanner.refreshNow({ quick: false, force: true });
    assert.equal(globalThis.__kcmUsageScannerActive, true);
    assert.equal(rt.panel.usageDailyCache[TODAY].input, 123_456);

    // 客户端 token 过期，服务端仍要求 TOKEN_A
    currentToken = 'expired-token';
    if (failureKind === 'root-browse-401') {
      // homeDir 已有缓存时仍靠根 sessions browse 401 识别全局失效
      await scanner.refreshNow({ quick: false, force: true });
    } else {
      // /meta 401：用全新实例确保先走 ensureHomeDir 的 /meta 请求
      scanner.dispose();
      scanner = makeOneScanner();
      await scanner.refreshNow({ quick: false, force: true });
    }

    assert.equal(states.at(-1), 'auth', `${failureKind} 必须报 auth`);
    assert.equal(globalThis.__kcmUsageScannerActive, false, '回退后 __kcmUsageScannerActive=false');
    assert.equal(globalThis.__kcmUsageScannerActive !== true, true, 'loader.js shouldPoll 条件恢复 true（loader 轮询恢复）');
    assert.equal(rt.panel.usageDailyCache[TODAY].input, 777, '回退到 legacy 静态快照底数');

    rt.push(legacyUsageDaily(888));
    assert.equal(rt.panel.usageDailyCache[TODAY].input, 888, 'loader 后续快照推送正常生效');

    // 换有效 token（服务端轮换到 TOKEN_B）→ 原扫描器实例下一轮自动恢复接管
    currentToken = TOKEN_B;
    env.state.token = TOKEN_B;
    await scanner.refreshNow({ quick: true, force: true });
    assert.equal(states.at(-1), 'ok', '换有效 token 后下一轮恢复 ok');
    assert.equal(globalThis.__kcmUsageScannerActive, true, '扫描器重新接管图表');
    assert.equal(rt.panel.usageDailyCache[TODAY].input, 123_456);
  }
});
