// WS 状态机行为测试：在 jsdom 里运行真实构建产物 dist/content.js，
// 用假 WebSocket + 虚拟定时器驱动协议事件，验证 P0 修复的正确性行为：
// 握手游标、session 闸门、NaN 序号防线、重放闸门、durable 去重、重连上限。
// 跑之前需要 dist/ 已构建（npm test 会先执行 build）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_ID = 's1';
const PAGE_HTML = `<!DOCTYPE html><html><body>
  <aside class="side"><div class="col"><div class="side-footer"></div></div></aside>
</body></html>`;

/* ---------- 测试替身 ---------- */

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
FakeWebSocket.instances = [];

// 虚拟定时器：模块里的 setTimeout/setInterval 全部入队，由测试手动推进
function installFakeTimers(window) {
  let nextId = 1;
  const timers = [];
  const state = { now: 1_000_000 };

  window.setTimeout = (cb, delay = 0) => {
    const t = { id: nextId++, cb, at: state.now + delay, interval: 0 };
    timers.push(t);
    return t.id;
  };
  window.setInterval = (cb, delay = 0) => {
    const t = { id: nextId++, cb, at: state.now + delay, interval: delay };
    timers.push(t);
    return t.id;
  };
  const clear = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  window.clearTimeout = clear;
  window.clearInterval = clear;
  window.requestAnimationFrame = (cb) => window.setTimeout(() => cb(state.now), 16);
  window.Date.now = () => state.now;

  // 执行下一个到期定时器；返回是否执行了
  function runNext() {
    if (!timers.length) return false;
    timers.sort((a, b) => a.at - b.at);
    const t = timers.shift();
    state.now = Math.max(state.now, t.at);
    if (t.interval) {
      t.at = state.now + t.interval;
      timers.push(t);
    }
    t.cb();
    return true;
  }

  // 下一个待执行定时器的虚拟时刻；无定时器时为 Infinity
  function nextAt() {
    if (!timers.length) return Infinity;
    return timers.reduce((min, t) => Math.min(min, t.at), Infinity);
  }

  return { runNext, state, nextAt };
}

/* ---------- 页面装配 ---------- */

async function createSessionPage() {
  const dom = new JSDOM(PAGE_HTML, {
    url: `http://localhost:3000/sessions/${SESSION_ID}`,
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
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // 快照：input 2000 / output 1000 / last_seq 5
  window.fetch = async (url) => {
    assert.match(String(url), new RegExp(`/api/v1/sessions/${SESSION_ID}`));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          usage: { input_tokens: 2000, output_tokens: 1000 },
          last_seq: 5,
          busy: false
        }
      }),
      text: async () => ''
    };
  };
  const timers = installFakeTimers(window);
  window.localStorage.setItem(
    'kimi-web.server-credential',
    JSON.stringify({ credential: 'test-token' })
  );
  // i18n 跟随 Kimi Web 语言设置：测试环境锁定中文，断言不受 jsdom 默认英文影响
  window.localStorage.setItem('kimi-locale', 'zh');

  const script = window.document.createElement('script');
  script.textContent = fs.readFileSync(path.join(ROOT, 'dist', 'content.js'), 'utf8');
  window.document.body.appendChild(script);

  // 用真实宏任务等 activatePage 的异步链（fetch/storage 都是 Promise）落地
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
  await tick();

  const ws = FakeWebSocket.instances[0];
  assert.ok(ws, '快照成功后应建立 WebSocket');
  return { dom, window, timers, ws };
}

function inputText(window) {
  return window.document.getElementById('ksb-input-tokens').textContent;
}

// 握手并放行到实时事件阶段（ack 之后）
function handshake(ws) {
  ws.open();
  ws.message({ type: 'server_hello' });
  ws.message({ type: 'ack' });
}

/* ---------- 用例 ---------- */

test('握手：快照游标带进 client_hello，ping 回应 pong', async () => {
  const { dom, window, ws } = await createSessionPage();
  try {
    assert.match(ws.url, /\/api\/v1\/ws\?client_id=kimi-statusbar/);
    // protocols 数组诞生于 jsdom realm，与 Node 数组 prototype 不同，逐元素比较
    assert.equal(ws.protocols.length, 1);
    assert.equal(ws.protocols[0], 'kimi-code.bearer.test-token');
    assert.equal(inputText(window), '2k', '快照数据应渲染到面板');

    ws.open();
    ws.message({ type: 'server_hello' });
    const hello = ws.sent.find((f) => f.type === 'client_hello');
    assert.ok(hello, 'server_hello 后应发送 client_hello');
    assert.deepEqual(hello.payload.subscriptions, [SESSION_ID]);
    // 首次订阅游标固定为 0（换取历史重放填充折线样本）
    assert.deepEqual(hello.payload.cursors, { [SESSION_ID]: { seq: 0 } });

    ws.message({ type: 'ping', payload: { nonce: 'n-1' } });
    const pong = ws.sent.find((f) => f.type === 'pong');
    assert.deepEqual(pong, { type: 'pong', payload: { nonce: 'n-1' } });
  } finally {
    dom.window.close();
  }
});

test('session 闸门：其他会话的事件一律不计入', async () => {
  const { dom, window, ws } = await createSessionPage();
  try {
    handshake(ws);
    ws.message({
      type: 'turn.step.completed',
      session_id: 'other-session',
      seq: 6,
      payload: { usage: { input_tokens: 500 } }
    });
    assert.equal(inputText(window), '2k', '错会话事件不得改变计数');
  } finally {
    dom.window.close();
  }
});

test('重放闸门：ack 之前的历史 step 只进样本不进计数，ack 之后才计数', async () => {
  const { dom, window, ws } = await createSessionPage();
  try {
    ws.open();
    ws.message({ type: 'server_hello' });
    // 还在 awaitingAck：历史重放（游标 0）不计数
    ws.message({
      type: 'turn.step.completed',
      session_id: SESSION_ID,
      seq: 6,
      payload: { usage: { input_tokens: 500 } }
    });
    assert.equal(inputText(window), '2k', '重放事件不得计入');

    ws.message({ type: 'ack' });
    ws.message({
      type: 'turn.step.completed',
      session_id: SESSION_ID,
      seq: 7,
      payload: { usage: { input_tokens: 500 } }
    });
    assert.equal(inputText(window), '2.5k', 'ack 后的实时事件必须计入');
  } finally {
    dom.window.close();
  }
});

test('NaN 序号防线：非法 seq 不污染游标，后续事件仍正常去重', async () => {
  const { dom, window, ws } = await createSessionPage();
  try {
    handshake(ws);
    // 非法 seq：事件处理，但游标不动
    ws.message({
      type: 'turn.step.completed',
      session_id: SESSION_ID,
      seq: 'not-a-number',
      payload: { usage: { input_tokens: 100 } }
    });
    assert.equal(inputText(window), '2.1k', '非法 seq 的事件本身应被处理');

    // 后续正常 seq 事件必须仍然生效（若游标被 NaN 污染，这里会被错误跳过）
    ws.message({
      type: 'turn.step.completed',
      session_id: SESSION_ID,
      seq: 8,
      payload: { usage: { input_tokens: 100 } }
    });
    assert.equal(inputText(window), '2.2k', '游标未被污染，正常事件继续计入');
  } finally {
    dom.window.close();
  }
});

test('durable 去重：ack 后相同 seq 的事件不重复计数', async () => {
  const { dom, window, ws } = await createSessionPage();
  try {
    handshake(ws);
    const frame = {
      type: 'turn.step.completed',
      session_id: SESSION_ID,
      seq: 9,
      payload: { usage: { input_tokens: 100 } }
    };
    ws.message(frame);
    ws.message(frame);
    assert.equal(inputText(window), '2.1k', '相同 seq 只计一次');
  } finally {
    dom.window.close();
  }
});

test('重连上限：连续失败达到上限后转入 60s 低频探测，探测失败续排、成功恢复正常重连', async () => {
  const { dom, window, timers, ws } = await createSessionPage();
  try {
    handshake(ws);
    const initialCount = FakeWebSocket.instances.length;

    // 按虚拟时间推进，避免 1s 路由轮询等周期定时器耗尽步数上限
    const pumpUntil = (predicate, maxMs) => {
      const deadline = timers.state.now + maxMs;
      while (!predicate()) {
        const next = timers.nextAt();
        if (next > deadline) break;
        if (!timers.runNext()) break;
      }
      return predicate();
    };

    // 连续 10 次失败（初始连接 + 9 次正常退避重连）：每次都在正常退避窗口内新建连接
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const before = FakeWebSocket.instances.length;
      const current = FakeWebSocket.instances.at(-1);
      if (current && current.readyState !== FakeWebSocket.CLOSED) current.close();
      if (attempt < 10) {
        assert.ok(
          pumpUntil(() => FakeWebSocket.instances.length > before, 40_000),
          `第 ${attempt} 次失败后应正常退避重连`
        );
      }
    }
    // 初始连接即第 1 次尝试，10 次失败 = 初始 + 9 次退避重连
    assert.equal(FakeWebSocket.instances.length - initialCount, 9);
    assert.match(
      window.document.getElementById('ksb-widget').title,
      /暂停自动重连/,
      '达到上限后应提示已暂停自动重连'
    );

    // 上限后进入 60s 低频探测：前 59s 路由轮询不新建连接，60s 到点真正发起探测连接
    const cappedCount = FakeWebSocket.instances.length;
    pumpUntil(() => false, 59_000);
    assert.equal(FakeWebSocket.instances.length, cappedCount, '60s 探测未到点不新建连接');
    assert.ok(
      pumpUntil(() => FakeWebSocket.instances.length > cappedCount, 6_000),
      '60s 探测到点必须真正建立连接'
    );

    // 探测失败：继续排下一轮 60s 探测，而不是永久放弃或高频重连
    FakeWebSocket.instances.at(-1).close();
    assert.match(window.document.getElementById('ksb-widget').title, /暂停自动重连/);
    const afterFailedProbe = FakeWebSocket.instances.length;
    pumpUntil(() => false, 59_000);
    assert.equal(FakeWebSocket.instances.length, afterFailedProbe, '探测失败后同样等待 60s');
    assert.ok(
      pumpUntil(() => FakeWebSocket.instances.length > afterFailedProbe, 6_000),
      '下一轮探测仍会真正建立连接'
    );

    // 探测成功：恢复已连接状态；再次断线回到数秒级正常退避而非 60s 探测
    const recovered = FakeWebSocket.instances.at(-1);
    handshake(recovered);
    assert.equal(window.document.getElementById('ksb-widget').title, 'Kimi Status 已连接');
    const beforeReconnect = FakeWebSocket.instances.length;
    recovered.close();
    pumpUntil(() => false, 4_000);
    assert.equal(FakeWebSocket.instances.length, beforeReconnect);
    assert.ok(
      pumpUntil(() => FakeWebSocket.instances.length > beforeReconnect, 10_000),
      '恢复成功后再次断线应在正常退避内重连'
    );
  } finally {
    dom.window.close();
  }
});


test('协议 2：网页与桌面共用转录适配，握手应答不提前放行实时计数', async () => {
  const { dom, window, ws } = await createSessionPage();
  const step = (stepId, extra = {}) => ({
    kind: 'step', stepId, turnId: 't1', ordinal: 1, state: 'completed',
    usage: { inputOther: 120, inputCacheRead: 80, inputCacheCreation: 0, output: 200 },
    llmTiming: { llmStreamDurationMs: 2_000 },
    ...extra
  });
  const ops = (agentId, value) => ({
    type: 'transcript.ops', session_id: SESSION_ID,
    payload: { agent_id: agentId, seq: 30, ops: [{ op: 'step.upsert', turnId: 't1', step: value }] }
  });
  const text = (id) => window.document.getElementById(id).textContent;
  try {
    ws.open();
    ws.message({ type: 'server_hello', payload: { protocol_version: 2 } });
    const hello = ws.sent.find((frame) => frame.type === 'client_hello');
    const subscription = ws.sent.find((frame) => frame.type === 'subscribe_v2');
    assert.deepEqual(hello.payload, { client_id: 'kimi-statusbar' });
    assert.deepEqual(subscription.payload, {
      session_id: SESSION_ID, transcript: { '*': 'block' }
    });

    ws.message({ type: 'ack', id: hello.id, code: 0, payload: {} });
    ws.message({
      type: 'transcript.reset', session_id: SESSION_ID,
      payload: {
        agent_id: 'main', seq: 20,
        snapshot: { items: [{ kind: 'turn', turnId: 't1', steps: [step('t1.1'), step('t1.2')] }] }
      }
    });
    assert.equal(inputText(window), '2k', '历史快照不覆盖快照汇总');
    assert.equal(text('ksb-output-tokens'), '1k');
    assert.equal(text('ksb-speed-val'), '100tok/s', '网页端复用 llmTiming 速度样本');

    ws.message(ops('main', step('t1.3', {
      usage: { inputOther: 500, inputCacheRead: 100, inputCacheCreation: 0, output: 300 },
      llmTiming: { llmStreamDurationMs: 3_000 }
    })));
    assert.equal(inputText(window), '2k', '订阅应答前仍按重放处理');

    ws.message({ type: 'ack', id: subscription.id, code: 0, payload: { accepted: [SESSION_ID] } });
    const liveStep = step('t1.4', {
      usage: { inputOther: 500, inputCacheRead: 100, inputCacheCreation: 0, output: 300 },
      llmTiming: { llmStreamDurationMs: 3_000 }
    });
    ws.message(ops('main', liveStep));
    ws.message(ops('main', liveStep));
    assert.equal(inputText(window), '2.6k', '订阅应答后的实时步骤只累计一次');
    assert.equal(text('ksb-output-tokens'), '1.3k');

    ws.message(ops('agent-1', step('t1.4', {
      usage: { inputOther: 1000, inputCacheRead: 0, inputCacheCreation: 0, output: 50 },
      llmTiming: { llmStreamDurationMs: 1_000 }
    })));
    assert.equal(inputText(window), '3.6k', '不同代理的相同 stepId 独立计数');
    assert.equal(text('ksb-output-tokens'), '1.4k');

    ws.message({
      type: 'transcript.reset', session_id: SESSION_ID,
      payload: {
        agent_id: 'main', seq: 31,
        snapshot: { items: [{ kind: 'turn', turnId: 't1', steps: [step('t1.1'), step('t1.2'), liveStep] }] }
      }
    });
    assert.equal(inputText(window), '3.6k', '订阅后的重置快照仍不重复计数');
    assert.equal(text('ksb-output-tokens'), '1.4k');
  } finally {
    dom.window.close();
  }
});


test('协议 3：无旧握手时订阅，历史不双算，实时速度与子代理正常', async () => {
  const { dom, window, timers, ws } = await createSessionPage();
  const usage = { input_other: 120, output: 200, input_cache_read: 80, input_cache_creation: 0 };
  const text = (id) => window.document.getElementById(id).textContent;
  try {
    ws.open();
    let subscription;
    for (let i = 0; i < 20 && !subscription; i += 1) {
      timers.runNext();
      subscription = ws.sent.find((frame) => frame.type === 'subscribe' && frame.request_id);
    }
    assert.ok(subscription, '旧握手缺席后应发送新版订阅');
    assert.equal(subscription.session_id, SESSION_ID);
    assert.deepEqual(subscription.agent_ids, ['main']);
    assert.equal(subscription.debug_context, true, '协议 3 订阅应开启 debug_context 以获取实测计时');
    assert.equal(ws.sent.some((frame) => frame.type === 'client_hello'), false);

    ws.message({ type: 'response', request_id: subscription.request_id, code: 0 });
    ws.message({ type: 'agent', session_id: SESSION_ID, agent_id: 'main', status: 'idle', model: 'k3' });
    ws.message({
      type: 'turns', session_id: SESSION_ID, agent_id: 'main',
      turns: [{
        turn_id: 't1', status: 'ended', outcome: 'completed', duration_ms: 8_000,
        steps: [{ index: 1, outcome: 'completed', usage }],
        items: [{
          item_id: 'assistant-1', type: 'assistant_message', step_index: 1, status: 'ended',
          debug: { timing: { stream_ms: 2_000 } }
        }]
      }]
    });
    assert.equal(text('ksb-input-tokens'), '2k', '历史快照不覆盖快照汇总');
    assert.equal(text('ksb-output-tokens'), '1k');
    assert.equal(text('ksb-speed-val'), '100tok/s');

    ws.message({
      type: 'item.ended', session_id: SESSION_ID, agent_id: 'main', turn_id: 't1',
      item: {
        item_id: 'assistant-2', type: 'assistant_message', step_index: 2, status: 'ended',
        created_at: '2026-01-01T00:00:00.000Z'
      }
    });
    const liveStep = {
      index: 2, outcome: 'completed', ended_at: '2026-01-01T00:00:03.000Z',
      usage: { input_other: 500, output: 300, input_cache_read: 100, input_cache_creation: 0 }
    };
    ws.message({ type: 'turn.updated', session_id: SESSION_ID, agent_id: 'main', turn_id: 't1', step: liveStep });
    ws.message({ type: 'turn.updated', session_id: SESSION_ID, agent_id: 'main', turn_id: 't1', step: liveStep });
    assert.equal(text('ksb-input-tokens'), '2.6k');
    assert.equal(text('ksb-output-tokens'), '1.3k', '同一步骤只累计一次');
    assert.equal(text('ksb-speed-val'), '--', '缺 stream_ms 时不按时间戳估算速度');

    ws.message({
      type: 'task', session_id: SESSION_ID, agent_id: 'main', task_id: 'task-1',
      child_agent_id: 'agent-1', status: 'running'
    });
    const childSubscription = ws.sent.filter((frame) => frame.type === 'subscribe' && frame.request_id).at(-1);
    assert.deepEqual(childSubscription.agent_ids, ['main', 'agent-1']);
    ws.message({ type: 'response', request_id: childSubscription.request_id, code: 0 });
    ws.message({ type: 'agent', session_id: SESSION_ID, agent_id: 'agent-1', status: 'running', model: 'small' });
    ws.message({
      type: 'item.ended', session_id: SESSION_ID, agent_id: 'agent-1', turn_id: 't1',
      item: {
        item_id: 'assistant-3', type: 'assistant_message', step_index: 2, status: 'ended',
        debug: { timing: { server_decode_ms: 1_000 } }
      }
    });
    ws.message({
      type: 'turn.updated', session_id: SESSION_ID, agent_id: 'agent-1', turn_id: 't1',
      step: {
        index: 2, outcome: 'completed',
        usage: { input_other: 10, output: 50, input_cache_read: 0, input_cache_creation: 0 }
      }
    });
    assert.equal(text('ksb-input-tokens'), '2.6k', '不同代理的同序号步骤独立计数');
    assert.equal(text('ksb-output-tokens'), '1.4k');
    assert.equal(text('ksb-speed-val'), '--', '子代理步骤不改变主代理的单步速度');

    ws.message({
      type: 'item.ended', session_id: SESSION_ID, agent_id: 'main', turn_id: 't1',
      item: {
        item_id: 'assistant-4', type: 'assistant_message', step_index: 3, status: 'ended',
        debug: { timing: { stream_ms: 2_000, first_token_ms: 800 } }
      }
    });
    ws.message({
      type: 'turn.updated', session_id: SESSION_ID, agent_id: 'main', turn_id: 't1',
      step: {
        index: 3, outcome: 'completed',
        usage: { input_other: 10, output: 300, input_cache_read: 0, input_cache_creation: 0 }
      }
    });
    assert.equal(text('ksb-speed-val'), '150tok/s', '主代理新步骤按真实 stream_ms 恢复速度');

    ws.message({ type: 'ping' });
    assert.deepEqual(ws.sent.at(-1), { type: 'pong' });
  } finally {
    dom.window.close();
  }
});


test('协议 2 / 3 订阅失败会通过 onclose 建立新连接', async () => {
  async function check(protocol) {
    const { dom, timers, ws } = await createSessionPage();
    try {
      ws.open();
      if (protocol === 2) {
        ws.message({ type: 'server_hello', payload: { protocol_version: 2 } });
        const subscription = ws.sent.find((frame) => frame.type === 'subscribe_v2');
        assert.ok(subscription);
        ws.message({ type: 'ack', id: subscription.id, code: 503 });
      } else {
        let subscription;
        for (let i = 0; i < 20 && !subscription; i += 1) {
          timers.runNext();
          subscription = ws.sent.find((frame) => frame.type === 'subscribe' && frame.request_id);
        }
        assert.ok(subscription);
        ws.message({ type: 'response', request_id: subscription.request_id, code: 503 });
      }
      assert.equal(ws.readyState, FakeWebSocket.CLOSED);
      for (let i = 0; i < 100 && FakeWebSocket.instances.length < 2; i += 1) timers.runNext();
      assert.equal(FakeWebSocket.instances.length, 2, `协议 ${protocol} 订阅失败应触发重连`);
    } finally {
      dom.window.close();
    }
  }
  await check(2);
  await check(3);
});
