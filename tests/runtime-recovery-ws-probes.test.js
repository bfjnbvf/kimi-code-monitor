// WebSocket 达到最大重连次数后的低频探测与恢复回归：
// - 探测定时器到点必须真正创建 WebSocket，失败后再排 60s 探测，成功后恢复正常退避；
// - 等待探测期间 isIdle() 保持 false，路由轮询不会绕过 60s 低频节奏；
// - 页面恢复可见 / 会话重新激活会重置退避并立即连接；dispose 清理可见性监听。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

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

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  message(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  close() {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1006, reason: '' });
  }
}

function installFakeTimers(target) {
  let nextId = 1;
  const timers = [];
  const state = { now: 1_000_000 };
  const realSetTimeout = target.setTimeout;
  const realClearTimeout = target.clearTimeout;
  const realDateNow = target.Date.now;

  target.setTimeout = (cb, delay = 0) => {
    const timer = { id: nextId++, cb, at: state.now + Math.max(0, delay) };
    timers.push(timer);
    return timer.id;
  };
  target.clearTimeout = (id) => {
    const index = timers.findIndex((timer) => timer.id === id);
    if (index >= 0) timers.splice(index, 1);
  };
  target.Date.now = () => state.now;

  function advance(ms) {
    const end = state.now + ms;
    while (true) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      state.now = Math.max(state.now, next.at);
      next.cb();
    }
    state.now = end;
  }

  function advanceUntil(predicate, maxMs) {
    const end = state.now + maxMs;
    while (!predicate() && state.now < end) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      state.now = Math.max(state.now, next.at);
      next.cb();
    }
    return predicate();
  }

  return {
    state,
    advance,
    advanceUntil,
    restore() {
      target.setTimeout = realSetTimeout;
      target.clearTimeout = realClearTimeout;
      target.Date.now = realDateNow;
    }
  };
}

async function createUnitSession() {
  const documentMock = new globalThis.EventTarget();
  documentMock.hidden = false;
  const addedListeners = [];
  const removedListeners = [];
  const origAdd = documentMock.addEventListener.bind(documentMock);
  const origRemove = documentMock.removeEventListener.bind(documentMock);
  documentMock.addEventListener = (type, fn, opts) => {
    if (type === 'visibilitychange') addedListeners.push(fn);
    return origAdd(type, fn, opts);
  };
  documentMock.removeEventListener = (type, fn, opts) => {
    if (type === 'visibilitychange') removedListeners.push(fn);
    return origRemove(type, fn, opts);
  };

  const previous = {
    chrome: globalThis.chrome,
    document: globalThis.document,
    location: globalThis.location,
    WebSocket: globalThis.WebSocket,
    ResizeObserver: globalThis.ResizeObserver
  };
  globalThis.chrome = { runtime: { getURL: (p) => p } };
  globalThis.document = documentMock;
  globalThis.location = { protocol: 'http:', host: '127.0.0.1:58627', pathname: '/sessions/s1' };
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket;
  const timers = installFakeTimers(globalThis);

  let createWebSocketSession;
  let panel;
  try {
    const [sessionModule, panelModule] = await Promise.all([
      import('../src/content/websocket-session.js'),
      import('../src/content/panel-state.js')
    ]);
    createWebSocketSession = sessionModule.createWebSocketSession;
    panel = panelModule.panel;
    panel.metrics.agentStatus = 'idle';
  } catch (error) {
    timers.restore();
    globalThis.chrome = previous.chrome;
    globalThis.document = previous.document;
    globalThis.location = previous.location;
    globalThis.WebSocket = previous.WebSocket;
    globalThis.ResizeObserver = previous.ResizeObserver;
    throw error;
  }
  const hints = [];
  let disposed = false;
  let sessionId = 's1';
  const conn = createWebSocketSession({
    isDisposed: () => disposed,
    getToken: () => 'test-token',
    getSessionId: () => sessionId,
    setConnectionHint: (hint) => hints.push(hint),
    handleAgentStatus: () => {},
    scheduleCliUsageRefresh: () => {}
  });

  return {
    conn,
    hints,
    timers,
    documentMock,
    addedListeners,
    removedListeners,
    panel,
    setSessionId: (next) => {
      sessionId = next;
      globalThis.location.pathname = `/sessions/${next}`;
    },
    async cleanup() {
      conn.dispose();
      timers.restore();
      globalThis.chrome = previous.chrome;
      globalThis.document = previous.document;
      globalThis.location = previous.location;
      globalThis.WebSocket = previous.WebSocket;
      globalThis.ResizeObserver = previous.ResizeObserver;
    }
  };
}

// 连续失败 10 次（初始连接 + 9 次正常退避重连均失败），进入 60s 低频探测等待
function driveToMaxReconnects(ctx) {
  const startCount = FakeWebSocket.instances.length;
  ctx.conn.connect();
  assert.equal(ctx.conn.isIdle(), false, '连接建立中不是空闲');
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const before = FakeWebSocket.instances.length;
    const current = FakeWebSocket.instances.at(-1);
    current.close();
    assert.equal(ctx.conn.isIdle(), false, '退避/探测定时器挂起时不是空闲');
    if (attempt < 10) {
      const created = ctx.timers.advanceUntil(() => FakeWebSocket.instances.length > before, 40_000);
      assert.ok(created, `第 ${attempt} 次失败后应在正常退避内重连`);
    }
  }
  assert.equal(FakeWebSocket.instances.length - startCount, 10, '10 次尝试全部失败');
  assert.match(ctx.hints.at(-1), /暂停自动重连/);
}

test('超过最大重连后：60s 探测真正建连，失败再排 60s 探测，成功恢复正常状态与退避', async () => {
  const ctx = await createUnitSession();
  try {
    assert.equal(ctx.conn.isIdle(), true, '未连接且无定时器时为空闲');
    driveToMaxReconnects(ctx);

    // 前 59s 只有路由/看门狗之外不应新建连接；60s 到点必须真正发起探测连接
    ctx.timers.advance(59_000);
    assert.equal(FakeWebSocket.instances.length, 10, '60s 探测未到点不新建连接');
    assert.equal(ctx.conn.isIdle(), false);

    ctx.timers.advance(1_000);
    assert.equal(FakeWebSocket.instances.length, 11, '60s 探测到点必须真正创建 WebSocket');
    const probe1 = FakeWebSocket.instances.at(-1);
    assert.equal(ctx.conn.isIdle(), false, '探测连接中不是空闲');

    // 探测失败：重新进入 60s 低频探测，而不是放弃或高频重连
    probe1.close();
    assert.match(ctx.hints.at(-1), /暂停自动重连/);
    assert.equal(ctx.conn.isIdle(), false);
    ctx.timers.advance(59_000);
    assert.equal(FakeWebSocket.instances.length, 11, '失败后的下一轮探测同样等待 60s');
    ctx.timers.advance(1_000);
    assert.equal(FakeWebSocket.instances.length, 12, '失败后下一轮探测仍会真正建连');

    // 探测成功：server_hello 恢复在线状态与正常重连节奏
    const probe2 = FakeWebSocket.instances.at(-1);
    probe2.open();
    probe2.message({ type: 'server_hello' });
    probe2.message({ type: 'ack' });
    assert.equal(ctx.hints.at(-1), 'Kimi Status 已连接');
    assert.equal(ctx.panel.metrics.agentStatus, 'idle', '重连成功后从 offline 恢复为 idle');
    assert.equal(ctx.conn.isIdle(), false);

    // 再次断线：已恢复正常指数退避（attempt=1 → 4.8~7.2s），不再等 60s
    const before = FakeWebSocket.instances.length;
    probe2.close();
    ctx.timers.advance(4_000);
    assert.equal(FakeWebSocket.instances.length, before, '正常退避带抖动，不在 4s 内抢连');
    const reconnected = ctx.timers.advanceUntil(() => FakeWebSocket.instances.length > before, 6_000);
    assert.ok(reconnected, '恢复成功后再次断线应在数秒内正常重连，而非等待 60s');
  } finally {
    await ctx.cleanup();
  }
});

test('协议 3 探测握手成功同样重置重连计数并恢复正常退避', async () => {
  const ctx = await createUnitSession();
  try {
    driveToMaxReconnects(ctx);
    ctx.timers.advance(60_000);
    const probe = FakeWebSocket.instances.at(-1);
    assert.equal(FakeWebSocket.instances.length, 11);
    probe.open();
    ctx.timers.advance(500);
    const subscribe = probe.sent.find((frame) => frame.type === 'subscribe' && frame.request_id);
    assert.ok(subscribe, '协议 3 探测应发出订阅');
    probe.message({ type: 'response', request_id: subscribe.request_id, code: 0 });
    assert.equal(ctx.hints.at(-1), 'Kimi Status 已连接');
    assert.equal(ctx.panel.metrics.agentStatus, 'idle');

    const before = FakeWebSocket.instances.length;
    probe.close();
    assert.ok(ctx.timers.advanceUntil(() => FakeWebSocket.instances.length > before, 10_000));
  } finally {
    await ctx.cleanup();
  }
});

test('页面恢复可见时重置上限探测等待并立即连接，dispose 移除可见性监听', async () => {
  const ctx = await createUnitSession();
  try {
    driveToMaxReconnects(ctx);
    ctx.timers.advance(10_000);
    assert.equal(FakeWebSocket.instances.length, 10);

    ctx.documentMock.hidden = true;
    ctx.documentMock.dispatchEvent(new globalThis.Event('visibilitychange'));
    assert.equal(FakeWebSocket.instances.length, 10, '页面隐藏时不主动探测');

    ctx.documentMock.hidden = false;
    ctx.documentMock.dispatchEvent(new globalThis.Event('visibilitychange'));
    assert.equal(FakeWebSocket.instances.length, 11, '恢复可见应立即重置并建连，不等剩余 50s');
    const socket = FakeWebSocket.instances.at(-1);
    socket.open();
    socket.message({ type: 'server_hello' });
    socket.message({ type: 'ack' });
    assert.equal(ctx.hints.at(-1), 'Kimi Status 已连接');

    ctx.conn.dispose();
    assert.equal(ctx.conn.isIdle(), true, 'dispose 后无连接无定时器');
    assert.deepEqual(ctx.removedListeners, ctx.addedListeners, 'dispose 应移除 visibilitychange 监听');
    const count = FakeWebSocket.instances.length;
    ctx.documentMock.dispatchEvent(new globalThis.Event('visibilitychange'));
    ctx.timers.advance(120_000);
    assert.equal(FakeWebSocket.instances.length, count, 'dispose 后不再响应可见性或旧定时器');
  } finally {
    await ctx.cleanup();
  }
});

test('会话重新激活（disconnect + resetCursors + connect）与主动 connect 均取消挂起探测且不留重复连接', async () => {
  const ctx = await createUnitSession();
  try {
    driveToMaxReconnects(ctx);
    ctx.conn.disconnect();
    assert.equal(ctx.conn.isIdle(), true, 'disconnect 清除探测定时器后回到空闲');
    ctx.setSessionId('s2');
    ctx.conn.resetCursors();
    ctx.conn.connect();
    assert.equal(FakeWebSocket.instances.length, 11, '会话激活立即建连');
    const active = FakeWebSocket.instances.at(-1);
    active.open();
    active.message({ type: 'server_hello' });
    active.message({ type: 'ack' });
    ctx.timers.advance(120_000);
    assert.equal(FakeWebSocket.instances.length, 11, '旧探测定时器已取消，不会重复建连');

    // 直接在探测等待中调用主动 connect：同样取消旧探测定时器
    ctx.conn.disconnect();
    driveToMaxReconnects(ctx);
    ctx.conn.connect();
    assert.equal(FakeWebSocket.instances.length, 22);
    const manual = FakeWebSocket.instances.at(-1);
    manual.open();
    manual.message({ type: 'server_hello' });
    manual.message({ type: 'ack' });
    ctx.timers.advance(120_000);
    assert.equal(FakeWebSocket.instances.length, 22);
  } finally {
    await ctx.cleanup();
  }
});

test('集成（dist/content.js）：探测等待期间路由轮询不绕过 60s 节奏，可见性与切换会话立即恢复', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><aside class="side"><div class="col"><div class="side-footer"></div></div></aside></body></html>', {
    url: 'http://localhost:3000/sessions/s1',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  try {
    FakeWebSocket.instances = [];
    window.WebSocket = FakeWebSocket;
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.chrome = {
      runtime: {
        id: 'ws-probe-it',
        getURL: (p) => `chrome-extension://ws/${p}`,
        sendMessage: async () => ({ ok: false }),
        onMessage: { addListener() {}, removeListener() {} }
      },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener() {}, removeListener() {} }
      }
    };
    window.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { usage: { input_tokens: 100, output_tokens: 50 }, last_seq: 1, busy: false } }),
      text: async () => ''
    });
    const timers = installFakeTimers(window);
    window.localStorage.setItem('kimi-web.server-credential', JSON.stringify({ credential: 'tok' }));
    window.localStorage.setItem('kimi-locale', 'zh');

    const script = window.document.createElement('script');
    script.textContent = fs.readFileSync(path.join(ROOT, 'dist', 'content.js'), 'utf8');
    window.document.body.appendChild(script);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const initial = FakeWebSocket.instances[0];
    assert.ok(initial);
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const before = FakeWebSocket.instances.length;
      FakeWebSocket.instances.at(-1).close();
      if (attempt < 10) {
        assert.ok(timers.advanceUntil(() => FakeWebSocket.instances.length > before, 40_000));
      }
    }
    assert.equal(FakeWebSocket.instances.length, 10);
    assert.match(window.document.getElementById('ksb-widget').title, /暂停自动重连/);

    // 30s 内路由每秒轮询一次：isIdle() 为 false，轮询不得每秒新建连接绕过低频探测
    timers.advance(30_000);
    assert.equal(FakeWebSocket.instances.length, 10, '路由轮询不得绕过 60s 探测等待');

    // 恢复可见：立即探测建连
    let hidden = true;
    Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => hidden });
    hidden = false;
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    assert.equal(FakeWebSocket.instances.length, 11, '恢复可见立即触发探测建连');
    const visibleProbe = FakeWebSocket.instances.at(-1);
    visibleProbe.open();
    visibleProbe.message({ type: 'server_hello' });
    visibleProbe.message({ type: 'ack' });
    assert.equal(window.document.getElementById('ksb-widget').title, 'Kimi Status 已连接');

    // 再次打到上限后切换会话：startSession 立即重置并连接新会话
    visibleProbe.close();
    for (let attempt = 2; attempt <= 10; attempt += 1) {
      const before = FakeWebSocket.instances.length;
      assert.ok(timers.advanceUntil(() => FakeWebSocket.instances.length > before, 40_000));
      FakeWebSocket.instances.at(-1).close();
    }
    assert.match(window.document.getElementById('ksb-widget').title, /暂停自动重连/);
    const beforeSwitch = FakeWebSocket.instances.length;
    window.history.pushState({}, '', '/sessions/s2');
    timers.advance(1_100);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    timers.advance(1_100);
    assert.ok(FakeWebSocket.instances.length > beforeSwitch, '切换会话后无需等待 60s 即恢复连接');
  } finally {
    dom.window.close();
  }
});
