import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createIncrementalUsageScanner } from '../src/panel-app/incremental-usage.js';
import { usageDayKey } from '../src/metrics.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ORIGIN = 'http://127.0.0.1:63253';
const HOME = '/fake/.kimi-code';
const NOW = Date.now();
const TODAY = usageDayKey(new Date(NOW));
const TOKEN_A = 'round2-valid-token-A';
const TOKEN_B = 'round2-valid-token-B';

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
    wsBrowseErrors: new Map(),
    agentsBrowseErrors: new Map(),
    headErrors: new Map(),
    rangeErrors: new Map(),
    businessBrowseCodes: new Map(),
    metaBusinessCode: 0,
    beforeFetch: null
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
    files.set(absPath, { bytes: Buffer.from(content, 'utf8'), mtime });
    addParents(absPath);
  }

  function putWire(ws, sid, content, agent = 'main', mtime = NOW) {
    const p = `${HOME}/sessions/${ws}/${sid}/agents/${agent}/wire.jsonl`;
    putFile(p, content, mtime);
    return p;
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
    for (const d of [...new Set([...movedFiles.map(([k]) => k)])].flatMap((k) => {
      const out = [];
      const parts = k.split('/');
      parts.pop();
      for (let i = 1; i <= parts.length; i += 1) out.push(parts.slice(0, i).join('/'));
      return out;
    })) {
      if (d) dirs.add(d);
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
    if (state.beforeFetch) await state.beforeFetch(url, init);
    const auth = init.headers?.Authorization || '';
    const authed = auth === `Bearer ${state.token}`;

    if (pathname === '/api/v1/meta') {
      if (state.metaBusinessCode) return jsonResponse({ code: state.metaBusinessCode, msg: 'biz auth' });
      if (!authed) return jsonResponse({ code: 40101, msg: 'unauthorized' }, 401);
      return jsonResponse({ code: 0, data: { home_dir: HOME } });
    }
    if (pathname === '/api/v1/fs:home') {
      if (!authed) return jsonResponse({ code: 40301, msg: 'forbidden' }, 403);
      return jsonResponse({ code: 0, data: { home: HOME } });
    }
    if (pathname === '/api/v1/fs:browse') {
      const dir = url.searchParams.get('path') || '';
      const rel = dir.startsWith(`${HOME}/sessions/`) ? dir.slice(`${HOME}/sessions/`.length) : dir;
      if (!authed) return jsonResponse({ code: 40101, msg: 'unauthorized' }, 401);
      if (state.businessBrowseCodes.has(rel)) {
        return jsonResponse({ code: state.businessBrowseCodes.get(rel), msg: 'biz auth' });
      }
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
      if (state.headErrors.has(p)) {
        const errStatus = state.headErrors.get(p);
        return new Response('head error', { status: errStatus });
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
        const slice = rec.bytes.subarray(Number(m[1]), Number(m[2]) + 1);
        return new Response(slice, { status: 206, headers: { 'content-length': String(slice.byteLength) } });
      }
      return new Response(rec.bytes, { status: 200 });
    }
    return new Response('unexpected', { status: 404 });
  };

  return { files, dirs, state, putFile, putWire, removeTree, moveTree, fetchImpl };
}

function makeScanner(env, extra = {}) {
  const results = [];
  const states = [];
  let saved = extra.savedIndex || null;
  const scanner = createIncrementalUsageScanner({
    kapOrigin: () => ORIGIN,
    fetchImpl: env.fetchImpl,
    getToken: extra.getToken || (() => env.state.token),
    getFocusedSid: () => extra.focusedSid || '',
    isHidden: () => false,
    loadIndex: async () => saved,
    saveIndex: async (idx) => { saved = structuredClone(idx); },
    onResult: (r) => results.push(r),
    onState: (s) => states.push(s),
    minScanGapMs: 10_000,
    turnDelayMs: 20,
    coldBatchSize: 12,
    ...extra.options
  });
  return {
    scanner,
    results,
    states,
    getSaved: () => saved,
    refresh: (opts = { quick: true }) => scanner.refreshNow(opts)
  };
}

async function waitFor(condition, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 10));
  }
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
let bridgeRuntimeSeq = 0;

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
    `data:text/javascript;base64,${Buffer.from(bridgeBundle.outputFiles[0].text).toString('base64')}#r2-${++bridgeRuntimeSeq}`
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
  return {
    mod,
    panel: mod.panel,
    push: (msg) => globalThis.__kcm.push(msg)
  };
}

function legacyUsageDaily(input, extra = {}) {
  return {
    v: 1,
    type: 'usageDaily',
    daily: { [TODAY]: { input, output: 10, cacheRead: 0 } },
    hourly: { [`${TODAY}T10`]: { input, output: 10, cacheRead: 0 } },
    sessions: {},
    secondaryModel: 'legacy-model',
    connected: true,
    ...extra
  };
}

test('bridge 状态机：partial degraded 不回退，连续 3 次无产出 degraded/error 或全局 auth 回退，干净结果重新接管', async (t) => {
  const { panel, push } = await createBridgeRuntime(t);
  push(legacyUsageDaily(5_000));
  assert.equal(panel.usageDailyCache[TODAY].input, 5_000);
  assert.notEqual(globalThis.__kcmUsageScannerActive, true);

  push(legacyUsageDaily(9_999_999, { hourly: { [`${TODAY}T09`]: { input: 9_999_999, output: 1, cacheRead: 0 } } }));
  push({ v: 1, type: 'usageDaily', source: 'incremental', ...legacyUsageDaily(1_000_100), connected: true });
  assert.equal(globalThis.__kcmUsageScannerActive, true);
  assert.equal(panel.usageDailyCache[TODAY].input, 1_000_100);
  const scannerHourlyInput = panel.usageHourlyCache[`${TODAY}T10`].input;

  // 接管期间静态快照仍记录为回退底数，但不覆盖当前图表
  push(legacyUsageDaily(7_000, { secondaryModel: 'fallback-model' }));
  assert.equal(panel.usageDailyCache[TODAY].input, 1_000_100);
  assert.equal(globalThis.__kcmUsageScannerActive, true);

  push({ v: 1, type: 'usageScannerState', status: 'degraded', detail: '首轮缺工作区' });
  assert.equal(globalThis.__kcmUsageScannerActive, true, '单次无产出 degraded 不立刻放弃增量接管');

  // partial:true 的 degraded 表示该轮已推送合并结果，收到后不计入失败连击
  push({ v: 1, type: 'usageScannerState', status: 'degraded', partial: true, detail: 'HEAD失败1' });
  push({ v: 1, type: 'usageScannerState', status: 'degraded', detail: '无产出1' });
  push({ v: 1, type: 'usageScannerState', status: 'degraded', detail: '无产出2' });
  assert.equal(globalThis.__kcmUsageScannerActive, true, '2 次无产出 degraded 仍保持接管');
  assert.equal(panel.usageDailyCache[TODAY].input, 1_000_100);

  push({ v: 1, type: 'usageScannerState', status: 'scanning' });
  push({ v: 1, type: 'usageScannerState', status: 'degraded', detail: '连续第3次无产出失败' });
  assert.equal(globalThis.__kcmUsageScannerActive, false, '连续 3 次无产出 degraded 回退并恢复 loader 静态轮询');
  assert.equal(panel.usageDailyCache[TODAY].input, 7_000, '回退到最近缓存的静态快照底数');
  assert.equal(panel.usageHourlyCache[`${TODAY}T10`].input, scannerHourlyInput, '回退时保留扫描器最近一次 hourly 不被旧快照覆盖');
  assert.equal(panel.cliUsageConnected, true, 'legacy 快照有数据时恢复 cliUsageConnected');
  assert.equal(panel.secondaryModelName, 'fallback-model');

  push(legacyUsageDaily(8_000));
  assert.equal(panel.usageDailyCache[TODAY].input, 8_000, '回退后 legacy 快照轮询重新生效');

  push({ v: 1, type: 'usageDaily', source: 'incremental', ...legacyUsageDaily(1_000_200), connected: true });
  assert.equal(globalThis.__kcmUsageScannerActive, true, '扫描器恢复结果到达后重新接管');
  assert.equal(panel.usageDailyCache[TODAY].input, 1_000_200);

  push({ v: 1, type: 'usageScannerState', status: 'auth', detail: 'HTTP 401' });
  assert.equal(globalThis.__kcmUsageScannerActive, false, '全局 auth 失败单次立即回退');
  assert.equal(panel.usageDailyCache[TODAY].input, 8_000);
  assert.equal(panel.cliUsageConnected, true);
});

test('bridge 回退到无数据静态快照时不虚报 cliUsageConnected', async (t) => {
  const { panel, push } = await createBridgeRuntime(t);
  push({ v: 1, type: 'usageDaily', daily: {}, hourly: {}, sessions: {}, connected: true });
  push({ v: 1, type: 'usageDaily', source: 'incremental', ...legacyUsageDaily(500), connected: true });
  assert.equal(panel.usageDailyCache[TODAY].input, 500);

  push({ v: 1, type: 'usageScannerState', status: 'auth' });
  assert.equal(globalThis.__kcmUsageScannerActive, false);
  assert.equal(Object.keys(panel.usageDailyCache).length, 0);
  assert.equal(panel.cliUsageConnected, false);
});

test('端到端：token 401 自动回退静态快照，换新 token 后下一轮自动恢复接管', async (t) => {
  const { panel, push } = await createBridgeRuntime(t);
  push(legacyUsageDaily(4_321));
  const env = createFakeKap({ token: TOKEN_A });
  env.putWire('wd_a', 'session_a', usageLine(1_000_000));
  let currentToken = TOKEN_A;
  const states = [];
  const scanner = createIncrementalUsageScanner({
    kapOrigin: () => ORIGIN,
    fetchImpl: env.fetchImpl,
    getToken: () => currentToken,
    getFocusedSid: () => 'session_a',
    loadIndex: async () => null,
    saveIndex: async () => {},
    onResult: (r) => push({
      v: 1, type: 'usageDaily', source: 'incremental',
      daily: r.daily, hourly: r.hourly, sessions: r.sessions, secondaryModel: r.secondaryModel, connected: true
    }),
    onState: (s) => {
      states.push(s.status);
      push({ v: 1, type: 'usageScannerState', status: s.status, detail: s.detail || '' });
    }
  });
  t.after(() => scanner.dispose());

  await scanner.refreshNow({ quick: false });
  assert.equal(globalThis.__kcmUsageScannerActive, true);
  assert.equal(panel.usageDailyCache[TODAY].input, 1_000_000);

  currentToken = 'expired-token';
  await scanner.refreshNow({ quick: false });
  assert.equal(states.at(-1), 'auth');
  assert.equal(globalThis.__kcmUsageScannerActive, false);
  assert.equal(panel.usageDailyCache[TODAY].input, 4_321);
  assert.equal(panel.cliUsageConnected, true);

  currentToken = TOKEN_B;
  env.state.token = TOKEN_B;
  await scanner.refreshNow({ quick: false });
  assert.equal(states.at(-1), 'ok');
  assert.equal(globalThis.__kcmUsageScannerActive, true);
  assert.equal(panel.usageDailyCache[TODAY].input, 1_000_000);
});

test('增量扫描整轮可信度：首轮 workspace 500 不推残缺覆盖；后续轮保留失败 ws 旧桶，agents 5xx 局部隔离', async (t) => {
  const env = createFakeKap();
  env.putWire('ws_good', 'session_ok', usageLine(100));
  env.putWire('ws_bad', 'session_big', usageLine(1_000_000));
  env.state.wsBrowseErrors.set('ws_bad', 500);

  const a = makeScanner(env);
  t.after(() => a.scanner.dispose());
  await a.refresh({ quick: false });
  assert.equal(a.results.length, 0, '首轮关键 workspace browse 500 时绝不拿残缺 100 顶替完整快照');
  assert.equal(a.states.at(-1).status, 'degraded');
  assert.notEqual(a.states.at(-1).status, 'ok');

  env.state.wsBrowseErrors.clear();
  await a.refresh({ quick: true });
  assert.equal(a.results.length, 1);
  assert.equal(a.results[0].daily[TODAY].input, 1_000_100, '失败恢复后完整覆盖 100 + 1000000');

  // 后续轮次单个 workspace 失败：保留该 ws 旧桶（1_000_000），健康 ws 增量照常推送
  env.putWire('ws_good', 'session_ok', usageLine(100) + usageLine(50), 'main', NOW + 1_000);
  env.state.wsBrowseErrors.set('ws_bad', 500);
  await a.refresh({ quick: false });
  assert.equal(a.results.length, 2, '后续轮次 workspace 失败但已有旧桶时正常推送合并结果');
  assert.equal(a.results.at(-1).daily[TODAY].input, 1_000_150, '失败 ws 保留旧桶 + 健康 ws 新值');
  assert.equal(a.states.at(-1).status, 'degraded');
  assert.equal(a.states.at(-1).partial, true);

  env.state.wsBrowseErrors.clear();
  env.state.agentsBrowseErrors.set('session_big/agents', 500);
  env.putWire('ws_good', 'session_ok', usageLine(100) + usageLine(50) + usageLine(25), 'main', NOW + 2_000);
  // agents 目录 5xx：该会话保留旧桶，其余会话健康更新，仍产出合并结果并报 partial degraded
  await a.refresh({ quick: false });
  assert.equal(a.results.length, 3, 'agents 5xx 局部失败保留旧桶继续出数');
  assert.equal(a.results.at(-1).daily[TODAY].input, 1_000_175);
  assert.equal(a.states.at(-1).status, 'degraded');
  assert.equal(a.states.at(-1).partial, true);
});

test('增量扫描错误分类：单文件 HEAD/Range 401/403/500 隔离保留旧桶报 partial degraded；根 browse / meta 鉴权失败报 auth；404 剔除', async (t) => {
  const env = createFakeKap();
  const wireA = env.putWire('wd_a', 'session_a', usageLine(1_000));
  const wireB = env.putWire('wd_a', 'session_b', usageLine(500));

  const scanner = makeScanner(env, { focusedSid: 'session_b' });
  t.after(() => scanner.scanner.dispose());
  await scanner.refresh({ quick: false });
  assert.equal(scanner.results.length, 1);

  for (const code of [401, 403, 500]) {
    env.state.headErrors.set(wireB, code);
    env.putWire('wd_a', 'session_b', usageLine(500) + usageLine(100), 'main', NOW + code);
    await scanner.refresh({ quick: true });
    assert.equal(scanner.results.at(-1).daily[TODAY].input, 1_500, `HEAD ${code} 单文件失败保留旧桶、不推 auth`);
    assert.equal(scanner.states.at(-1).status, 'degraded');
    assert.equal(scanner.states.at(-1).partial, true);
    assert.equal(scanner.getSaved().files['wd_a/session_b/agents/main/wire.jsonl'].offset < env.files.get(wireB).bytes.byteLength, true, '失败文件旧 offset 未推进');
  }

  // 故障恢复后从未推进的旧 offset 续扫，不漏字节也不双算
  env.state.headErrors.delete(wireB);
  await scanner.refresh({ quick: true });
  assert.equal(scanner.states.at(-1).status, 'ok');
  assert.equal(scanner.results.at(-1).daily[TODAY].input, 1_600, '恢复后补齐故障期间追加的 100 字节记录');

  // HEAD 明确 404（文件被删）：干净轮次剔除该 key，其余数据照常更新
  env.files.delete(wireB);
  await scanner.refresh({ quick: true });
  assert.equal(scanner.states.at(-1).status, 'ok');
  assert.equal(scanner.results.at(-1).daily[TODAY].input, 1_000);
  assert.equal(scanner.getSaved().files['wd_a/session_b/agents/main/wire.jsonl'], undefined, '404 key 从索引移除');
  assert.ok(scanner.getSaved().files['wd_a/session_a/agents/main/wire.jsonl'], '其他文件保留');

  // 首轮全新索引且全部候选 HEAD 失败：不推空 daily={} 覆盖静态底数，报 degraded（非 auth）
  env.state.headErrors.set(wireA, 401);
  const freshFail = makeScanner(env);
  t.after(() => freshFail.scanner.dispose());
  await freshFail.refresh({ quick: false });
  assert.equal(freshFail.results.length, 0);
  assert.equal(freshFail.states.at(-1).status, 'degraded');

  // Range 401 单文件失败同样局部隔离：保留该文件旧桶，另一健康文件正常出数
  const envRange = createFakeKap();
  const rangeBad = envRange.putWire('wd_a', 'session_a', usageLine(10) + usageLine(20));
  envRange.putWire('wd_a', 'session_b', usageLine(300));
  const rangeScanner = makeScanner(envRange, { focusedSid: 'session_a' });
  t.after(() => rangeScanner.scanner.dispose());
  await rangeScanner.refresh({ quick: false });
  assert.equal(rangeScanner.results.at(-1).daily[TODAY].input, 330);
  envRange.state.rangeErrors.set(rangeBad, 401);
  envRange.putWire('wd_a', 'session_a', usageLine(10) + usageLine(20) + usageLine(50), 'main', NOW + 5_000);
  await rangeScanner.refresh({ quick: true });
  assert.equal(rangeScanner.states.at(-1).status, 'degraded');
  assert.equal(rangeScanner.states.at(-1).partial, true);
  assert.equal(rangeScanner.results.at(-1).daily[TODAY].input, 330, 'Range 401 保留旧桶不双算');

  // 根目录列表业务码 40101 与 /meta 40301 属全局鉴权失败 → auth
  const envBiz = createFakeKap();
  envBiz.putWire('wd_a', 'session_a', usageLine(10));
  envBiz.state.businessBrowseCodes.set(`${HOME}/sessions`, 40101);
  const biz = makeScanner(envBiz);
  t.after(() => biz.scanner.dispose());
  await biz.refresh({ quick: false });
  assert.equal(biz.results.length, 0);
  assert.equal(biz.states.at(-1).status, 'auth');

  envBiz.state.businessBrowseCodes.clear();
  envBiz.state.metaBusinessCode = 40301;
  const metaBiz = makeScanner(envBiz);
  t.after(() => metaBiz.scanner.dispose());
  await metaBiz.refresh({ quick: false });
  assert.equal(metaBiz.results.length, 0);
  assert.equal(metaBiz.states.at(-1).status, 'auth');
});

test('P2 清理：已删会话与跨 workspace 移动从 daily/sessions/索引移除，失败 workspace 缓存不误删', async (t) => {
  const env = createFakeKap();
  env.putWire('ws_old', 'session_mv', usageLine(700, 70));
  env.putWire('ws_a', 'session_b', usageLine(500, 50));

  const a = makeScanner(env, { focusedSid: 'session_mv' });
  t.after(() => a.scanner.dispose());
  await a.refresh({ quick: false });
  assert.equal(a.results[0].daily[TODAY].input, 1_200);

  env.removeTree(`${HOME}/sessions/ws_a/session_b`);
  await a.refresh({ quick: false });
  assert.equal(a.results.at(-1).daily[TODAY].input, 700);
  assert.equal(a.results.at(-1).daily[TODAY].output, 70);
  assert.equal(a.results.at(-1).sessions.session_b, undefined, '已删除会话不再出现在 sessions');
  assert.ok(!Object.keys(a.getSaved().files).some((k) => k.includes('session_b')), '索引剔除已删会话 key');

  env.moveTree(`${HOME}/sessions/ws_old/session_mv`, `${HOME}/sessions/ws_new/session_mv`);
  await a.refresh({ quick: false });
  assert.equal(a.results.at(-1).daily[TODAY].input, 700, '跨 workspace 移动只算一份');
  assert.equal(a.results.at(-1).sessions.session_mv.input, 700);
  const keys = Object.keys(a.getSaved().files);
  assert.deepEqual(keys, ['ws_new/session_mv/agents/main/wire.jsonl']);

  // workspace browse 失败时保留该 ws 的旧会话缓存与旧桶，合并结果仍推送（partial degraded），恢复后报 ok
  env.state.wsBrowseErrors.set('ws_new', 500);
  await a.refresh({ quick: false });
  assert.equal(a.states.at(-1).status, 'degraded');
  assert.equal(a.states.at(-1).partial, true);
  assert.equal(a.results.at(-1).daily[TODAY].input, 700);
  env.state.wsBrowseErrors.clear();
  await a.refresh({ quick: false });
  assert.equal(a.states.at(-1).status, 'ok');
  assert.equal(a.results.at(-1).daily[TODAY].input, 700);
});

test('P3 触发：慢扫描期间 turn-end / refreshNow 补跑不被 minScanGap 吞掉，heartbeat 不自排队', async (t) => {
  const env = createFakeKap();
  const wire = env.putWire('wd_a', 'session_a', usageLine(100));
  const a = makeScanner(env, {
    focusedSid: 'session_a',
    options: { minScanGapMs: 60_000, turnDelayMs: 20 }
  });
  t.after(() => a.scanner.dispose());

  await a.refresh({ quick: true });
  assert.equal(a.results.length, 1);

  let blockRange = false;
  let blockBrowse = false;
  let rangeStarted = 0;
  let browseStarted = 0;
  let releaseGate;
  let gate = new Promise((r) => { releaseGate = r; });
  const newGate = () => {
    gate = new Promise((r) => { releaseGate = r; });
  };
  env.state.beforeFetch = async (url, init) => {
    if (blockRange && url.pathname === '/api/v1/fs:content' && init.method !== 'HEAD') {
      rangeStarted += 1;
      await gate;
    }
    if (blockBrowse && url.pathname === '/api/v1/fs:browse' && url.searchParams.get('path')?.endsWith('/agents')) {
      browseStarted += 1;
      await gate;
    }
  };

  // 1) 慢扫描已发出旧大小 Range 请求并挂起：运行中触发 turn-end（带 heartbeat 不额外排队）
  const beforePhase1 = a.results.length;
  env.putWire('wd_a', 'session_a', usageLine(100), 'main', NOW + 5_000);
  blockRange = true;
  const slow1 = a.scanner.heartbeat({ force: true });
  await waitFor(() => rangeStarted >= 1);
  a.scanner.scheduleAfterTurn();
  void a.scanner.heartbeat({ force: true });
  await new Promise((r) => setTimeout(r, 40));
  // Range 区间固定为旧文件尾，放行后慢扫描仍只算 100；追加的 50 必须由补跑读到
  env.putWire('wd_a', 'session_a', usageLine(100) + usageLine(50), 'main', NOW + 100);
  releaseGate();
  blockRange = false;
  await slow1;

  await waitFor(() => a.results.length >= beforePhase1 + 2);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(a.results.length - beforePhase1, 2, '慢扫描自身 1 次 + turn-end 补跑恰好 1 次，heartbeat 不自旋');
  assert.equal(a.results.at(-2).daily[TODAY].input, 100, '慢扫描本身只扫到挂起前的字节');
  assert.equal(a.results.at(-1).daily[TODAY].input, 150, 'turn-end 补跑读到了运行期间追加的字节');

  // 2) 运行中只有 heartbeat：不产生补跑
  newGate();
  const beforeHb = a.results.length;
  env.putWire('wd_a', 'session_a', usageLine(100) + usageLine(50) + usageLine(25), 'main', NOW + 200);
  blockRange = true;
  const slowHb = a.scanner.heartbeat({ force: true });
  await waitFor(() => rangeStarted >= 2);
  void a.scanner.heartbeat({ force: true });
  void a.scanner.heartbeat({ force: true });
  releaseGate();
  blockRange = false;
  await slowHb;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(a.results.length - beforeHb, 1, '运行中重复 heartbeat 不触发额外扫描');
  assert.equal(a.results.at(-1).daily[TODAY].input, 175);

  // 3) 慢扫描期间 refreshNow（quick:true）也不被丢弃
  newGate();
  const beforeManual = a.results.length;
  const startedBefore = browseStarted;
  blockBrowse = true;
  const slow3 = a.scanner.heartbeat({ force: true });
  await waitFor(() => browseStarted > startedBefore);
  void a.refresh({ quick: true });
  releaseGate();
  blockBrowse = false;
  await slow3;
  await waitFor(() => a.results.length >= beforeManual + 2);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(a.results.length - beforeManual, 2, '运行中 refreshNow 触发一次补跑');
  assert.equal(wire.includes('wire.jsonl'), true);
});

test('bridge 去重：505 步淘汰后 kcmTranscript 重发不双算、不污染 lastUsageSeq，普通 seq 事件不漏计', async (t) => {
  const rt = await createBridgeRuntime(t);
  const { panel, push } = rt;
  const pushEvent = (event) => push({ v: 1, type: 'event', event });
  push({ v: 1, type: 'session', sid: 'sDedupA', snapshot: { busy: false } });

  for (let i = 1; i <= 505; i += 1) {
    pushEvent({ type: 'turn.step.completed', payload: { stepId: `st-${i}`, usage: { inputOther: 0, output: 50 } } });
  }
  assert.equal(panel.metrics.outputTokens, 25_250);

  pushEvent({
    type: 'turn.step.completed', kcmTranscript: true, seq: 10,
    payload: { stepId: 'st-1', usage: { inputOther: 0, output: 50 } }
  });
  assert.equal(panel.metrics.outputTokens, 25_250, '重发的 st-1 不多算 50');

  pushEvent({
    type: 'turn.step.completed', seq: 5,
    payload: { stepId: 'raw-2', usage: { inputOther: 0, output: 50 } }
  });
  assert.equal(panel.metrics.outputTokens, 25_300, '普通 seq:5 事件未被转录 seq:10 挤掉');

  // kcmTranscript 大 seq 不推高 lastUsageSeq，后续 durable seq 正常计入；转录重发自身仍按 stepId 去重
  pushEvent({
    type: 'turn.step.completed', kcmTranscript: true, seq: 999,
    payload: { stepId: 'tr-999', usage: { inputOther: 0, output: 7 } }
  });
  pushEvent({
    type: 'turn.step.completed', kcmTranscript: true, seq: 999,
    payload: { stepId: 'tr-999', usage: { inputOther: 0, output: 7 } }
  });
  pushEvent({
    type: 'turn.step.completed', seq: 51,
    payload: { stepId: 'durable-51', usage: { inputOther: 0, output: 13 } }
  });
  assert.equal(panel.metrics.outputTokens, 25_300 + 7 + 13);

  // kcmReplay 非历史补发的转录事件同样不靠 seq 过滤也不推高游标
  pushEvent({
    type: 'turn.step.completed', kcmReplay: true, kcmTranscript: true, seq: 1200,
    payload: { stepId: 'replay-tr', usage: { inputOther: 0, output: 3 } }
  });
  pushEvent({
    type: 'turn.step.completed', seq: 60,
    payload: { stepId: 'durable-60', usage: { inputOther: 0, output: 11 } }
  });
  assert.equal(panel.metrics.outputTokens, 25_300 + 7 + 13 + 3 + 11);

  // 切会话恢复 completedStepIds 逻辑不被破坏
  push({ v: 1, type: 'session', sid: 'sSwitchB', snapshot: { busy: false } });
  push({ v: 1, type: 'session', sid: 'sDedupA', snapshot: { busy: false } });
  pushEvent({
    type: 'turn.step.completed', kcmTranscript: true, seq: 1,
    payload: { stepId: 'st-1', usage: { inputOther: 0, output: 50 } }
  });
  assert.equal(panel.metrics.outputTokens, 25_300 + 7 + 13 + 3 + 11, '切回恢复缓存后旧 step 仍不双算');
});
