import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  addModelUsage,
  getOwnKey,
  hasOwnKey,
  mergeModelUsage,
  modelRows,
  pruneDailyUsage,
  setOwnKey
} from '../src/metrics.js';
import * as KimiCliUsage from '../src/cli-usage.js';
import {
  agentModelLabel,
  agentModelRows,
  noteAgentUsage,
  panel,
  registerSessionAgent,
  resetMetrics,
  resetSessionAgents,
  seedSessionAgent,
  subagentModelGroups
} from '../src/content/panel-state.js';

const ORIGINAL_OBJECT_PROTO_KEYS = Reflect.ownKeys(Object.prototype);
const INITIAL_AGENT_MODELS_PROTO = Object.getPrototypeOf(panel.agentModels);
const INITIAL_AGENT_HINT_PROTO = Object.getPrototypeOf(panel.agentModelHint);

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.location = { protocol: 'http:', hostname: 'localhost', port: '58627', pathname: '/sessions/session_ext' };
globalThis.document = {
  querySelectorAll: () => [],
  querySelector: () => null,
  getElementById: () => null
};

const storageData = new Map();
globalThis.chrome = {
  runtime: {
    id: 'usage-data-prototype-keys',
    getURL: (p) => `chrome-extension://test/${p}`,
    async sendMessage() { return { ok: false }; }
  },
  storage: {
    local: {
      async get(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) {
          if (storageData.has(key)) out[key] = storageData.get(key);
        }
        return out;
      },
      async set(items) {
        for (const [key, value] of Object.entries(items)) storageData.set(key, value);
      },
      async remove(keys) {
        for (const key of (Array.isArray(keys) ? keys : [keys])) storageData.delete(key);
      }
    }
  }
};

const { renderAgents, renderExternal, renderHeaderStat, renderPetStats } = await import('../src/content/render.js');
const { installBridge, markBridgeReady } = await import('../src/panel-app/bridge.js');
const { initSession, setSessionToken, startSession } = await import('../src/content/session.js');

function assertNoGlobalPollution() {
  assert.deepEqual(Reflect.ownKeys(Object.prototype), ORIGINAL_OBJECT_PROTO_KEYS);
  for (const key of ['input', 'output', 'cacheRead', 'records', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'modelAlias']) {
    assert.equal(Object.prototype[key], undefined, `Object.prototype.${key} 不得被污染`);
    assert.equal(Object[key], undefined, `Object.${key} 不得被污染`);
  }
  assert.equal(Object.getPrototypeOf(panel.agentTotals), Object.prototype);
  assert.equal(Object.getPrototypeOf(panel.agentModels), INITIAL_AGENT_MODELS_PROTO);
  assert.equal(Object.getPrototypeOf(panel.agentModelHint), INITIAL_AGENT_HINT_PROTO);
}

beforeEach(() => {
  storageData.clear();
  panel.els = null;
  panel.externalProviders = [];
  panel.cliSessionSummary = {};
  panel.widgetConfig.modules.pet.stat = 'daily';
  panel.widgetConfig.modules.header.stat = 'balance';
  panel.widgetConfig.modules.header.dataLink = 'none';
  resetMetrics();
  resetSessionAgents();
});

after(() => {
  resetMetrics();
  resetSessionAgents();
  assertNoGlobalPollution();
});

test('metrics：addModelUsage / mergeModelUsage 在普通对象与无原型对象上均不污染原型', () => {
  const usage = { inputOther: 10, inputCacheRead: 20, inputCacheCreation: 5, output: 3 };
  for (const models of [{}, Object.create(null)]) {
    addModelUsage(models, '__proto__', usage);
    addModelUsage(models, 'constructor', usage);
    addModelUsage(models, 'toString', usage);

    assert.equal(Object.hasOwn(models, '__proto__'), true);
    assert.equal(Object.hasOwn(models, 'constructor'), true);
    assert.equal(Object.hasOwn(models, 'toString'), true);
    assert.equal(models.__proto__.input, 35);
    assert.equal(models.__proto__.records, 1);
    assert.equal(models.constructor.output, 3);
    if (Object.getPrototypeOf(models) === Object.prototype) {
      assert.equal(Object.getPrototypeOf(models), Object.prototype);
    }
    assert.equal(modelRows(models).length, 3);
    const rows = modelRows(models);
    assert.deepEqual(
      rows.reduce((acc, r) => ({ input: acc.input + r.input, output: acc.output + r.output, cacheRead: acc.cacheRead + r.cacheRead }), { input: 0, output: 0, cacheRead: 0 }),
      { input: 105, output: 9, cacheRead: 60 }
    );
  }

  const hostile = JSON.parse('{"__proto__":{"input":40,"output":4,"cacheRead":10,"records":2},"constructor":{"input":5,"output":1,"cacheRead":0,"records":1}}');
  const target = {};
  mergeModelUsage(target, hostile);
  assert.equal(Object.getPrototypeOf(target), Object.prototype);
  assert.equal(target.__proto__.input, 40);
  assert.equal(target.constructor.input, 5);
  assert.deepEqual(modelRows(target).map((r) => r.model), ['__proto__', 'constructor']);

  const pruned = pruneDailyUsage(JSON.parse('{"__proto__":{"input":999,"output":0,"cacheRead":0}}'), 90, new Date());
  assert.equal(Object.getPrototypeOf(pruned), Object.prototype);
  assert.equal(Object.hasOwn(pruned, '__proto__'), true);
  assertNoGlobalPollution();
});

test('cli-usage：原型键模型名与代理目录名按自有键落桶，不触发原型链读写', () => {
  const line = (model) => JSON.stringify({
    type: 'usage.record',
    model,
    usage: { inputOther: 10, inputCacheRead: 5, output: 2 },
    time: Date.now()
  });
  const meta = KimiCliUsage.emptyScanMeta();
  const plainMeta = { models: {}, firstAt: null, lastAt: null, modelAlias: null };
  KimiCliUsage.parseUsageLines([line('__proto__'), line('constructor'), line('toString')].join('\n'), {}, null, false, meta);
  KimiCliUsage.parseUsageLines(line('__proto__'), {}, null, false, plainMeta);

  assert.equal(meta.models.__proto__.input, 15);
  assert.equal(plainMeta.models.__proto__.input, 15);
  assert.equal(Object.getPrototypeOf(plainMeta.models), Object.prototype);

  const dayKey = '2026-12-18';
  const dayBucket = { input: 15, output: 2, cacheRead: 5 };
  const sessions = KimiCliUsage.summarizeSessions({
    'ws/session_p/agents/__proto__/wire.jsonl': { daily: { [dayKey]: dayBucket }, meta },
    'ws/session_p/agents/constructor/wire.jsonl': { daily: { [dayKey]: dayBucket }, meta: plainMeta },
    'ws/session_p/agents/toString/wire.jsonl': { daily: {}, meta }
  });
  assert.equal(Object.hasOwn(sessions.session_p.agents, '__proto__'), true);
  assert.equal(Object.hasOwn(sessions.session_p.agents, 'constructor'), true);
  assert.equal(Object.hasOwn(sessions.session_p.agents, 'toString'), true);
  assert.equal(sessions.session_p.agents.__proto__.models.__proto__.input, 15);
  assert.equal(sessions.session_p.agents.__proto__.models.constructor.input, 15);
  assert.equal(sessions.session_p.agents.__proto__.models.toString.input, 15);
  assert.equal(sessions.session_p.agents.constructor.models.__proto__.input, 15);
  assert.equal(sessions.session_p.input, 30);
  assertNoGlobalPollution();
});

test('panel-state：实时累计、扫描播种与展示分组支持 __proto__ / constructor 代理与模型', () => {
  registerSessionAgent('__proto__');
  noteAgentUsage('__proto__', '__proto__', { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4, cacheCreationTokens: 1 });
  noteAgentUsage('__proto__', '__proto__', { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 });
  noteAgentUsage('constructor', 'constructor', { inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 });

  seedSessionAgent('toString', JSON.parse('{"__proto__":{"input":30,"output":3,"cacheRead":10,"records":1}}'));

  assert.equal(panel.agentTotals.__proto__.inputTokens, 15);
  assert.equal(panel.agentTotals.__proto__.cacheReadTokens, 4);
  assert.equal(panel.agentModels.__proto__.__proto__.outputTokens, 3);
  assert.equal(panel.agentModelHint.__proto__, '__proto__');
  assert.equal(agentModelLabel('__proto__'), '__proto__');
  assert.deepEqual(agentModelRows('__proto__').map((r) => r.model), ['__proto__']);
  assert.deepEqual(agentModelRows('toString').map((r) => r.model), ['__proto__']);

  const groups = subagentModelGroups([]);
  assert.deepEqual(groups.map((g) => g.label).sort(), ['__proto__', 'constructor']);
  const protoGroup = groups.find((g) => g.label === '__proto__');
  assert.deepEqual(protoGroup.agents, ['__proto__', 'toString']);
  assert.equal(getOwnKey(panel.agentModels, 'missing'), undefined);
  assert.equal(hasOwnKey(panel.agentModels, 'hasOwnProperty'), false);
  assert.equal(setOwnKey(panel.agentModelHint, '__proto__', 'safe'), 'safe');
  assert.equal(panel.agentModelHint.__proto__, 'safe');
  assertNoGlobalPollution();
});

test('render：代理、外部账户与数据位遇到原型键名称不崩溃也不误判继承属性', () => {
  const agentsList = { innerHTML: '' };
  const externalList = { innerHTML: '' };
  const petTotal = { textContent: '' };
  const headerStatValue = { textContent: '' };
  panel.els = {
    agentsList,
    externalList,
    petTotal,
    petLabel: { textContent: '' },
    petRefresh: { hidden: true },
    headerStatValue,
    headerStatLabel: { textContent: '' },
    headerStat: { dataset: {}, title: '' },
    headerRefresh: { hidden: true }
  };
  try {
    noteAgentUsage('__proto__', '__proto__', { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 });
    noteAgentUsage('constructor', 'constructor', { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 });
    renderAgents();
    assert.match(agentsList.innerHTML, /__proto__/);
    assert.match(agentsList.innerHTML, /constructor/);

    panel.externalProviders = [
      { id: '1', name: '__proto__', keyTail: 'aa', kind: 'balance', currency: '¥', total: 1.5, granted: 0, paid: 1.5, fetchedAt: Date.now() },
      { id: '2', name: '__proto__', keyTail: 'bb', kind: 'balance', currency: '¥', total: 2.5, granted: 0, paid: 2.5, fetchedAt: Date.now() },
      { id: '3', name: 'constructor', keyTail: 'cc', kind: 'balance', currency: '¥', total: 3.5, granted: 0, paid: 3.5, fetchedAt: Date.now() }
    ];
    renderExternal();
    assert.match(externalList.innerHTML, /__proto__ ·aa/);
    assert.match(externalList.innerHTML, /__proto__ ·bb/);
    assert.match(externalList.innerHTML, /constructor/);
    assert.doesNotMatch(externalList.innerHTML, /NaN|\[object Object\]|function Object/);

    panel.widgetConfig.modules.pet.stat = 'constructor';
    panel.widgetConfig.modules.header.stat = '__proto__';
    renderPetStats();
    renderHeaderStat();
    assert.equal(panel.els.petLabel.textContent, '今日消耗');
    assert.equal(panel.els.headerStatLabel.textContent, '余额');
  } finally {
    panel.els = null;
    panel.externalProviders = [];
  }
  assertNoGlobalPollution();
});

test('bridge：会话切换缓存往返恢复 __proto__ 代理与模型，且不改变面板字典原型', () => {
  installBridge();
  markBridgeReady();
  const hostileSessions = JSON.parse(`{
    "session_proto": {
      "input": 40, "output": 4, "cacheRead": 10,
      "agents": {
        "__proto__": {
          "models": { "__proto__": { "input": 30, "output": 3, "cacheRead": 10, "records": 1 } },
          "firstAt": 1, "lastAt": 2
        },
        "constructor": {
          "models": { "constructor": { "input": 10, "output": 1, "cacheRead": 0, "records": 1 } },
          "firstAt": 3, "lastAt": 4
        }
      }
    }
  }`);
  try {
    globalThis.__kcm.push({ v: 1, type: 'usageDaily', daily: {}, sessions: hostileSessions, connected: true });
    globalThis.__kcm.push({ v: 1, type: 'status', status: 'constructor' });
    assert.equal(panel.metrics.agentStatus, 'idle');

    globalThis.__kcm.push({ v: 1, type: 'session', sid: 'session_proto', snapshot: { busy: false } });
    assert.equal(panel.metrics.inputTokens, 30);
    assert.equal(panel.agentTotals.__proto__.inputTokens, 20);
    assert.equal(panel.agentTotals.__proto__.cacheReadTokens, 10);

    globalThis.__kcm.push({
      v: 1,
      type: 'event',
      event: {
        type: 'turn.step.completed',
        agent_id: '__proto__',
        payload: { model: '__proto__', usage: { inputOther: 7, output: 1 } }
      }
    });
    assert.equal(panel.agentTotals.__proto__.inputTokens, 27);

    // 切走再切回：走 JSON 序列化缓存 + copyOwnKeys 恢复
    globalThis.__kcm.push({ v: 1, type: 'session', sid: 'session_other', snapshot: { busy: false } });
    assert.equal(Object.hasOwn(panel.agentTotals, '__proto__'), false);
    globalThis.__kcm.push({ v: 1, type: 'session', sid: 'session_proto', snapshot: { busy: false } });
    assert.equal(panel.agentTotals.__proto__.inputTokens, 27);
    assert.equal(panel.agentModels.__proto__.__proto__.outputTokens, 4);
    assert.equal(panel.metrics.inputTokens, 37);
  } finally {
    globalThis.__kcm?.push({ v: 1, type: 'session', sid: 'panel', snapshot: { busy: false } });
    panel.cliSessionSummary = {};
  }
  assertNoGlobalPollution();
});

test('session：扩展侧会话缓存往返与本地汇总恢复同样免疫原型键', async () => {
  const conn = {
    disconnect() {},
    connect() {},
    clearToolStatus() {},
    resetCursors() {},
    advanceCursors() {},
    setAgentWorkStatus() {}
  };
  initSession({ isDisposed: () => false, conn });
  setSessionToken('test-token');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ last_seq: 0, busy: false, usage: { input_tokens: 0, output_tokens: 0 } })
  });
  storageData.set(KimiCliUsage.SESSIONS_STORAGE_KEY, JSON.parse(`{
    "session_ext": {
      "input": 25, "output": 5, "cacheRead": 10,
      "agents": {
        "__proto__": {
          "models": { "__proto__": { "input": 25, "output": 5, "cacheRead": 10, "records": 1 } },
          "firstAt": 1, "lastAt": 1
        }
      }
    }
  }`));
  try {
    await startSession('session_ext');
    assert.equal(panel.agentTotals.__proto__.inputTokens, 15);
    assert.equal(panel.agentTotals.__proto__.cacheReadTokens, 10);

    noteAgentUsage('__proto__', '__proto__', { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 });
    await startSession('session_blank');
    assert.equal(Object.hasOwn(panel.agentTotals, '__proto__'), false);
    await startSession('session_ext');
    assert.equal(panel.agentTotals.__proto__.inputTokens, 20);
    assert.equal(panel.agentTotals.__proto__.outputTokens, 6);
    assert.equal(Object.hasOwn(panel.agentModels, '__proto__'), true);
    assert.equal(panel.agentModels.__proto__.__proto__.inputTokens, 20);
  } finally {
    globalThis.fetch = originalFetch;
    setSessionToken('');
    await startSession('');
  }
  assertNoGlobalPollution();
});
