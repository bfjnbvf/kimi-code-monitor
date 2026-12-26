// 第 4 轮独立核验：P2-1 协议 2 同帧多 step 断线补发漏计；P2-2 CLI 局部故障隔离与 agents 目录错误分级。
// 全部通过 esbuild write:false 内存打包 + data: URL / jsdom 执行，不读写共享 dist/。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { createIndexedDBMock } from './background-test-helper.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN_A = 'http://127.0.0.1:58627';
const HOME_DIR = '/virtual-home/.kimi-code';
const SESSIONS_DIR = `${HOME_DIR}/sessions`;

const wsUnitBundle = await build({
  stdin: {
    contents: `
      export { createWebSocketSession } from './src/content/websocket-session.js';
      export { panel, resetMetrics } from './src/content/panel-state.js';
    `,
    resolveDir: ROOT,
    loader: 'js'
  },
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'browser'
});
const WS_UNIT_CODE = wsUnitBundle.outputFiles[0].text;
let wsUnitSeq = 0;

const contentBundle = await build({
  entryPoints: [path.join(ROOT, 'src/content.js')],
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  sourcemap: false,
  write: false
});
const CONTENT_CODE = contentBundle.outputFiles[0].text;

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

/* ================= 通用替身 ================= */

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
  close(code = 1006, reason = '') {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

function setupContentGlobals() {
  const documentMock = new globalThis.EventTarget();
  documentMock.hidden = false;
  globalThis.document = documentMock;
  globalThis.location = {
    protocol: 'http:', hostname: '127.0.0.1', port: '58627',
    host: '127.0.0.1:58627', pathname: '/sessions/s1'
  };
  globalThis.chrome = {
    runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) },
    storage: { local: { async get() { return {}; }, async set() {}, async remove() {} } }
  };
  globalThis.WebSocket = FakeWebSocket;
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  FakeWebSocket.instances = [];
}

async function createUnitWsSession(t) {
  setupContentGlobals();
  const mod = await import(`data:text/javascript;base64,${Buffer.from(WS_UNIT_CODE).toString('base64')}#ws-${++wsUnitSeq}`);
  const { createWebSocketSession, panel, resetMetrics } = mod;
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

function stepOpsFrame(seq, steps) {
  return {
    type: 'transcript.ops', session_id: 's1', seq,
    payload: {
      agent_id: 'main',
      ops: steps.map(({ stepId, input = 10, output = 5, turnId = 't1' }) => ({
        op: 'step.upsert',
        step: { kind: 'step', stepId, turnId, state: 'completed', usage: { inputOther: input, output } }
      }))
    }
  };
}

async function handshakeProto2(ws) {
  ws.open();
  ws.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 2 } });
  const sub = ws.sent.filter((f) => f.type === 'subscribe_v2').at(-1);
  ws.message({ type: 'ack', session_id: 's1', id: sub.id, code: 0 });
  return sub;
}

function installChromeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    local: {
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
        return snapshot;
      },
      async set(items) {
        for (const [key, value] of Object.entries(items)) data.set(key, structuredClone(value));
      },
      async remove(keys) {
        for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
      }
    }
  };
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
  return { mod, storage };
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

// 3 个 session 的可控本地目录句柄
const BASE_TIME = Date.now() - 60_000;

function createThreeSessionTree() {
  const names = ['session_a', 'session_b', 'session_c'];
  const records = new Map(names.map((n, i) => [n, { bytes: usageRecord(BASE_TIME, 100, 10 * (i + 1)), mtime: BASE_TIME }]));
  const controls = {
    failGetFile: new Set(),
    agentsError: new Map()
  };

  const makeSessionHandle = (name) => ({
    name,
    kind: 'directory',
    async getDirectoryHandle(dirName) {
      if (dirName !== 'agents') throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
      const agentsErr = controls.agentsError.get(name);
      if (agentsErr) throw agentsErr;
      return {
        name: 'agents', kind: 'directory',
        async *entries() {
          yield ['main', {
            name: 'main', kind: 'directory',
            async getFileHandle(fileName) {
              if (fileName !== 'wire.jsonl') throw Object.assign(new Error('nf'), { name: 'NotFoundError' });
              return {
                name: 'wire.jsonl', kind: 'file',
                async getFile() {
                  if (controls.failGetFile.has(name)) throw new Error(`disk read failed for ${name}`);
                  const rec = records.get(name);
                  return {
                    size: rec.bytes.byteLength,
                    lastModified: rec.mtime,
                    slice: (s, e) => ({ arrayBuffer: async () => Uint8Array.from(rec.bytes.subarray(s, e)).buffer })
                  };
                }
              };
            }
          }];
        }
      };
    }
  });

  const workspaceHandle = {
    name: 'wd_1', kind: 'directory',
    async *entries() {
      for (const name of names) yield [name, makeSessionHandle(name)];
    }
  };
  const rootHandle = {
    name: 'sessions', kind: 'directory',
    queryPermission: async () => 'granted',
    async *entries() { yield ['wd_1', workspaceHandle]; }
  };
  const appendUsage = (name, inputOther, output) => {
    const rec = records.get(name);
    rec.bytes = Buffer.concat([rec.bytes, usageRecord(BASE_TIME + 1000, inputOther, output)]);
    rec.mtime += 10_000;
  };
  return { rootHandle, controls, appendUsage };
}

function sumBucketField(daily, field) {
  return Object.values(daily || {}).reduce((acc, bucket) => acc + (Number(bucket?.[field]) || 0), 0);
}

/* ================= P2-1：协议 2 断线补发同帧多 step ================= */

test('P2-1 a: 同帧 3 个 step (wsSeq=101) + 下一帧 1 个 (wsSeq=102) 断线补发全部计入且不重复', async (t) => {
  const { conn, panel } = await createUnitWsSession(t);
  conn.connect();
  let ws = FakeWebSocket.instances.at(-1);
  await handshakeProto2(ws);
  ws.message(stepOpsFrame(50, [{ stepId: 't1.live50', input: 50, output: 5 }]));
  assert.equal(panel.metrics.inputTokens, 50);
  assert.equal(panel.sessionSamples.length, 1);

  ws.close();
  conn.connect();
  ws = FakeWebSocket.instances.at(-1);
  ws.open();
  ws.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 2 } });
  const sub2 = ws.sent.filter((f) => f.type === 'subscribe_v2').at(-1);

  const frame101 = stepOpsFrame(101, [
    { stepId: 't1.s101a', input: 10 },
    { stepId: 't1.s101b', input: 20 },
    { stepId: 't1.s101c', input: 30 }
  ]);
  ws.message(frame101);
  ws.message(stepOpsFrame(102, [{ stepId: 't1.s102', input: 40 }]));
  // 同一批在 ack 前再重传一次（服务端补发重复帧）也不应双算
  ws.message(frame101);
  ws.message({ type: 'ack', session_id: 's1', id: sub2.id, code: 0 });

  assert.equal(panel.metrics.inputTokens, 50 + 100, '同帧 3 个新 step 与下一帧 1 个共 100 全部计入');
  assert.equal(panel.sessionSamples.length, 5, '样本数新增 4 条');
  for (const id of ['t1.s101a', 't1.s101b', 't1.s101c', 't1.s102']) {
    assert.equal(panel.sessionSamples.filter((s) => s.stepId === id).length, 1, `${id} 样本唯一`);
  }
});

test('P2-1 b: 断线前已实时计入的水位（wsSeq<=50）重放不双算，即使 stepId 已被淘汰出集合', async (t) => {
  const { conn, panel } = await createUnitWsSession(t);
  conn.connect();
  const ws = FakeWebSocket.instances.at(-1);
  await handshakeProto2(ws);

  // 实时发 560 个 step（wsSeq 1..560），把早期 stepId 挤出 500 上限的 completedStepIds
  for (let i = 1; i <= 560; i += 1) {
    ws.message(stepOpsFrame(i, [{ stepId: `t1.live-${i}`, input: 1, output: 1 }]));
  }
  assert.equal(panel.metrics.inputTokens, 560);

  conn.disconnect();
  conn.connect();
  const ws2 = FakeWebSocket.instances.at(-1);
  ws2.open();
  ws2.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 2 } });
  const sub = ws2.sent.filter((f) => f.type === 'subscribe_v2').at(-1);

  // wsSeq=50 的旧补发（stepId 已淘汰）不得计入；同帧混入 wsSeq=50 的另两个旧 stepId 也不得计入；
  // wsSeq=600 的缺失新帧正常补入
  ws2.message(stepOpsFrame(50, [{ stepId: 't1.live-50', input: 999, output: 999 }]));
  ws2.message(stepOpsFrame(50, [{ stepId: 't1.evicted-a', input: 500, output: 500 }]));
  ws2.message(stepOpsFrame(560, [{ stepId: 't1.evicted-b', input: 500, output: 500 }]));
  ws2.message(stepOpsFrame(600, [{ stepId: 't1.missed-600', input: 70, output: 7 }]));
  ws2.message({ type: 'ack', session_id: 's1', id: sub.id, code: 0 });

  assert.equal(panel.metrics.inputTokens, 560 + 70, 'wsSeq<=旧水位的重放即使 stepId 已淘汰也被挡住，新水位事件补入');
  assert.equal(panel.metrics.outputTokens, 560 + 7);
});

test('P2-1 c: 原生协议 1 断线补发（游标非 0）新 seq 计入、旧 seq 与重复 stepId 不双算', async (t) => {
  const { conn, panel } = await createUnitWsSession(t);
  conn.connect();
  let ws = FakeWebSocket.instances.at(-1);
  ws.open();
  ws.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 1 } });
  let hello = ws.sent.find((f) => f.type === 'client_hello');
  ws.message({ type: 'ack', session_id: 's1', id: hello.id, code: 0 });
  ws.message({
    type: 'turn.step.completed', session_id: 's1', seq: 20,
    payload: { stepId: 'p1.base', turnId: 't1', usage: { inputOther: 20, output: 2 } }
  });
  assert.equal(panel.metrics.inputTokens, 20);
  // 原生协议 1 的 subscriptionCursor 在 ack 时落为当前 lastSeq，第二次 ack 后重连游标非 0
  ws.message({ type: 'ack', session_id: 's1', code: 0 });

  ws.close();
  conn.connect();
  ws = FakeWebSocket.instances.at(-1);
  ws.open();
  ws.message({ type: 'server_hello', session_id: 's1', payload: { protocol_version: 1 } });
  hello = ws.sent.filter((f) => f.type === 'client_hello').at(-1);
  ws.message({
    type: 'turn.step.completed', session_id: 's1', seq: 20,
    payload: { stepId: 'p1.old', turnId: 't1', usage: { inputOther: 500, output: 50 } }
  });
  ws.message({
    type: 'turn.step.completed', session_id: 's1', seq: 21,
    payload: { stepId: 'p1.new', turnId: 't1', usage: { inputOther: 30, output: 3 } }
  });
  ws.message({
    type: 'turn.step.completed', session_id: 's1', seq: 22,
    payload: { stepId: 'p1.new', turnId: 't1', usage: { inputOther: 30, output: 3 } }
  });
  ws.message({ type: 'ack', session_id: 's1', id: hello.id, code: 0 });
  assert.equal(panel.metrics.inputTokens, 20 + 30, '协议 1 断线补发只计新 seq 且不重复 stepId/旧 seq');
});

/* ================= 对当前 src/content.js 内存打包跑原版协议 1/2/3 场景 ================= */

function installWindowFakeTimers(window) {
  let nextId = 1;
  const timers = [];
  const state = { now: 1_000_000 };
  window.setTimeout = (cb, delay = 0) => {
    const timer = { id: nextId++, cb, at: state.now + delay, interval: 0 };
    timers.push(timer);
    return timer.id;
  };
  window.setInterval = (cb, delay = 0) => {
    const timer = { id: nextId++, cb, at: state.now + delay, interval: delay };
    timers.push(timer);
    return timer.id;
  };
  const clear = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  window.clearTimeout = clear;
  window.clearInterval = clear;
  window.requestAnimationFrame = (cb) => window.setTimeout(() => cb(state.now), 16);
  window.Date.now = () => state.now;
  return {
    state,
    runNext() {
      if (!timers.length) return false;
      timers.sort((a, b) => a.at - b.at);
      const timer = timers.shift();
      state.now = Math.max(state.now, timer.at);
      if (timer.interval) {
        timer.at = state.now + timer.interval;
        timers.push(timer);
      }
      timer.cb();
      return true;
    },
    nextAt() {
      return timers.length ? timers.reduce((min, t) => Math.min(min, t.at), Infinity) : Infinity;
    }
  };
}

async function createBundledContentPage() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><aside class="side"><div class="col"><div class="side-footer"></div></div></aside></body></html>', {
    url: 'http://localhost:3000/sessions/s1',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  FakeWebSocket.instances = [];
  window.WebSocket = FakeWebSocket;
  window.chrome = {
    runtime: {
      id: 'ws-test-extension',
      getURL: (p) => `chrome-extension://ws/${p}`,
      sendMessage: async () => ({ ok: false }),
      onMessage: { addListener() {} }
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {} }
    }
  };
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.fetch = async (url) => {
    if (new RegExp(`/api/v1/sessions/${'s1'}`).test(String(url))) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { usage: { input_tokens: 2000, output_tokens: 1000 }, last_seq: 5, busy: false } }),
        text: async () => ''
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };
  const timers = installWindowFakeTimers(window);
  window.localStorage.setItem('kimi-web.server-credential', JSON.stringify({ credential: 'test-token' }));
  window.localStorage.setItem('kimi-locale', 'zh');

  const script = window.document.createElement('script');
  script.textContent = CONTENT_CODE;
  window.document.body.appendChild(script);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
  await tick();
  const ws = FakeWebSocket.instances[0];
  assert.ok(ws, '内存打包 src/content.js 应建立 WebSocket');
  return { dom, window, timers, ws };
}

test('内存打包 src/content.js：协议 1 原版场景（握手游标/重放闸门/NaN/同 seq 去重/ping-pong）', async () => {
  const { dom, window, ws } = await createBundledContentPage();
  const inputText = () => window.document.getElementById('ksb-input-tokens').textContent;
  try {
    assert.match(ws.url, /\/api\/v1\/ws\?client_id=kimi-statusbar/);
    ws.open();
    ws.message({ type: 'server_hello' });
    const hello = ws.sent.find((f) => f.type === 'client_hello');
    assert.deepEqual(hello.payload.cursors, { s1: { seq: 0 } });
    ws.message({ type: 'ping', payload: { nonce: 'n-1' } });
    assert.deepEqual(ws.sent.find((f) => f.type === 'pong'), { type: 'pong', payload: { nonce: 'n-1' } });

    ws.message({
      type: 'turn.step.completed', session_id: 's1', seq: 6,
      payload: { usage: { input_tokens: 500 } }
    });
    assert.equal(inputText(), '2k', '历史重放不计入计数');
    ws.message({ type: 'ack' });
    ws.message({
      type: 'turn.step.completed', session_id: 'other-session', seq: 7,
      payload: { usage: { input_tokens: 500 } }
    });
    assert.equal(inputText(), '2k', '错会话事件不计入');
    ws.message({
      type: 'turn.step.completed', session_id: 's1', seq: 'not-a-number',
      payload: { usage: { input_tokens: 100 } }
    });
    assert.equal(inputText(), '2.1k');
    ws.message({
      type: 'turn.step.completed', session_id: 's1', seq: 8,
      payload: { usage: { input_tokens: 100 } }
    });
    assert.equal(inputText(), '2.2k');
    const frame = {
      type: 'turn.step.completed', session_id: 's1', seq: 9,
      payload: { usage: { input_tokens: 100 } }
    };
    ws.message(frame);
    ws.message(frame);
    assert.equal(inputText(), '2.3k', '相同 seq 只计一次');
  } finally {
    dom.window.close();
  }
});

test('内存打包 src/content.js：协议 2 原版场景（历史快照/订阅游标/多代理/reset 不双算）', async () => {
  const { dom, window, ws } = await createBundledContentPage();
  const inputText = () => window.document.getElementById('ksb-input-tokens').textContent;
  const outputText = () => window.document.getElementById('ksb-output-tokens').textContent;
  const speedText = () => window.document.getElementById('ksb-speed-val').textContent;
  const step = (stepId, extra = {}) => ({
    kind: 'step', stepId, turnId: 't1', ordinal: 1, state: 'completed',
    usage: { inputOther: 120, inputCacheRead: 80, inputCacheCreation: 0, output: 200 },
    llmTiming: { llmStreamDurationMs: 2_000 },
    ...extra
  });
  const ops = (agentId, values, seq) => ({
    type: 'transcript.ops', session_id: 's1', ...(seq != null ? { seq } : {}),
    payload: {
      agent_id: agentId, seq: 30,
      ops: (Array.isArray(values) ? values : [values]).map((value) => ({ op: 'step.upsert', turnId: 't1', step: value }))
    }
  });
  try {
    ws.open();
    ws.message({ type: 'server_hello', payload: { protocol_version: 2 } });
    const hello = ws.sent.find((frame) => frame.type === 'client_hello');
    const subscription = ws.sent.find((frame) => frame.type === 'subscribe_v2');
    ws.message({ type: 'ack', id: hello.id, code: 0, payload: {} });
    ws.message({
      type: 'transcript.reset', session_id: 's1',
      payload: {
        agent_id: 'main', seq: 20,
        snapshot: { items: [{ kind: 'turn', turnId: 't1', steps: [step('t1.1'), step('t1.2')] }] }
      }
    });
    assert.equal(inputText(), '2k', '历史快照不覆盖快照汇总');
    assert.equal(speedText(), '100tok/s');
    ws.message(ops('main', step('t1.3', {
      usage: { inputOther: 500, inputCacheRead: 100, inputCacheCreation: 0, output: 300 },
      llmTiming: { llmStreamDurationMs: 3_000 }
    })));
    assert.equal(inputText(), '2k', '订阅应答前按重放处理');
    ws.message({ type: 'ack', id: subscription.id, code: 0, payload: { accepted: ['s1'] } });

    const liveStep = step('t1.4', {
      usage: { inputOther: 500, inputCacheRead: 100, inputCacheCreation: 0, output: 300 },
      llmTiming: { llmStreamDurationMs: 3_000 }
    });
    ws.message(ops('main', liveStep, 31));
    ws.message(ops('main', liveStep, 31));
    assert.equal(inputText(), '2.6k');
    assert.equal(outputText(), '1.3k');
    ws.message(ops('agent-1', step('t1.4', {
      usage: { inputOther: 1000, inputCacheRead: 0, inputCacheCreation: 0, output: 50 },
      llmTiming: { llmStreamDurationMs: 1_000 }
    }), 32));
    assert.equal(inputText(), '3.6k', '不同代理相同 stepId 独立计数');

    ws.message({
      type: 'transcript.reset', session_id: 's1',
      payload: {
        agent_id: 'main', seq: 33,
        snapshot: { items: [{ kind: 'turn', turnId: 't1', steps: [step('t1.1'), step('t1.2'), liveStep] }] }
      }
    });
    assert.equal(inputText(), '3.6k', '订阅后的重置快照仍不重复计数');
  } finally {
    dom.window.close();
  }
});

test('内存打包 src/content.js：协议 2 断线重连同帧多 step 补发端到端', async () => {
  const { dom, window, timers, ws } = await createBundledContentPage();
  const inputText = () => window.document.getElementById('ksb-input-tokens').textContent;
  const makeOps = (seq, inputs, tag) => ({
    type: 'transcript.ops', session_id: 's1', seq,
    payload: {
      agent_id: 'main',
      ops: inputs.map((v, idx) => ({
        op: 'step.upsert',
        step: { kind: 'step', stepId: `${tag}-${idx}`, turnId: 't1', state: 'completed', usage: { inputOther: v, output: 0 } }
      }))
    }
  });
  try {
    ws.open();
    ws.message({ type: 'server_hello', payload: { protocol_version: 2 } });
    const sub1 = ws.sent.find((f) => f.type === 'subscribe_v2');
    ws.message({ type: 'ack', id: sub1.id, code: 0 });
    assert.equal(inputText(), '2k');

    // 先实时计一个 seq=50 的 step（inputOther=600），lastUsageSeq 推进到 50
    ws.message(makeOps(50, [600], 'live50'));
    assert.equal(inputText(), '2.6k');

    ws.close();
    // 推进虚拟定时器直到新 WebSocket 建立
    let ws2 = null;
    for (let i = 0; i < 50 && !ws2; i += 1) {
      timers.runNext();
      ws2 = FakeWebSocket.instances.find((item) => item !== ws);
    }
    assert.ok(ws2, '断开后自动建立新连接');
    ws2.open();
    ws2.message({ type: 'server_hello', payload: { protocol_version: 2 } });
    const sub2 = ws2.sent.find((f) => f.type === 'subscribe_v2');

    // 旧水位补发 wsSeq<=50（即便 stepId 未见过）不计；同帧 3 新 step (101) + 下一帧 1 个 (102) 全计
    ws2.message(makeOps(40, [999], 'old40'));
    ws2.message(makeOps(50, [999], 'old50'));
    ws2.message(makeOps(101, [100, 200, 300], 'batch101'));
    ws2.message(makeOps(102, [400], 'batch102'));
    ws2.message(makeOps(101, [100, 200, 300], 'batch101'));
    ws2.message({ type: 'ack', id: sub2.id, code: 0 });

    assert.equal(inputText(), '3.6k', '2600 + (100+200+300+400) = 3600，同帧重复补发不双算');
    ws2.message(makeOps(103, [400], 'live103'));
    assert.equal(inputText(), '4k', 'ack 后实时事件正常继续计入');
  } finally {
    dom.window.close();
  }
});

test('内存打包 src/content.js：协议 3 原版场景（历史快照/实时去重/子代理独立/ping-pong）', async () => {
  const { dom, window, timers, ws } = await createBundledContentPage();
  const usage = { input_other: 120, output: 200, input_cache_read: 80, input_cache_creation: 0 };
  const text = (id) => window.document.getElementById(id).textContent;
  try {
    ws.open();
    let subscription;
    for (let i = 0; i < 20 && !subscription; i += 1) {
      timers.runNext();
      subscription = ws.sent.find((frame) => frame.type === 'subscribe' && frame.request_id);
    }
    assert.ok(subscription);
    ws.message({ type: 'response', request_id: subscription.request_id, code: 0 });
    ws.message({ type: 'agent', session_id: 's1', agent_id: 'main', status: 'idle', model: 'k3' });
    ws.message({
      type: 'turns', session_id: 's1', agent_id: 'main',
      turns: [{
        turn_id: 't1', status: 'ended', outcome: 'completed', duration_ms: 8_000,
        steps: [{ index: 1, outcome: 'completed', usage }],
        items: [{
          item_id: 'assistant-1', type: 'assistant_message', step_index: 1, status: 'ended',
          debug: { timing: { stream_ms: 2_000 } }
        }]
      }]
    });
    assert.equal(text('ksb-input-tokens'), '2k');
    assert.equal(text('ksb-speed-val'), '100tok/s');

    const liveStep = {
      index: 2, outcome: 'completed', ended_at: '2026-01-01T00:00:03.000Z',
      usage: { input_other: 500, output: 300, input_cache_read: 100, input_cache_creation: 0 }
    };
    ws.message({ type: 'turn.updated', session_id: 's1', agent_id: 'main', turn_id: 't1', step: liveStep });
    ws.message({ type: 'turn.updated', session_id: 's1', agent_id: 'main', turn_id: 't1', step: liveStep });
    assert.equal(text('ksb-input-tokens'), '2.6k');
    assert.equal(text('ksb-output-tokens'), '1.3k');

    ws.message({ type: 'ping' });
    assert.deepEqual(ws.sent.at(-1), { type: 'pong' });
  } finally {
    dom.window.close();
  }
});

/* ================= P2-2：局部故障隔离与系统性故障拦截 ================= */

test('P2-2 a: 3 个文件 1 个持续 getFile 失败 -> 其余 2 个新增正常落盘、失败文件保留旧桶 failed:true、connected 仍 true', async (t) => {
  const tree = createThreeSessionTree();
  const { mod, storage } = await loadBg(t);
  await putDirectoryHandle(tree.rootHandle);

  const first = await mod.refreshCliUsage({ force: true });
  assert.equal(first.ok, true, first.error);
  const beforeDaily = storage.data.get('kimiCliUsageDaily');
  assert.equal(sumBucketField(beforeDaily, 'output'), 10 + 20 + 30);

  tree.appendUsage('session_a', 1000, 100);
  tree.appendUsage('session_b', 2000, 200);
  tree.appendUsage('session_c', 3000, 300);
  tree.controls.failGetFile.add('session_a');

  const res = await mod.refreshCliUsage({ force: true });
  assert.equal(res.ok, true, '局部失败应返回 ok:true 而非抛错拒更');
  assert.match(res.error, /1 个文件读取失败，已保留其上次数据/);
  assert.equal(storage.data.get('kimiCliUsageState').connected, true);
  assert.equal(storage.data.get('kimiCliUsageState').scanning, false);
  assert.match(storage.data.get('kimiCliUsageState').error, /1 个文件读取失败/);
  assert.ok(storage.data.get('kimiCliUsageState').lastScannedAt, 'lastScannedAt 正常推进');

  const afterDaily = storage.data.get('kimiCliUsageDaily');
  const afterHourly = storage.data.get('kimiCliUsageHourly');
  // session_a 保留旧 10；session_b/c 计入新增 200+300 -> 总 output = 10+20+200 + 30+300 = 560
  assert.equal(sumBucketField(afterDaily, 'output'), 10 + 220 + 330, '健康文件新增 token 已写入 daily，失败文件旧数据保留');
  assert.equal(sumBucketField(afterHourly, 'output'), sumBucketField(afterDaily, 'output'), 'hourly 同步落盘');

  const index = storage.data.get('kimiCliUsageIndex');
  const failedEntry = Object.entries(index.files).find(([p]) => p.includes('session_a'))[1];
  assert.equal(failedEntry.failed, true, '失败文件 index 桶带 failed:true');
  assert.equal(sumBucketField(failedEntry.daily, 'output'), 10, '失败文件旧桶数据未丢');

  const status = await mod.getCliUsageStatus();
  assert.equal(status.connected, true, 'status.connected 仍为 true，不会因 state.error 误报断连');
  assert.equal(status.canRefresh, true);

  // 恢复 session_a 后再次扫描：failed:true 保证不被 unchanged 短路，把漏掉的增量补回来
  tree.controls.failGetFile.clear();
  const recovered = await mod.refreshCliUsage({ force: true });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.changedFiles, 1, '只有标 failed 的 session_a 需要重扫');
  assert.equal(sumBucketField(storage.data.get('kimiCliUsageDaily'), 'output'), 110 + 220 + 330);
});

test('P2-2 b: 服务端模式局部失败不触发 30s 冷却降级（无目录句柄时也持续走 server 成功）', async (t) => {
  const files = new Map();
  const wirePaths = ['session_s1', 'session_s2', 'session_s3'].map((sid) => `${SESSIONS_DIR}/wd_1/${sid}/agents/main/wire.jsonl`);
  wirePaths.forEach((p, i) => files.set(p, { bytes: usageRecord(BASE_TIME, 100, 10 * (i + 1)), mtime: BASE_TIME }));
  const state = { failPath: null };
  const oldFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = oldFetch; });
  globalThis.fetch = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl));
    if (url.pathname === '/api/v1/meta') return new Response(JSON.stringify({ code: 0, data: { home_dir: HOME_DIR } }), { status: 200 });
    if (url.pathname === '/api/v1/fs:browse') {
      const dir = url.searchParams.get('path') || '';
      const prefix = dir.endsWith('/') ? dir : `${dir}/`;
      const names = new Map();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const seg = rest.split('/')[0];
        if (seg && rest.includes('/')) names.set(seg, `${prefix}${seg}`);
      }
      return new Response(JSON.stringify({ code: 0, data: { path: dir, entries: [...names.entries()].map(([name, p]) => ({ name, path: p, is_dir: true })) } }), { status: 200 });
    }
    if (url.pathname === '/api/v1/fs:content') {
      const abs = url.searchParams.get('path') || '';
      const rec = files.get(abs);
      if (abs === state.failPath && (init.method || 'GET') !== 'HEAD') {
        return new Response('boom', { status: 500 });
      }
      if (!rec) return new Response('nf', { status: 404 });
      const headers = { 'content-length': String(rec.bytes.byteLength), 'last-modified': new Date(rec.mtime).toUTCString() };
      if ((init.method || 'GET') === 'HEAD') return new Response(null, { status: 200, headers });
      const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range || '');
      if (match) return new Response(rec.bytes.subarray(Number(match[1]), Number(match[2]) + 1), { status: 206, headers });
      return new Response(rec.bytes, { status: 200, headers });
    }
    return new Response('nf', { status: 404 });
  };

  const { mod, storage } = await loadBg(t);
  await mod.setCliServerSource({ resume: true });
  await mod.setCliServerSource({ origin: ORIGIN_A, token: 'tok', explicit: true });
  const first = await mod.refreshCliUsage({ force: true });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.mode, 'server');

  // 追加新数据后让其中 1 个文件 GET 失败
  const w0 = wirePaths[0];
  files.get(w0).bytes = Buffer.concat([files.get(w0).bytes, usageRecord(BASE_TIME + 1000, 50, 500)]);
  files.get(w0).mtime += 10_000;
  const w1 = wirePaths[1];
  files.get(w1).bytes = Buffer.concat([files.get(w1).bytes, usageRecord(BASE_TIME + 1000, 50, 700)]);
  files.get(w1).mtime += 10_000;
  state.failPath = w0;

  const partial = await mod.refreshCliUsage({ force: true });
  assert.equal(partial.ok, true, '服务端局部失败应直接成功落盘而非回退');
  assert.equal(partial.mode, 'server');
  assert.match(storage.data.get('kimiCliUsageState').error, /1 个文件读取失败/);
  // w0 旧 10 保留（新增 500 未读入），w1 = 20+700=720，w2 = 30 -> 合计 760
  assert.equal(sumBucketField(storage.data.get('kimiCliUsageDaily'), 'output'), 10 + 720 + 30);

  // 立即再次刷新：若进入 30s 冷却且无目录句柄，会跳过 server 直接报 CLI_NOT_CONNECTED
  const again = await mod.refreshCliUsage({ force: true });
  assert.equal(again.ok, true, '不得进入 serverFailureCooldownUntil 30s 冷却');
  assert.equal(again.mode, 'server');
});

test('P2-2 c: 全部文件读取失败时抛错拒更，不覆盖旧 daily/hourly/index 缓存', async (t) => {
  const tree = createThreeSessionTree();
  const { mod, storage } = await loadBg(t);
  await putDirectoryHandle(tree.rootHandle);

  const first = await mod.refreshCliUsage({ force: true });
  assert.equal(first.ok, true);
  const goodDaily = storage.data.get('kimiCliUsageDaily');
  const goodHourly = storage.data.get('kimiCliUsageHourly');
  const goodIndex = storage.data.get('kimiCliUsageIndex');
  const goodLastScannedAt = storage.data.get('kimiCliUsageState').lastScannedAt;

  tree.appendUsage('session_a', 100, 1000);
  tree.controls.failGetFile = new Set(['session_a', 'session_b', 'session_c']);
  const failed = await mod.refreshCliUsage({ force: true });
  assert.equal(failed.ok, false, '全部文件失败必须拒更');
  assert.deepEqual(storage.data.get('kimiCliUsageDaily'), goodDaily, 'DAILY 未被覆盖');
  assert.deepEqual(storage.data.get('kimiCliUsageHourly'), goodHourly, 'HOURLY 未被覆盖');
  assert.deepEqual(storage.data.get('kimiCliUsageIndex'), goodIndex, 'INDEX 未被覆盖');
  assert.equal(storage.data.get('kimiCliUsageState').lastScannedAt, goodLastScannedAt);
  assert.equal(storage.data.get('kimiCliUsageState').scanning, false);
});

test('P2-2 d: listWireFiles 的 agents 目录仅 NotFoundError/404 跳过，权限/IO/5xx 错误向上抛并保留缓存', async (t) => {
  const tree = createThreeSessionTree();
  const { mod, storage } = await loadBg(t);
  const { scanSessionsDirectory } = mod.usage;

  // 2 个正常 session + 1 个 NotFoundError -> 只列到 2 个文件，扫描成功
  tree.controls.agentsError.set('session_c', Object.assign(new Error('no agents'), { name: 'NotFoundError' }));
  let result = await scanSessionsDirectory(tree.rootHandle, null);
  assert.equal(result.fileCount, 2);
  assert.equal(result.skippedFiles, 0);

  tree.controls.agentsError.set('session_c', Object.assign(new Error('404'), { status: 404 }));
  result = await scanSessionsDirectory(tree.rootHandle, null);
  assert.equal(result.fileCount, 2);

  tree.controls.agentsError.set('session_c', Object.assign(new Error('404'), { code: 404 }));
  result = await scanSessionsDirectory(tree.rootHandle, null);
  assert.equal(result.fileCount, 2);

  for (const err of [
    Object.assign(new Error('denied'), { name: 'SecurityError' }),
    Object.assign(new Error('io'), { status: 500 }),
    new Error('EIO')
  ]) {
    tree.controls.agentsError.set('session_c', err);
    await assert.rejects(() => scanSessionsDirectory(tree.rootHandle, null), (e) => e === err);
  }

  // 经 refreshCliUsage：非 404 的 agents 错误使整次扫描失败并保留旧缓存
  tree.controls.agentsError.clear();
  await putDirectoryHandle(tree.rootHandle);
  const first = await mod.refreshCliUsage({ force: true });
  assert.equal(first.ok, true);
  const goodDaily = storage.data.get('kimiCliUsageDaily');
  tree.controls.agentsError.set('session_c', Object.assign(new Error('denied'), { name: 'SecurityError' }));
  const failed = await mod.refreshCliUsage({ force: true });
  assert.equal(failed.ok, false, 'agents 权限错误不得静默漏批后覆盖缓存');
  assert.deepEqual(storage.data.get('kimiCliUsageDaily'), goodDaily);
});

test('P2-2 e: 大面积失败阈值（>20 且占 fileCount 比例 >50%）拒更', async (t) => {
  // 30 个 session，其中 25 个 getFile 失败 -> failureCount=25 > 20 且 25/30 > 0.5 -> 拒更
  const sessions = Array.from({ length: 30 }, (_, i) => `session_${String(i).padStart(3, '0')}`);
  const workspaceHandle = {
    name: 'wd_1', kind: 'directory',
    async *entries() {
      for (const name of sessions) {
        yield [name, {
          name, kind: 'directory',
          async getDirectoryHandle() {
            return {
              name: 'agents', kind: 'directory',
              async *entries() {
                yield ['main', {
                  name: 'main', kind: 'directory',
                  async getFileHandle() {
                    return {
                      name: 'wire.jsonl', kind: 'file',
                      async getFile() {
                        if (Number(name.slice(8)) < 25) throw new Error('mass failure');
                        return {
                          size: 1, lastModified: 1,
                          slice: () => ({ arrayBuffer: async () => new Uint8Array(1).buffer })
                        };
                      }
                    };
                  }
                }];
              }
            };
          }
        }];
      }
    }
  };
  const rootHandle = {
    name: 'sessions', kind: 'directory',
    queryPermission: async () => 'granted',
    async *entries() { yield ['wd_1', workspaceHandle]; }
  };
  const { mod, storage } = await loadBg(t);
  await putDirectoryHandle(rootHandle);

  // 首次扫描 previousFileCount=0，但 25/30 满足 failureCount > 20 且占比 > 50% -> 仍拒更
  const first = await mod.refreshCliUsage({ force: true });
  assert.equal(first.ok, false, '大面积失败（25/30）无论是否首次都应拒更');
  assert.equal(storage.data.get('kimiCliUsageIndex'), undefined);
});
