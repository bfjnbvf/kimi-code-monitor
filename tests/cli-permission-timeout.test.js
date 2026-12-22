import test from 'node:test';
import assert from 'node:assert/strict';

import { createIndexedDBMock } from './background-test-helper.js';

const storageData = new Map([
  ['kimiCliUsageState', { connected: true, directoryName: '.kimi-code', fileCount: 492 }]
]);
let sendMessageImpl = async () => ({ ok: true, connected: true, canRefresh: false, permission: 'granted' });

globalThis.indexedDB = createIndexedDBMock();
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.location = { protocol: 'http:', hostname: 'localhost', port: '58627' };
globalThis.chrome = {
  permissions: { onRemoved: { addListener() {} } },
  runtime: {
    async sendMessage(message) { return sendMessageImpl(message); }
  },
  storage: {
    local: {
      async get(keys) {
        if (keys == null) return Object.fromEntries(storageData);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (storageData.has(key)) out[key] = storageData.get(key);
        return out;
      },
      async set(items) { for (const [k, v] of Object.entries(items)) storageData.set(k, v); },
      async remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) storageData.delete(k); }
    }
  }
};

const { permissionState, requestReadPermission } = await import('../src/cli-usage.js');
const { getCliUsageStatus, refreshCliUsage } = await import('../src/background/cli-scan.js');
const { panel } = await import('../src/content/panel-state.js');
const { loadUsageDaily, initUsageDaily } = await import('../src/content/usage-daily.js');

initUsageDaily({ isDisposed: () => false });

async function seedHandle(handle) {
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

const neverSettles = () => new Promise(() => {});

test('permissionState：queryPermission 永不 resolve 时按超时降级为 prompt 并清理计时器', async () => {
  const start = Date.now();
  const result = await permissionState({ queryPermission: neverSettles }, 40);
  assert.equal(result, 'prompt');
  assert.ok(Date.now() - start < 1_000);

  assert.equal(await permissionState({ queryPermission: async () => 'granted' }), 'granted');
  assert.equal(await permissionState({ queryPermission: async () => 'denied' }), 'denied');
  assert.equal(await permissionState({ queryPermission: async () => { throw new Error('x'); } }), 'denied');
  assert.equal(await permissionState({ queryPermission: () => { throw new Error('sync'); } }), 'denied');
  assert.equal(await permissionState(null), 'missing');
});

test('requestReadPermission：requestPermission 挂起或超时降级为 prompt，迟到 reject 不产生未处理拒绝', async () => {
  assert.equal(await requestReadPermission({ requestPermission: neverSettles }, 40), 'prompt');
  assert.equal(await requestReadPermission({ requestPermission: async () => 'granted' }), 'granted');
  assert.equal(await requestReadPermission({ requestPermission: async () => 'denied' }), 'denied');
  assert.equal(await requestReadPermission({ requestPermission: async () => undefined }, 40), 'prompt');
  assert.equal(await requestReadPermission(null), 'denied');

  let lateRejectTimer = null;
  const slowReject = () => new Promise((_, reject) => {
    lateRejectTimer = setTimeout(() => reject(new Error('late')), 120);
  });
  assert.equal(await requestReadPermission({ requestPermission: slowReject }, 30), 'prompt');
  await new Promise((resolve) => setTimeout(resolve, 160));
  clearTimeout(lateRejectTimer);
});

test('后台 getCliUsageStatus 与 refreshCliUsage：句柄权限查询永久挂起时也不死等，且不破坏权限边界', async (t) => {
  await seedHandle({ name: '.kimi-code', kind: 'directory', queryPermission: neverSettles });

  const started = Date.now();
  const status = await getCliUsageStatus();
  assert.ok(Date.now() - started < 5_000, 'getCliUsageStatus 应在权限超时窗口内返回');
  assert.equal(status.ok, true);
  assert.equal(status.permission, 'prompt');
  assert.equal(status.connected, true, '已有扫描数据的 connected=true 在 prompt 下应继续展示');
  assert.equal(status.canRefresh, false, 'prompt 下不允许刷新');
  assert.equal(status.fileCount, 492);

  const refresh = await refreshCliUsage({ force: true });
  assert.equal(refresh.ok, false);
  assert.equal(refresh.code, 'CLI_PERMISSION_REQUIRED');
});

test('前端 loadUsageDaily：后台 cli.usage.status 永不返回时经消息超时落入 catch 并触发重绘', async (t) => {
  const prevFetch = globalThis.fetch;
  globalThis.location.origin = 'http://localhost:58627';
  globalThis.fetch = async () => { throw new Error('no server'); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const prevSend = sendMessageImpl;
  sendMessageImpl = () => new Promise(() => {});
  panel.cliUsageConnected = true;
  try {
    const pending = loadUsageDaily();
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(8_000);
    await pending;
    assert.equal(panel.cliUsageConnected, false);
    assert.equal(panel.secondaryModelName, '');
  } finally {
    sendMessageImpl = prevSend;
    globalThis.fetch = prevFetch;
    t.mock.timers.reset();
  }
});
