import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createIndexedDBMock } from './background-test-helper.js';
import * as KimiCliUsage from '../src/cli-usage.js';
import { usageDayKey } from '../src/metrics.js';

const storageData = new Map();
let runtimeSendMessage = async () => ({ ok: false });

globalThis.indexedDB = createIndexedDBMock();
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.location = { protocol: 'http:', hostname: 'localhost', port: '58627' };
globalThis.chrome = {
  runtime: {
    id: 'usage-data-secondary-model',
    getURL: (p) => `chrome-extension://test/${p}`,
    async openOptionsPage() {},
    async sendMessage(msg) { return runtimeSendMessage(msg); }
  },
  permissions: { onRemoved: { addListener() {} } },
  tabs: {
    async query() { return []; },
    async sendMessage() {}
  },
  storage: {
    local: {
      async get(keys) {
        if (keys == null) return Object.fromEntries(storageData);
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

const { refreshCliUsage, disconnectCliUsage } = await import('../src/background/cli-scan.js');
const { panel, noteAgentUsage, resetMetrics, resetSessionAgents } = await import('../src/content/panel-state.js');
const { loadUsageDaily, initUsageDaily } = await import('../src/content/usage-daily.js');
const { renderAgents } = await import('../src/content/render.js');
const { installBridge, markBridgeReady } = await import('../src/panel-app/bridge.js');

initUsageDaily({ isDisposed: () => false });

function makeSessionsHandle(wireTextByPath = {}) {
  const workspaces = new Map();
  for (const [path, text] of Object.entries(wireTextByPath)) {
    const [ws, sid, , agent] = path.split('/');
    if (!workspaces.has(ws)) workspaces.set(ws, new Map());
    const sessions = workspaces.get(ws);
    if (!sessions.has(sid)) sessions.set(sid, new Map());
    sessions.get(sid).set(agent, text);
  }
  return {
    name: 'sessions',
    kind: 'directory',
    async *entries() {
      for (const [ws, sessions] of workspaces) {
        yield [ws, {
          kind: 'directory',
          async *entries() {
            for (const [sid, agents] of sessions) {
              yield [sid, {
                kind: 'directory',
                async getDirectoryHandle(name) {
                  if (name !== 'agents') throw new Error('not found');
                  return {
                    async *entries() {
                      for (const [agent, text] of agents) {
                        yield [agent, {
                          kind: 'directory',
                          async getFileHandle(fileName) {
                            if (fileName !== 'wire.jsonl') throw new Error('not found');
                            return {
                              async getFile() {
                                return new File([text], 'wire.jsonl', { lastModified: 1000 });
                              }
                            };
                          }
                        }];
                      }
                    }
                  };
                }
              }];
            }
          }
        }];
      }
    }
  };
}

function makeRootHandle({ configToml = null, wireTextByPath = {} } = {}) {
  const sessions = makeSessionsHandle(wireTextByPath);
  return {
    name: '.kimi-code',
    kind: 'directory',
    async queryPermission() { return 'granted'; },
    async getDirectoryHandle(name) {
      if (name !== 'sessions') throw new Error(`unexpected directory: ${name}`);
      return sessions;
    },
    async getFileHandle(name) {
      if (name !== 'config.toml' || configToml == null) throw new Error('not found');
      return { async getFile() { return new File([configToml], 'config.toml'); } };
    }
  };
}

function makeSessionsOnlyHandle(wireTextByPath = {}) {
  return {
    ...makeSessionsHandle(wireTextByPath),
    async queryPermission() { return 'granted'; }
  };
}

async function putHandle(handle) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('kimi-code-monitor');
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('file-handles')) {
        request.result.createObjectStore('file-handles');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise((resolve, reject) => {
    const request = db.transaction('file-handles', 'readwrite')
      .objectStore('file-handles')
      .put(handle, 'kimi-cli-sessions');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
  db.close();
}

const SECONDARY_KEY = KimiCliUsage.SECONDARY_MODEL_STORAGE_KEY;
const TODAY = usageDayKey(new Date());
const WIRE_LINE = `${JSON.stringify({
  type: 'usage.record',
  model: '__secondary__',
  usage: { inputOther: 10, output: 2 },
  time: Date.now()
})}\n`;

beforeEach(async () => {
  storageData.clear();
  runtimeSendMessage = async () => ({ ok: false });
  panel.els = null;
  resetMetrics();
  panel.usageDailyCache = {};
  panel.usageHourlyCache = {};
  panel.cliUsageConnected = false;
  panel.secondaryModelName = '';
  await disconnectCliUsage();
  storageData.clear();
});

test('扫描写入次级模型后，换到无 secondary_model 的目录或空扫描会移除旧键', async () => {
  await putHandle(makeRootHandle({
    configToml: '[secondary_model]\nmodel = "old-secondary"\n',
    wireTextByPath: { 'ws/session_1/agents/main/wire.jsonl': WIRE_LINE }
  }));
  let result = await refreshCliUsage({ force: true });
  assert.equal(result.ok, true);
  assert.equal(storageData.get(SECONDARY_KEY), 'old-secondary');

  // 换到只有 sessions 子目录的授权（读不到 config.toml）
  await putHandle(makeSessionsOnlyHandle({
    'ws/session_2/agents/main/wire.jsonl': WIRE_LINE
  }));
  result = await refreshCliUsage({ force: true });
  assert.equal(result.ok, true);
  assert.equal(storageData.has(SECONDARY_KEY), false, '换目录后不得残留旧次级模型');

  // 再写一次，然后扫描完全为空且无 config.toml 的目录
  await putHandle(makeRootHandle({
    configToml: '[secondary_model]\nmodel = "another-secondary"\n',
    wireTextByPath: { 'ws/session_1/agents/main/wire.jsonl': WIRE_LINE }
  }));
  await refreshCliUsage({ force: true });
  assert.equal(storageData.get(SECONDARY_KEY), 'another-secondary');

  await putHandle(makeSessionsOnlyHandle({}));
  result = await refreshCliUsage({ force: true });
  assert.equal(result.ok, true);
  assert.equal(result.fileCount, 0);
  assert.equal(storageData.has(SECONDARY_KEY), false, '空扫描也必须清掉旧次级模型');
});

test('断开连接移除 SECONDARY_MODEL_STORAGE_KEY 及全部 CLI 用量缓存', async () => {
  await putHandle(makeRootHandle({
    configToml: '[secondary_model]\nmodel = "old-secondary"\n',
    wireTextByPath: { 'ws/session_1/agents/main/wire.jsonl': WIRE_LINE }
  }));
  await refreshCliUsage({ force: true });
  assert.equal(storageData.get(SECONDARY_KEY), 'old-secondary');
  assert.ok(storageData.has(KimiCliUsage.DAILY_STORAGE_KEY));

  const result = await disconnectCliUsage();
  assert.equal(result.ok, true);
  for (const key of [
    SECONDARY_KEY,
    KimiCliUsage.DAILY_STORAGE_KEY,
    KimiCliUsage.HOURLY_STORAGE_KEY,
    KimiCliUsage.INDEX_STORAGE_KEY,
    KimiCliUsage.SESSIONS_STORAGE_KEY,
    KimiCliUsage.STATE_STORAGE_KEY
  ]) {
    assert.equal(storageData.has(key), false, `${key} 应在断开时移除`);
  }
});

test('并发刷新共用同一扫描 promise，不会启动两次扫描', async () => {
  let directoryCalls = 0;
  const base = makeRootHandle({
    configToml: '[secondary_model]\nmodel = "concurrent-secondary"\n',
    wireTextByPath: { 'ws/session_1/agents/main/wire.jsonl': WIRE_LINE }
  });
  const slowHandle = {
    ...base,
    async getDirectoryHandle(name) {
      directoryCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return base.getDirectoryHandle(name);
    }
  };
  await putHandle(slowHandle);
  const first = refreshCliUsage({ force: false });
  const second = refreshCliUsage({ force: false });
  assert.equal(first, second);
  const [left, right] = await Promise.all([first, second]);
  assert.equal(left.ok, true);
  assert.equal(right.ok, true);
  assert.equal(directoryCalls, 1);
  assert.equal(storageData.get(SECONDARY_KEY), 'concurrent-secondary');
});

test('断开连接等待进行中的扫描结束，扫描写入的次级模型不会复活', async () => {
  const base = makeRootHandle({
    configToml: '[secondary_model]\nmodel = "slow-secondary"\n',
    wireTextByPath: { 'ws/session_1/agents/main/wire.jsonl': WIRE_LINE }
  });
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const slowHandle = {
    ...base,
    async getDirectoryHandle(name) {
      await gate;
      return base.getDirectoryHandle(name);
    }
  };
  await putHandle(slowHandle);
  const scanning = refreshCliUsage({ force: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const disconnecting = disconnectCliUsage();
  releaseRead();
  await Promise.all([scanning, disconnecting]);
  assert.equal(storageData.has(SECONDARY_KEY), false);
  assert.equal(storageData.has(KimiCliUsage.STATE_STORAGE_KEY), false);
});

test('loadUsageDaily 仅在已连接时采用存储中的次级模型名', async () => {
  storageData.set(SECONDARY_KEY, 'stale-secondary');
  storageData.set(KimiCliUsage.DAILY_STORAGE_KEY, { [TODAY]: { input: 100, output: 10, cacheRead: 0 } });
  storageData.set(KimiCliUsage.HOURLY_STORAGE_KEY, {});

  runtimeSendMessage = async (msg) => msg?.type === 'cli.usage.status'
    ? { ok: true, connected: true, canRefresh: false }
    : { ok: false };
  await loadUsageDaily();
  assert.equal(panel.secondaryModelName, 'stale-secondary');
  assert.equal(panel.usageDailyCache[TODAY].input, 100);

  // 权限被撤销 / 已断开：即使存储里还有旧值也不采用
  runtimeSendMessage = async (msg) => msg?.type === 'cli.usage.status'
    ? { ok: true, connected: false, canRefresh: false }
    : { ok: false };
  await loadUsageDaily();
  assert.equal(panel.secondaryModelName, '');
  assert.deepEqual(panel.usageDailyCache, {});

  // 非本机敏感端口：直接清空
  panel.secondaryModelName = 'in-memory-secondary';
  globalThis.location = { protocol: 'https:', hostname: 'code-rc.kimi.com', port: '' };
  try {
    await loadUsageDaily();
    assert.equal(panel.secondaryModelName, '');
  } finally {
    globalThis.location = { protocol: 'http:', hostname: 'localhost', port: '58627' };
  }

  // 状态查询异常：同样清空
  panel.secondaryModelName = 'in-memory-secondary';
  runtimeSendMessage = async () => { throw new Error('SW unavailable'); };
  await loadUsageDaily();
  assert.equal(panel.secondaryModelName, '');
});

test('状态查询失败时清空次级模型状态并重绘代理行，DOM 不残留旧回退模型名', async () => {
  const agentsList = { innerHTML: '' };
  panel.els = { agentsList };
  try {
    noteAgentUsage('agent-1', '__secondary__', { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 });
    panel.cliUsageConnected = true;
    panel.secondaryModelName = 'stale-secondary';
    renderAgents();
    assert.match(agentsList.innerHTML, /stale-secondary/);

    runtimeSendMessage = async () => { throw new Error('SW unavailable'); };
    await loadUsageDaily();

    assert.equal(panel.cliUsageConnected, false);
    assert.equal(panel.secondaryModelName, '');
    assert.doesNotMatch(agentsList.innerHTML, /stale-secondary/);
    assert.match(agentsList.innerHTML, /子代理/);
  } finally {
    panel.els = null;
    resetSessionAgents();
  }
});

test('bridge 的 usageDaily 消息仅在连接态设置次级模型名', () => {
  installBridge();
  markBridgeReady();
  try {
    globalThis.__kcm.push({ v: 1, type: 'usageDaily', daily: {}, connected: true, secondaryModel: 'step-5' });
    assert.equal(panel.secondaryModelName, 'step-5');

    globalThis.__kcm.push({ v: 1, type: 'usageDaily', daily: {}, connected: true });
    assert.equal(panel.secondaryModelName, '');

    globalThis.__kcm.push({ v: 1, type: 'usageDaily', daily: {}, connected: true, secondaryModel: 'step-5' });
    globalThis.__kcm.push({ v: 1, type: 'usageDaily', daily: {}, connected: false, secondaryModel: 'step-5' });
    assert.equal(panel.secondaryModelName, '');
  } finally {
    panel.cliUsageConnected = false;
    panel.secondaryModelName = '';
    panel.usageDailyCache = {};
    panel.usageHourlyCache = {};
  }
});
