import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createIncrementalUsageScanner, readKapToken } from '../src/panel-app/incremental-usage.js';
import { usageDayKey, usageHourKey } from '../src/metrics.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TOKEN = 'test-kap-secret-token-0123456789';
const ORIGIN = 'http://127.0.0.1:63253';
const HOME = '/fake/.kimi-code';
const NOW = Date.now();
const TODAY = usageDayKey(new Date(NOW));
const HOUR_KEY = usageHourKey(new Date(NOW));

function usageLine(inputOther, output, cacheRead = 0, time = NOW) {
  return JSON.stringify({
    type: 'usage.record',
    agentId: 'main',
    model: 'kimi-code/k3',
    usage: { inputOther, output, inputCacheRead: cacheRead, inputCacheCreation: 0 },
    usageScope: 'turn',
    time
  }) + '\n';
}

function createFakeKap() {
  const files = new Map(); // absPath -> { bytes: Buffer, mtime: number }
  const dirs = new Set([HOME, `${HOME}/sessions`, HOME + '/config']);
  const stats = { heads: [], ranges: [], browses: [], urls: [], authMissing: 0, ignoreRange: false, omitMetaHome: false };

  function putFile(absPath, content, mtime = NOW) {
    files.set(absPath, { bytes: Buffer.from(content, 'utf8'), mtime });
    const parts = absPath.split('/');
    parts.pop();
    for (let i = 1; i <= parts.length; i += 1) {
      const p = parts.slice(0, i).join('/');
      if (p) dirs.add(p);
    }
  }

  function appendFile(absPath, text, mtime = Date.now()) {
    const cur = files.get(absPath);
    const next = Buffer.concat([cur ? cur.bytes : Buffer.alloc(0), Buffer.from(text, 'utf8')]);
    files.set(absPath, { bytes: next, mtime });
  }

  function putWire(ws, sid, agent, content, mtime = NOW) {
    putFile(`${HOME}/sessions/${ws}/${sid}/agents/${agent}/wire.jsonl`, content, mtime);
  }

  function jsonResponse(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  }

  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    stats.urls.push(url);
    const headers = init.headers || {};
    const auth = headers.Authorization || '';
    if (auth !== `Bearer ${TOKEN}`) stats.authMissing += 1;
    const u = new URL(url.startsWith('http') ? url : `http://local${url}`);
    const pathname = u.pathname;

    if (pathname === '/api/v1/meta') {
      return jsonResponse({ code: 0, data: stats.omitMetaHome ? {} : { home_dir: HOME } });
    }
    if (pathname === '/api/v1/fs:home') {
      return jsonResponse({ code: 0, data: { home: HOME } });
    }
    if (pathname === '/api/v1/fs:browse') {
      const dir = u.searchParams.get('path') || '';
      stats.browses.push(dir);
      if (!dirs.has(dir)) return jsonResponse({ code: 40409, msg: 'not found' }, 404);
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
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
      const absPath = u.searchParams.get('path') || '';
      const rec = files.get(absPath);
      if (!rec) return new Response('not found', { status: 404 });
      if (init.method === 'HEAD') {
        stats.heads.push(absPath);
        return new Response(null, {
          status: 200,
          headers: {
            'content-length': String(rec.bytes.byteLength),
            'last-modified': new Date(rec.mtime).toUTCString()
          }
        });
      }
      const range = headers.Range || headers.range || '';
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (m && !stats.ignoreRange) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        stats.ranges.push({ absPath, start, end });
        const slice = rec.bytes.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: { 'content-length': String(slice.byteLength) }
        });
      }
      stats.ranges.push({ absPath, start: 0, end: rec.bytes.byteLength - 1, full200: true });
      return new Response(rec.bytes, { status: 200 });
    }
    return new Response('unexpected', { status: 404 });
  };

  return {
    files,
    dirs,
    stats,
    putFile,
    appendFile,
    putWire,
    fetchImpl,
    putConfig: () => putFile(`${HOME}/config.toml`, '[secondary_model]\nmodel = "kimi-code/k3.2"\n')
  };
}

function makeStorage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

function makeScanner(env, extra = {}) {
  let savedIndex = extra.savedIndex || null;
  const results = [];
  const states = [];
  const scanner = createIncrementalUsageScanner({
    kapOrigin: () => ORIGIN,
    fetchImpl: env.fetchImpl,
    getToken: () => TOKEN,
    getFocusedSid: () => extra.focusedSid || 'session_1',
    isHidden: () => false,
    now: () => NOW + (extra.nowOffset ? extra.nowOffset() : 0),
    loadIndex: async () => savedIndex,
    saveIndex: async (idx) => { savedIndex = structuredClone(idx); },
    onResult: (r) => results.push(r),
    onState: (s) => states.push(s),
    minScanGapMs: 0,
    turnDelayMs: 10,
    coldBatchSize: extra.coldBatchSize ?? 2,
    ...extra.options
  });
  return {
    scanner,
    results,
    states,
    getSaved: () => savedIndex,
    refresh: (opts = { quick: true }) => scanner.refreshNow(opts)
  };
}

test('readKapToken 兼容 JSON 凭据、过期回退、纯字符串与 sessionStorage', () => {
  const local = makeStorage({
    'kimi-web.server-credential': JSON.stringify({ version: 1, credential: 'tok-a', expiresAt: Date.now() + 60_000 })
  });
  assert.equal(readKapToken({ localStorage: local, sessionStorage: makeStorage() }), 'tok-a');

  const expiredLocal = makeStorage({
    'kimi-web.server-credential': JSON.stringify({ version: 1, credential: 'tok-expired', expiresAt: Date.now() - 1000 })
  });
  assert.equal(readKapToken({
    localStorage: expiredLocal,
    sessionStorage: makeStorage({ 'kimi-web.server-credential': 'tok-session' })
  }), 'tok-session');

  assert.equal(readKapToken({
    localStorage: makeStorage({ 'kimi-web.server-credential': 'raw-tok' }),
    sessionStorage: makeStorage()
  }), 'raw-tok');
});

test('增量扫描：首轮全量对齐真值，后续只读新增字节，冷会话请求量受控且索引可跨重载续扫', async () => {
  const env = createFakeKap();
  env.putConfig();
  // session_1（活跃聚焦）：主代理 + 1 子代理
  env.putWire('wd_a', 'session_1', 'main', usageLine(1000, 50, 4000) + usageLine(200, 30), NOW - 1000);
  env.putWire('wd_a', 'session_1', 'agent-1', usageLine(500, 20, 100), NOW - 500);
  // session_2（非聚焦但近期活跃）：单独另一个会话
  env.putWire('wd_a', 'session_2', 'main', usageLine(300, 40), NOW - 60_000);
  // 40 个冷会话（2 天前），全部有历史桶
  const coldTime = NOW - 48 * 3600 * 1000;
  for (let i = 0; i < 40; i += 1) {
    env.putWire('wd_b', `session_cold_${String(i).padStart(2, '0')}`, 'main', usageLine(1000, 10, 0, coldTime), coldTime);
  }
  const coldDay = usageDayKey(new Date(coldTime));

  const a = makeScanner(env, { coldBatchSize: 2 });
  await a.refresh();
  assert.ok(a.results.length >= 1, '首次扫描应产出结果');
  const first = a.results[0];

  // 今日真值：session_1 主 (1200 inputOther? 1000+4000+200=5200 input, output 80) + agent-1 (600, 20) + session_2 (300, 40)
  // 用桶的 input（全部输入=非缓存+缓存读）核对：session_1 main = 5000+200=5200，sub = 500+100=600，session_2 = 300 -> 6100
  assert.equal(first.daily[TODAY].input, 5200 + 600 + 300);
  assert.equal(first.daily[TODAY].output, 80 + 20 + 40);
  assert.equal(first.daily[coldDay].input, 40 * 1000, '40 个冷会话历史桶全部进图');
  assert.ok(first.hourly[HOUR_KEY].input > 0, 'hourly 同轮产出');
  assert.equal(first.secondaryModel, 'kimi-code/k3.2');
  assert.equal(first.sessions.session_1.output, 100);

  // 冷会话首页兜底之后，再无新字节时增量扫描读取 0 字节 wire
  env.stats.ranges.length = 0;
  env.stats.heads.length = 0;
  env.stats.browses.length = 0;
  await a.refresh({ quick: true });
  assert.equal(env.stats.ranges.length, 0, '无新增字节时不发 Range 读取');
  const inspectedCold = env.stats.heads.filter((p) => p.includes('session_cold_')).length;
  assert.ok(inspectedCold <= 4, `冷会话抽查 HEAD 应受批次限制，实际 ${inspectedCold}`);

  // 只给聚焦会话追加一行，Range 起点必须从旧文件尾开始（只读新增字节）
  env.stats.ranges.length = 0;
  const wire1 = `${HOME}/sessions/wd_a/session_1/agents/main/wire.jsonl`;
  const oldSize = env.files.get(wire1).bytes.byteLength;
  env.appendFile(wire1, usageLine(777, 11), NOW + 50);
  await a.refresh({ quick: true });
  const wire1Reads = env.stats.ranges.filter((r) => r.absPath === wire1);
  const tailReads = wire1Reads.filter((r) => r.start > 0);
  const headHashReads = wire1Reads.filter((r) => r.start === 0);
  assert.equal(tailReads.length, 1, '只有变更文件触发尾部续扫读取');
  assert.equal(tailReads[0].start, oldSize, '从上次书签字节位置续读');
  assert.equal(headHashReads.length, 1, '续扫前只做一次头部一致性哈希读取');
  assert.ok(headHashReads[0].end - headHashReads[0].start < 4096, '头部哈希校验最多读取前 4KB');
  assert.ok(env.stats.ranges.every((r) => r.absPath === wire1), '其它未变文件一个 Range 都不发');
  const afterAppend = a.results.at(-1);
  assert.equal(afterAppend.daily[TODAY].input, first.daily[TODAY].input + 777, '新增步直接加进磁盘桶，无双算');
  assert.equal(afterAppend.daily[TODAY].output, first.daily[TODAY].output + 11);

  // 模拟整页重开：新建 scanner 从持久化索引恢复，不重新全量读冷文件
  const saved = a.getSaved();
  assert.ok(saved && Object.keys(saved.files).length >= 43);
  const b = makeScanner(env, { savedIndex: saved, coldBatchSize: 0 });
  env.stats.ranges.length = 0;
  await b.refresh({ quick: true });
  assert.equal(
    env.stats.ranges.filter((r) => r.absPath.endsWith('/wire.jsonl')).length,
    0,
    '持久化索引恢复后未变 wire 文件 0 Range 读取'
  );
  assert.equal(b.results.at(-1).daily[TODAY].input, afterAppend.daily[TODAY].input);
  assert.equal(b.results.at(-1).daily[coldDay].input, 40 * 1000);
  b.scanner.dispose();
  a.scanner.dispose();

  // 安全断言：token 只出现在 Authorization 请求头，从不进 URL
  assert.ok(env.stats.urls.length > 0);
  assert.ok(env.stats.urls.every((u) => !u.includes(TOKEN)), 'URL 不得携带 token');
  assert.equal(env.stats.authMissing, 0, '所有 API 请求都带上了 Bearer token');
});

test('截断/重写文件回退全量重读单文件，未写完半行留到下次补齐', async () => {
  const env = createFakeKap();
  const wire = `${HOME}/sessions/wd_a/session_1/agents/main/wire.jsonl`;
  const half = usageLine(900, 9).slice(0, 40);
  env.putWire('wd_a', 'session_1', 'main', usageLine(100, 5) + half);
  const a = makeScanner(env);
  await a.refresh();
  assert.equal(a.results.at(-1).daily[TODAY].input, 100, '半行不计入');

  // 补完半行（纯追加）
  env.appendFile(wire, usageLine(900, 9).slice(40), NOW + 10);
  await a.refresh();
  assert.equal(a.results.at(-1).daily[TODAY].input, 1000, '补完换行后只扫新增字节一次计入');

  // 文件被截断重写
  env.putWire('wd_a', 'session_1', 'main', usageLine(42, 3), NOW + 50);
  await a.refresh();
  assert.equal(a.results.at(-1).daily[TODAY].input, 42, '截断重写后旧桶清掉、只算新文件');
  assert.equal(a.results.at(-1).daily[TODAY].output, 3);
  a.scanner.dispose();
});

test('无 token 或鉴权失败不推空数据，状态回报 auth', async () => {
  const env = createFakeKap();
  env.putWire('wd_a', 'session_1', 'main', usageLine(100, 5));
  const results = [];
  const states = [];
  const noToken = createIncrementalUsageScanner({
    kapOrigin: () => ORIGIN,
    fetchImpl: env.fetchImpl,
    getToken: () => '',
    loadIndex: async () => null,
    saveIndex: async () => {},
    onResult: (r) => results.push(r),
    onState: (s) => states.push(s)
  });
  await noToken.refreshNow();
  assert.equal(results.length, 0);
  assert.equal(states.at(-1).status, 'auth');
  noToken.dispose();
});

test('轮结束 2s 去抖合并多次触发只扫一次', async () => {
  const env = createFakeKap();
  env.putWire('wd_a', 'session_1', 'main', usageLine(100, 5));
  const a = makeScanner(env, { options: { turnDelayMs: 20, minScanGapMs: 0 } });
  a.scanner.scheduleAfterTurn();
  a.scanner.scheduleAfterTurn();
  a.scanner.scheduleAfterTurn();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(a.results.length, 1, '三次轮结束信号合并成一次扫描');
  a.scanner.dispose();
});

test('bridge：增量扫描接管后直接覆盖 daily/hourly 且忽略后续旧快照与 max 污染', async () => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  const bundle = await build({
    stdin: {
      contents: `
        export * as bridge from './src/panel-app/bridge.js';
        export { panel } from './src/content/panel-state.js';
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
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    location: globalThis.location,
    chrome: globalThis.chrome
  };
  const store = makeStorage();
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.localStorage = store;
  globalThis.location = dom.window.location;
  globalThis.chrome = {
    runtime: { getURL: (v) => v },
    storage: { local: { async get() { return {}; }, async set() {} } }
  };
  try {
    const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
    mod.bridge.installBridge();
    mod.bridge.markBridgeReady();
    mod.resetAccumulatedCache();
    const day = usageDayKey(new Date());
    // 先放 legacy 快照：首次可用作初始底数
    globalThis.__kcm.push({
      v: 1,
      type: 'usageDaily',
      daily: { [day]: { input: 55_000_000, output: 320_000, cacheRead: 50_000_000 } },
      hourly: { [`${day}T16`]: { input: 55_000_000, output: 320_000, cacheRead: 50_000_000 } }
    });
    assert.equal(mod.panel.usageDailyCache[day].input >= 55_000_000, true, '扫描未就绪前静态快照做底');

    // 增量扫描到达：直接替换为磁盘真值（哪怕 localStorage 桶更大也不取 max）
    store.setItem('kcm.daily.v2', JSON.stringify({ [day]: { input: 999_000_000, output: 1, cacheRead: 0 } }));
    mod.resetAccumulatedCache();
    const scannedDaily = { [day]: { input: 335_000_000, output: 2_700_000, cacheRead: 320_000_000 } };
    const scannedHourly = { [`${day}T23`]: { input: 100_000_000, output: 900_000, cacheRead: 95_000_000 } };
    globalThis.__kcm.push({
      v: 1,
      type: 'usageDaily',
      source: 'incremental',
      daily: scannedDaily,
      hourly: scannedHourly,
      sessions: {},
      secondaryModel: '',
      connected: true
    });
    assert.equal(mod.panel.usageDailyCache[day].input, 335_000_000, '用扫描真值而非 max(localStorage 999M)');
    assert.equal(mod.panel.usageHourlyCache[`${day}T23`].input, 100_000_000, 'hourly 同步覆盖');

    // 后续旧静态快照再推上来也不许覆盖增量结果
    globalThis.__kcm.push({
      v: 1,
      type: 'usageDaily',
      daily: { [day]: { input: 55_000_000, output: 320_000, cacheRead: 50_000_000 } },
      hourly: { [`${day}T16`]: { input: 55_000_000, output: 320_000, cacheRead: 50_000_000 } }
    });
    assert.equal(mod.panel.usageDailyCache[day].input, 335_000_000, '旧快照被忽略');
    assert.equal(mod.panel.usageHourlyCache[`${day}T23`].input, 100_000_000, 'hourly 不被旧快照回退');
    assert.equal(globalThis.__kcmUsageScannerActive, true);
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.localStorage = prev.localStorage;
    globalThis.location = prev.location;
    globalThis.chrome = prev.chrome;
    dom.window.close();
  }
});

test('审计：已删除子代理从统计中扣除', async () => {
  const env = createFakeKap();
  env.putWire('wd_a', 'session_1', 'main', usageLine(100, 10));
  env.putWire('wd_a', 'session_1', 'agent-1', usageLine(500, 20));
  const s = makeScanner(env);
  await s.refresh({ quick: false });
  const dir = HOME + '/sessions/wd_a/session_1/agents/agent-1';
  env.dirs.delete(dir);
  env.files.delete(dir + '/wire.jsonl');
  await s.refresh({ quick: false });
  assert.equal(s.results.at(-1).daily[TODAY].input, 100);
});

test('审计：同头增长文件发生改写', async () => {
  const env = createFakeKap();
  const prefix = usageLine(1, 1).repeat(40);
  env.putWire('wd_a', 'session_1', 'main', prefix + usageLine(900, 1));
  const s = makeScanner(env);
  await s.refresh({ quick: false });
  env.putWire('wd_a', 'session_1', 'main', prefix + usageLine(100, 1) + usageLine(200, 1));
  await s.refresh({ quick: false });
  assert.equal(s.results.at(-1).daily[TODAY].input, 340);
});
