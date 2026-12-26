import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { parseIdleMinutes } from '../src/cache-hint-rules.js';
import { parseResetTime } from '../src/content/utils.js';
import { monthlyTotalQuota } from '../src/quota-plans.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

const bundleResult = await build({
  stdin: {
    contents: `
      export * as bridge from './src/panel-app/bridge.js';
      export { panel } from './src/content/panel-state.js';
      export { initRender, getDisplayedAgentStatus } from './src/content/render.js';
      export { initPet, disposePet } from './src/content/pet-panel.js';
      export {
        initWidgetStructure, mountWidget, applyWidgetConfig, renderWidgetStructure
      } from './src/content/widget-structure.js';
      export {
        initCacheHint, disposeCacheHint, syncCacheHint, cacheHintTouch, cacheHintSeed
      } from './src/content/cache-hint.js';
      export { createProtocol3Transcript, transcriptEvents } from './src/transcript.js';
    `,
    resolveDir: ROOT,
    loader: 'js'
  },
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'browser'
});
const BUNDLE_CODE = bundleResult.outputFiles[0].text;
let runtimeSeq = 0;

const VISIBLE_CONFIG = {
  version: 5,
  modules: {
    header: { show: 'full', span: 2, stat: 'balance', dataLink: 'subscription' },
    input: { show: 'full', span: 1 },
    cache: { show: 'full', span: 1 },
    output: { show: 'full', span: 1 },
    speed: { show: 'full', span: 1 },
    duration: { show: 'full', span: 1 },
    quota5h: { show: 'mini', span: 1, pace: true, resetFormat: 'countdown' },
    quotaWeek: { show: 'mini', span: 1, pace: true, resetFormat: 'countdown' },
    quotaMonth: { show: 'mini', span: 1, pace: true, resetFormat: 'countdown' },
    usageChart: { show: 'full', span: 2, chartRange: 'week' },
    pet: { show: 'mini', span: 2, stat: 'daily', cacheHint: true },
    agents: { show: 'full', span: 2, hiddenAgents: [] },
    external: { show: 'full', span: 2, hiddenAccounts: [] }
  },
  orderFull: ['header', 'input', 'cache', 'output', 'speed', 'duration', 'usageChart', 'agents', 'external'],
  orderMini: ['pet', 'quota5h', 'quotaWeek', 'quotaMonth'],
  orderHidden: []
};

const USAGE = { inputOther: 120, inputCacheRead: 80, inputCacheCreation: 0, output: 200 };

function setupDom(url = 'http://localhost:3000/sessions/sA') {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.location = dom.window.location;
  globalThis.chrome = {
    runtime: { getURL: (value) => value },
    storage: { local: { async get() { return {}; }, async set() {} } }
  };
  return dom;
}

async function createRuntime(t, { url = 'http://localhost:3000/sessions/sA' } = {}) {
  const dom = setupDom(url);
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(BUNDLE_CODE).toString('base64')}#runtime-${++runtimeSeq}`
  );
  let closed = false;
  const deps = {
    isDisposed: () => closed,
    manualRefresh() {},
    refreshBalance() {},
    beginOAuth() {},
    fetchQuota() {},
    fetchExternalProviders() {}
  };
  mod.panel.standaloneMode = true;
  mod.initWidgetStructure(deps);
  mod.initPet({ isDisposed: () => closed, getSessionId: mod.bridge.getSessionId });
  mod.initRender({ isDisposed: () => closed });
  const host = document.createElement('div');
  document.body.appendChild(host);
  mod.mountWidget(host);
  mod.applyWidgetConfig(VISIBLE_CONFIG);
  mod.bridge.installBridge();
  mod.bridge.markBridgeReady();
  mod.initCacheHint();
  t.after(() => {
    closed = true;
    mod.disposeCacheHint();
    mod.disposePet();
    dom.window.close();
  });
  const push = (msg) => globalThis.__kcm.push(msg);
  const pushEvent = (event) => push({ v: 1, type: 'event', event });
  return { mod, dom, push, pushEvent, panel: mod.panel };
}

function mainTurnStart(at = Date.now(), turnId = 't1') {
  return {
    type: 'turn.started',
    session_id: undefined,
    timestamp: new Date(at).toISOString(),
    payload: { turnId }
  };
}

test('缓存提醒：主代理协议 3 step/轮末 touch、单调保护且子代理不 touch', async (t) => {
  const { panel, pushEvent } = await createRuntime(t);
  const switchAt = Date.now() - 29.5 * 60_000;
  globalThis.__kcm.push({
    v: 1,
    type: 'session',
    sid: 'sA',
    snapshot: { busy: false, updatedAt: new Date(switchAt).toISOString() }
  });
  panel.metrics.agentStatus = 'idle';
  panel.cacheHint.lastTouchAt = Date.now() - 29.5 * 60_000;
  pushEvent({ type: 'turn.step.completed', agent_id: 'agent-1', timestamp: new Date().toISOString(), payload: { stepId: 'sub-1', usage: USAGE } });
  const afterSubStep = panel.cacheHint.lastTouchAt;
  const outputAfterSub = panel.metrics.outputTokens;
  assert.ok(Date.now() - afterSubStep > 29 * 60_000, '子代理 step.completed 不刷新主会话缓存计时');

  // 单调保护：未来时间戳被截到 now，更旧的时间戳不能回拨
  pushEvent({ type: 'turn.step.completed', agent_id: 'main', timestamp: new Date(Date.now() + 120_000).toISOString(), payload: { stepId: 'm-future', usage: USAGE } });
  assert.ok(panel.cacheHint.lastTouchAt <= Date.now(), '未来事件时间不能推后 lastTouchAt');
  const peak = panel.cacheHint.lastTouchAt;
  pushEvent({ type: 'turn.step.completed', agent_id: 'main', timestamp: new Date(Date.now() - 3_600_000).toISOString(), payload: { stepId: 'm-old', usage: USAGE } });
  assert.equal(panel.cacheHint.lastTouchAt, peak, '迟到的旧事件不能回拨 lastTouchAt');

  // 模拟长轮次：开始时已接近 29.5 分钟，轮末 touch 后不应立即误报即将过期
  pushEvent({ type: 'turn.started', agent_id: 'main', timestamp: new Date(Date.now() - 60_000).toISOString(), payload: { turnId: 'long' } });
  pushEvent({ type: 'turn.step.completed', agent_id: 'main', timestamp: new Date(Date.now() - 500).toISOString(), payload: { stepId: 'long.1', usage: USAGE } });
  pushEvent({ type: 'turn.ended', agent_id: 'main', timestamp: new Date().toISOString(), payload: { turnId: 'long', durationMs: 61_000 } });
  assert.ok(Date.now() - panel.cacheHint.lastTouchAt < 5_000, '主代理 turn.ended 刷新缓存计时');
  assert.equal(panel.cacheHint.painted, false, '轮末刚 touch 后不得显示即将过期');
  assert.equal(panel.metrics.outputTokens - outputAfterSub, 600, '三次主代理 step.completed 各计一次');
});

test('切会话：cacheHint 不串会话，同会话旧快照不回拨，切回恢复缓存时间与 petTurnActive', async (t) => {
  const { panel, push, pushEvent } = await createRuntime(t);
  const t1 = Date.now() - 25 * 60_000;
  push({ v: 1, type: 'session', sid: 'sA', snapshot: { busy: false, updatedAt: new Date(t1).toISOString() } });
  assert.equal(panel.cacheHint.lastTouchAt, t1);

  const t2 = Date.now() - 10 * 60_000;
  pushEvent({ type: 'turn.started', agent_id: 'main', timestamp: new Date(t2).toISOString(), payload: { turnId: 'ta' } });
  assert.equal(panel.cacheHint.lastTouchAt, t2);

  push({ v: 1, type: 'session', sid: 'sA', snapshot: { busy: false, updatedAt: new Date(t1).toISOString() } });
  assert.equal(panel.cacheHint.lastTouchAt, t2, '同会话较旧快照 updatedAt 不覆盖本地较新 touch');

  // A 会话带着活跃子代理与 petTurnActive=true 切到空闲 B
  pushEvent({ type: 'subagent.spawned', payload: { subagentId: 'agent-1' } });
  pushEvent({ type: 'turn.step.completed', agent_id: 'main', payload: { stepId: 'a-badge', usage: USAGE } });
  const expectedCachedTouch = panel.cacheHint.lastTouchAt;
  assert.equal(panel.petTurnActive, true);
  assert.ok(panel.activeSubagents.has('agent-1'));
  assert.ok(document.querySelector('.ksb-agent-badge.main.on'), 'A 主代理徽标点亮');

  push({ v: 1, type: 'session', sid: 'sB', snapshot: { busy: false } });
  assert.equal(panel.petTurnActive, false, '切到空闲新会话 B 复位 petTurnActive');
  assert.equal(panel.activeSubagents.size, 0, '切会话清空 activeSubagents');
  assert.equal(panel.metrics.agentStatus, 'idle');
  assert.equal(panel.cacheHint.lastTouchAt, 0, '无时间记录的新会话缓存提醒回到 idle');
  assert.equal(document.querySelector('.ksb-agent-badge.main.on'), null, 'B 主代理徽标不亮');

  push({ v: 1, type: 'session', sid: 'sA', snapshot: { busy: true, updatedAt: new Date(t1).toISOString() } });
  assert.equal(panel.petTurnActive, true, '切回缓存会话恢复 petTurnActive');
  assert.equal(panel.cacheHint.lastTouchAt, expectedCachedTouch, '切回恢复缓存的 lastTouchAt 而非旧快照 updatedAt');
});

test('子代理隔离与假空闲守卫：子代理 turn 收尾不动主轮次，收工信号仍能纠正', async (t) => {
  const { panel, push, pushEvent } = await createRuntime(t);
  push({ v: 1, type: 'session', sid: 'sSub', snapshot: { busy: false } });
  pushEvent({ type: 'turn.started', agent_id: 'agent-1', payload: { turnId: 'sub-t' } });
  assert.equal(panel.petTurnActive, false, '子代理 turn.started 不开主宠物轮次');
  assert.equal(panel.metrics.agentStatus, 'idle', '子代理 turn.started 不改主状态为 thinking');

  pushEvent(mainTurnStart());
  pushEvent({ type: 'turn.step.completed', agent_id: 'main', payload: { stepId: 'main-1', usage: USAGE } });
  pushEvent({ type: 'tool.call.started', agent_id: 'main', payload: {} });
  assert.equal(panel.metrics.agentStatus, 'executing');
  const durationsBefore = panel.turnDurations.length;

  pushEvent({ type: 'turn.ended', agent_id: 'agent-1', timestamp: new Date().toISOString(), payload: { turnId: 'sub-t', durationMs: 99_000 } });
  assert.equal(panel.petTurnActive, true, '子代理 turn.ended 不结束主宠物轮次');
  assert.equal(panel.metrics.agentStatus, 'executing', '子代理 turn.ended 不清主代理工具状态');
  assert.equal(panel.turnDurations.length, durationsBefore, '子代理 turn.ended 不记主耗时');
  assert.notEqual(panel.sessionSamples.at(-1).turnEnd, true, '子代理 turn.ended 不给主样本打 turnEnd');

  // 假空闲：status idle、work_changed busy:false、同会话快照 busy:false 都不能压掉活跃轮次
  push({ v: 1, type: 'status', status: 'idle' });
  assert.notEqual(panel.metrics.agentStatus, 'idle');
  pushEvent({ type: 'event.session.work_changed', payload: { busy: false } });
  assert.notEqual(panel.metrics.agentStatus, 'idle');
  push({ v: 1, type: 'session', sid: 'sSub', snapshot: { busy: false } });
  assert.notEqual(panel.metrics.agentStatus, 'idle', 'petTurnActive 时快照 busy:false 不置 idle');

  pushEvent({ type: 'turn.ended', agent_id: 'main', timestamp: new Date().toISOString(), payload: { turnId: 't1', durationMs: 5000 } });
  assert.equal(panel.petTurnActive, false);
  assert.equal(panel.metrics.agentStatus, 'idle');
  push({ v: 1, type: 'status', status: 'idle' });
  assert.equal(panel.metrics.agentStatus, 'idle', '主轮结束后空闲信号正常生效');
});

test('迟到计时回填：turn.updated → item.updated → turn.ended 更新速度/TTFT 且不双算 token', async (t) => {
  const { mod, panel, push, pushEvent } = await createRuntime(t);
  push({ v: 1, type: 'session', sid: 'sLate', snapshot: { busy: false } });
  const tr = mod.createProtocol3Transcript();
  const feed = (msg, replay = false) => {
    for (const event of tr.events(msg)) {
      pushEvent(replay ? { ...event, kcmReplay: true, kcmReplayHistory: true } : event);
    }
  };

  feed({ type: 'agent', session_id: 'sLate', agent_id: 'main', status: 'idle', model: 'k3' });
  feed({
    type: 'item.ended', session_id: 'sLate', agent_id: 'main', turn_id: 't1',
    item: { item_id: 'a-1', type: 'assistant_message', step_index: 1, status: 'ended' }
  });
  const usage = { input_other: 100, output: 200, input_cache_read: 0, input_cache_creation: 0 };
  feed({
    type: 'turn.updated', session_id: 'sLate', agent_id: 'main', turn_id: 't1',
    step: { index: 1, outcome: 'completed', usage }
  });
  assert.equal(panel.metrics.outputTokens, 200);
  assert.equal(document.getElementById('ksb-speed-val').textContent, '--');
  assert.equal(panel.sessionSamples[0].ttft, null);
  assert.equal(panel.els.durationSub.hidden, true, '缺 TTFT 时右上角 TTFT 槽隐藏');

  feed({
    type: 'item.updated', session_id: 'sLate', agent_id: 'main', turn_id: 't1', item_id: 'a-1',
    set: { debug: { timing: { stream_ms: 2_000, first_token_ms: 800 } } }
  });
  assert.equal(panel.sessionSamples.length, 1, '计时回填不新增样本');
  assert.equal(panel.metrics.outputTokens, 200, '计时回填不重复加 token');
  assert.equal(panel.agentTotals.main.outputTokens, 200, '代理合计也不重复累加');
  assert.equal(document.getElementById('ksb-speed-val').textContent, '100tok/s');
  assert.equal(document.getElementById('ksb-duration-val').textContent, '800ms');

  feed({
    type: 'turn.ended', session_id: 'sLate', agent_id: 'main',
    turn: {
      turn_id: 't1', status: 'ended', outcome: 'completed', duration_ms: 5_000,
      steps: [{ index: 1, outcome: 'completed', usage }], items: []
    }
  });
  assert.equal(panel.metrics.outputTokens, 200, 'turn.ended 携带重复步骤不双算');
  assert.equal(panel.sessionSamples.length, 1);
  assert.deepEqual(panel.turnDurations, [5_000]);
  assert.equal(document.getElementById('ksb-speed-val').textContent, '100tok/s');
  assert.equal(document.getElementById('ksb-duration-val').textContent, '800ms');
});

test('切回 50 条缓存样本会话 + 全量历史重放：turnDurations 不翻倍、最新主样本不乱序', async (t) => {
  const { panel, push, pushEvent } = await createRuntime(t);
  push({ v: 1, type: 'session', sid: 'sCache', snapshot: { busy: false } });
  const history = [];
  for (let i = 1; i <= 60; i += 1) {
    const usage = { inputOther: 100, inputCacheRead: 0, inputCacheCreation: 0, output: 100 };
    const stepEvent = {
      type: 'turn.step.completed', agent_id: 'main',
      payload: { turnId: `t-${i}`, stepId: `s-${i}`, ordinal: 1, usage, llmStreamDurationMs: 2_000 }
    };
    const endEvent = {
      type: 'turn.ended', agent_id: 'main',
      payload: { turnId: `t-${i}`, durationMs: 5_000 + i }
    };
    history.push(stepEvent, endEvent);
    pushEvent(stepEvent);
    pushEvent(endEvent);
  }
  assert.equal(panel.sessionSamples.length, 50);
  assert.equal(panel.sessionSamples.at(-1).stepId, 's-60');
  const samplesBefore = panel.sessionSamples.map((s) => s.stepId);
  const durationsBefore = panel.turnDurations.slice();
  const outputBefore = panel.metrics.outputTokens;

  push({ v: 1, type: 'session', sid: 'sOther', snapshot: { busy: false } });
  push({ v: 1, type: 'session', sid: 'sCache', snapshot: { busy: false } });
  assert.deepEqual(panel.sessionSamples.map((s) => s.stepId), samplesBefore, '切回恢复 50 条缓存样本');

  for (const event of history) {
    pushEvent({ ...event, kcmReplay: true, kcmReplayHistory: true });
  }
  assert.deepEqual(panel.turnDurations, durationsBefore, '历史重放不重复追加 turnDurations');
  assert.deepEqual(panel.sessionSamples.map((s) => s.stepId), samplesBefore, '早期第 10 步样本不被 append 到尾部');
  assert.equal(panel.sessionSamples.at(-1).stepId, 's-60', 'latestMainSample 仍是最后一步真实主代理样本');
  assert.equal(panel.metrics.outputTokens, outputBefore, '历史重放样本不累计 token');
});

test('session_id 过滤与 seq 透传、同 seq 多步骤不丢、transcript.reset 重放不双算', async (t) => {
  const { mod, panel, push, pushEvent } = await createRuntime(t);
  push({ v: 1, type: 'session', sid: 'sMain', snapshot: { busy: false } });
  pushEvent({ type: 'turn.step.completed', session_id: 'sOther', payload: { stepId: 'outer-bad', usage: USAGE } });
  pushEvent({ type: 'turn.step.completed', payload: { session_id: 'sOther', stepId: 'inner-bad', usage: USAGE } });
  assert.equal(panel.metrics.outputTokens, 0, '外层或内层 session_id 不匹配都忽略');

  const tr = mod.createProtocol3Transcript();
  const sessionEvent = tr.events({
    type: 'session_event', session_id: 'sMain', seq: 41,
    payload: { type: 'turn.step.completed', stepId: 'se-1', usage: USAGE }
  });
  assert.equal(sessionEvent.length, 1);
  assert.equal(sessionEvent[0].seq, 41, 'session_event 透传外层 seq');
  pushEvent(sessionEvent[0]);
  pushEvent(sessionEvent[0]);
  assert.equal(panel.metrics.outputTokens, 200, 'seq 与 stepId 去重只计一次');

  const ops = mod.transcriptEvents({
    type: 'transcript.ops', session_id: 'sMain',
    payload: {
      agent_id: 'main', seq: 50,
      ops: [1, 2].map((n) => ({
        op: 'step.upsert',
        step: { stepId: `v2-${n}`, turnId: 'v2t', ordinal: n, state: 'completed', usage: USAGE }
      }))
    }
  });
  assert.ok(ops.every((event) => event.seq === 50 && event.session_id === 'sMain'), 'payload.seq 兜底透传到产出事件');
  for (const event of ops) pushEvent(event);
  assert.equal(panel.metrics.outputTokens, 600, '同一外层 seq 的两个不同 stepId 都计入');

  const resetEvents = mod.transcriptEvents({
    type: 'transcript.reset', session_id: 'sMain',
    payload: {
      agent_id: 'main', seq: 60,
      snapshot: {
        items: [{
          kind: 'turn', turnId: 'rt', state: 'completed',
          steps: [{ stepId: 'reset-1', turnId: 'rt', ordinal: 1, state: 'completed', usage: USAGE }]
        }]
      }
    }
  });
  for (const event of resetEvents) pushEvent({ ...event, kcmReplay: true, kcmReplayHistory: true });
  assert.equal(panel.metrics.outputTokens, 600, 'transcript.reset 历史重放不重复累计 token');
  assert.ok(panel.sessionSamples.some((s) => s.stepId === 'reset-1'), 'transcript.reset 重放补齐样本');
});

test('quota：数字/秒级 reset 时间解析，5h 无效清空但 wallet-only 快照不清', async (t) => {
  assert.equal(parseResetTime(1_767_225_600), 1_767_225_600_000);
  assert.equal(parseResetTime('1767225600'), 1_767_225_600_000);
  assert.equal(parseResetTime('1767225600000'), 1_767_225_600_000);
  assert.equal(parseResetTime('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(parseResetTime('bad'), null);
  assert.deepEqual(
    monthlyTotalQuota({ monthTotal: { usedRatio: 0.2, reset_time: 1_767_225_600 } }),
    { usedRatio: 0.2, resetAt: 1_767_225_600 }
  );
  assert.equal(parseIdleMinutes('27 mins ago'), 27);
  assert.equal(parseIdleMinutes('27 min ago'), 27);
  assert.equal(parseIdleMinutes('1h 27m'), null);
  assert.equal(parseIdleMinutes('1h27m'), null);
  assert.equal(parseIdleMinutes('1小时27分钟'), null);

  const { panel, push } = await createRuntime(t);
  push({ v: 1, type: 'quota', quota: { limit5h: { usedRatio: 0.4, resetTime: 1_767_225_600 } } });
  assert.equal(panel.lastQuotaPct['5h'], 40);
  assert.equal(panel.quotaResetAt['5h'], 1_767_225_600_000);

  push({ v: 1, type: 'quota', quota: { limit5h: null } });
  assert.equal(panel.lastQuotaPct['5h'], null, 'limit5h 显式为 null 时清空 5h');
  push({ v: 1, type: 'quota', quota: { limit5h: { usedRatio: 0.3 } } });
  push({ v: 1, type: 'quota', quota: { wallet: { balance: 100 } } });
  assert.equal(panel.lastQuotaPct['5h'], 30, 'wallet-only 快照不含 5h 键时保留 5h');
});

test('缓存提醒 DOM 重建后立即同步重绘，不等 1s tick', async (t) => {
  const { panel, mod } = await createRuntime(t);
  panel.metrics.agentStatus = 'idle';
  mod.cacheHintSeed(Date.now() - 29.5 * 60_000);
  assert.equal(panel.cacheHint.painted, true);
  const oldLabel = panel.els.petLabel;
  assert.equal(oldLabel.textContent, '对话缓存');

  mod.renderWidgetStructure();
  assert.notEqual(panel.els.petLabel, oldLabel, '结构重建换了新节点');
  assert.equal(panel.cacheHint.painted, true);
  assert.equal(panel.els.petLabel.textContent, '对话缓存');
  assert.equal(panel.els.petTotalText.textContent, '即将过期');
  assert.ok(panel.els.petCanvas.classList.contains('ksb-cache-hot'));
});

test('loader __kcmMountInto 失败也记录 panelHost，看门狗可恢复；panel-app 返回 false 时兜底 body', async (t) => {
  const dom = setupDom('http://localhost:3000/sessions/sMount');
  const { window } = dom;
  const intervals = [];
  window.setInterval = (cb, delay) => { intervals.push({ cb, delay }); return intervals.length; };
  window.clearInterval = () => {};
  window.document.head.appendChild = (node) => {
    if (node.tagName === 'SCRIPT') node.onerror?.();
    return node;
  };
  try {
    window.eval(fs.readFileSync(path.join(ROOT, 'src/panel-app/patch/loader.js'), 'utf8'));
    // 初始无 col 时 boot 返回 false；挂载函数已定义
    const orphan = window.document.createElement('div');
    orphan.id = 'ksb-panel-host';
    assert.equal(window.__kcmMountInto(orphan), false, '无 col 时返回 false');

    // panel-app 入口在 __kcmMountInto 返回 false 时把 host 挂到 body
    const appBuild = await build({
      entryPoints: [path.join(ROOT, 'src/panel-app.js')],
      bundle: true, format: 'iife', write: false, platform: 'browser'
    });
    const appDom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost:3000/sessions/sMount',
      runScripts: 'dangerously',
      pretendToBeVisual: true
    });
    appDom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    appDom.window.__kcmMountInto = () => false;
    appDom.window.fetch = () => Promise.reject(new Error('offline'));
    appDom.window.eval(appBuild.outputFiles[0].text);
    await new Promise((resolve) => appDom.window.addEventListener('kcm:panel-ready', resolve, { once: true }));
    const appHost = appDom.window.document.getElementById('ksb-panel-host');
    assert.ok(appHost, 'panel-app 创建了宿主');
    assert.equal(appHost.parentElement, appDom.window.document.body, '__kcmMountInto 返回 false 后兜底挂到 body');
    assert.ok(appHost.isConnected);
    await new Promise((resolve) => setTimeout(resolve, 20));
    appDom.window.close();

    // loader：先挂上 col 让看门狗启动，再模拟挂载失败留下孤儿 host，col 恢复后看门狗挂回
    const col = window.document.createElement('div');
    col.className = 'col';
    const aside = window.document.createElement('aside');
    aside.className = 'side';
    aside.appendChild(col);
    window.document.body.appendChild(aside);
    intervals.find((entry) => entry.delay === 500)?.cb(); // boot 重试
    assert.ok(intervals.some((entry) => entry.delay === 10_000), '看门狗已启动');
    assert.equal(window.__kcmMountInto(orphan), true);
    aside.remove();
    window.__kcmMountInto(orphan); // col 消失时返回 false 且更新 panelHost
    orphan.remove();
    const watchdog = intervals.find((entry) => entry.delay === 10_000).cb;
    watchdog();
    assert.equal(orphan.isConnected, false);
    window.document.body.appendChild(aside);
    watchdog();
    assert.equal(orphan.parentElement, col, '看门狗把孤儿 host 挂回恢复后的 col');
  } finally {
    dom.window.close();
  }
});

test('direct.js：kcmTranscript 转换事件也推进 focusedSeq（重连握手游标验证）', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost:3000/sessions/sSeqDirect',
    runScripts: 'outside-only',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.sessionStorage.setItem('kimi-desktop-server-origin', 'http://127.0.0.1:56789');
  const sockets = [];
  window.WebSocket = class {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  };
  const timeouts = [];
  const intervals = [];
  window.fetch = async (url) => ({
    ok: true,
    json: async () => String(url).includes('/sessions/')
      ? { data: { busy: false, usage: { input_tokens: 0, output_tokens: 0 } } }
      : { data: { items: [] } }
  });
  const origSetTimeout = globalThis.setTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearTimeout = globalThis.clearTimeout;
  const origClearInterval = globalThis.clearInterval;
  const origFetch = globalThis.fetch;
  const origWebSocket = globalThis.WebSocket;
  globalThis.fetch = window.fetch;
  globalThis.WebSocket = window.WebSocket;
  globalThis.__kcmKapOrigin = 'http://127.0.0.1:56789';
  globalThis.setTimeout = (cb, delay, ...args) => {
    const handle = origSetTimeout(() => {}, 60_000);
    origClearTimeout(handle);
    timeouts.push({ cb: () => cb(...args), delay });
    return 1_000_000 + timeouts.length;
  };
  globalThis.clearTimeout = () => {};
  globalThis.setInterval = (cb, delay) => { intervals.push({ cb, delay }); return 2_000_000 + intervals.length; };
  globalThis.clearInterval = () => {};
  globalThis.document = window.document;
  globalThis.location = window.location;
  globalThis.chrome = { runtime: { getURL: (p) => p } };
  const pushed = [];
  globalThis.__kcm = { push: (msg) => pushed.push(msg) };
  try {
    const { startDirectMode } = await import('../src/panel-app/direct.js');
    startDirectMode();
    await new Promise((resolve) => origSetTimeout(resolve, 20));
    const ws = sockets[0];
    assert.ok(ws);
    ws.onmessage?.({ data: JSON.stringify({ type: 'server_hello', payload: { protocol_version: 2 } }) });
    // 主动触发一次 v2 订阅 ack 之前/之后：transcript.ops 转换事件带 seq=88
    const sub = ws.sent.find((frame) => frame.type === 'subscribe_v2');
    assert.ok(sub, 'v2 握手后发送 subscribe_v2');
    ws.onmessage({
      data: JSON.stringify({
        type: 'transcript.ops', session_id: 'sSeqDirect',
        payload: {
          agent_id: 'main', seq: 88,
          ops: [{ op: 'step.upsert', step: { stepId: 'd-1', turnId: 'dt', ordinal: 1, state: 'completed', usage: USAGE } }]
        }
      })
    });
    // 断线重连后走协议 1 server_hello → client_hello 游标反映 focusedSeq
    timeouts.length = 0;
    ws.close();
    ws.onclose?.();
    const reconnect = timeouts.find((entry) => entry.delay === 1_000);
    assert.ok(reconnect, '断开后安排 1s 重连');
    reconnect.cb();
    const ws2 = sockets.at(-1);
    assert.notEqual(ws2, ws);
    ws2.onopen?.();
    ws2.onmessage({ data: JSON.stringify({ type: 'server_hello', payload: {} }) });
    const hello = ws2.sent.find((frame) => frame.type === 'client_hello');
    assert.equal(hello.payload.cursors.sSeqDirect?.seq, 88, 'kcmTranscript 事件推进 focusedSeq');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWebSocket;
    delete globalThis.__kcmKapOrigin;
    dom.window.close();
  }
});
