// tidy.lab.ensure 完整链路回归：popup send → background onMessage（来源守卫）
// → relayToKimiWebTab（静态/动态授权标签页查询 + 活跃页优先）→ 内容脚本
// session-tidy 执行器 → 响应原路返回 popup。
// 直接加载真实构建产物 dist/background.js 与 dist/content.js（npm test 先构建）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

import { send } from '../src/popup/shared.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_ID = 'kcm-tidy-relay-test';
const LAB_KEY = 'kimi-web.sidebar-multi-tab';
const backgroundBundle = fs.readFileSync(path.join(ROOT, 'dist', 'background.js'), 'utf8');
const contentBundle = fs.readFileSync(path.join(ROOT, 'dist', 'content.js'), 'utf8');

function storageArea(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      if (keys == null) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]]));
    },
    async set(values) {
      Object.assign(data, values);
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    }
  };
}

async function dispatchToListeners(listeners, message, sender) {
  for (const listener of listeners) {
    const result = await new Promise((resolve) => {
      const keepAlive = listener(message, sender, resolve);
      if (keepAlive !== true) resolve(undefined);
    });
    if (result !== undefined) return result;
  }
  return undefined;
}

async function createRelayHarness({
  local = {},
  tabs = [{ id: 1, active: true, url: 'http://127.0.0.1:58627/sessions/s1' }],
  failSendMessage = false
} = {}) {
  const localArea = storageArea(local);
  const sessionArea = storageArea();
  const bgListeners = [];
  const tabListeners = new Map();
  const relayedMessages = [];
  const queriedPatterns = [];
  let currentTabs = tabs.map((tab) => ({ ...tab }));

  const chromeMock = {
    runtime: {
      id: EXT_ID,
      getManifest: () => ({ version: 'test' }),
      getURL: (p) => `chrome-extension://${EXT_ID}/${p}`,
      onMessage: { addListener: (fn) => bgListeners.push(fn) },
      onInstalled: { addListener() {} }
    },
    alarms: {
      onAlarm: { addListener() {} },
      get: async () => null,
      create: async () => {},
      clear: async () => true
    },
    notifications: {
      onClicked: { addListener() {} },
      create: async () => 'notification-id',
      clear: async () => true
    },
    permissions: {
      onRemoved: { addListener() {} },
      contains: async () => false
    },
    storage: { local: localArea, session: sessionArea },
    tabs: {
      query: async ({ url }) => {
        queriedPatterns.push(...url);
        return currentTabs.filter((tab) => url.some((pattern) => {
          const prefix = pattern.replace(/\*$/, '');
          return tab.url.startsWith(prefix);
        }));
      },
      sendMessage: async (tabId, message) => {
        if (failSendMessage) throw new Error('Could not establish connection. Receiving end does not exist.');
        const listeners = tabListeners.get(tabId);
        if (!listeners) throw new Error(`No content script in tab ${tabId}`);
        relayedMessages.push({ tabId, message });
        const tab = currentTabs.find((item) => item.id === tabId);
        return dispatchToListeners(listeners, message, {
          id: EXT_ID,
          tab: { id: tabId, url: tab?.url },
          url: tab?.url
        });
      },
      create: async () => ({ id: 99 }),
      remove: async () => {},
      update: async () => {},
      reload: async () => {}
    }
  };

  const sandbox = {
    chrome: chromeMock,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => {
      throw new Error('unexpected background fetch');
    },
    AbortController,
    AbortSignal,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    atob,
    btoa,
    indexedDB: {
      open() {
        const req = {};
        queueMicrotask(() => req.onerror?.({ target: req }));
        return req;
      }
    }
  };
  vm.runInContext(backgroundBundle, vm.createContext(sandbox), { filename: 'dist/background.js' });
  assert.equal(bgListeners.length, 1, 'background 应注册唯一的 onMessage 路由');

  async function openContentTab(tab) {
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', () => {});
    const dom = new JSDOM('<!DOCTYPE html><html><body><aside class="side"><div class="col"><div class="side-footer"></div></div></aside></body></html>', {
      url: tab.url,
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      virtualConsole
    });
    const { window } = dom;
    const listeners = [];
    tabListeners.set(tab.id, listeners);
    const reloadDelays = [];
    const realSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (cb, delay = 0, ...args) => {
      if (delay === 1_500) reloadDelays.push(delay);
      return realSetTimeout(cb, delay, ...args);
    };
    window.WebSocket = class {
      constructor() { this.readyState = 0; }
      send() {}
      close() {}
    };
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { usage: { input_tokens: 0, output_tokens: 0 }, last_seq: 0, busy: false } }),
      text: async () => ''
    });
    window.chrome = {
      runtime: {
        id: EXT_ID,
        getURL: (p) => `chrome-extension://${EXT_ID}/${p}`,
        onMessage: { addListener: (fn) => listeners.push(fn) },
        sendMessage: (message) => dispatchToBackground(message, {
          id: EXT_ID,
          tab: { id: tab.id, url: tab.url },
          url: tab.url
        })
      },
      storage: { local: localArea, session: sessionArea, onChanged: { addListener() {} } }
    };
    const script = window.document.createElement('script');
    script.textContent = contentBundle;
    window.document.body.appendChild(script);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(listeners.length > 0, '内容脚本应注册 runtime.onMessage 监听');
    return { dom, window, reloadDelays };
  }

  function dispatchToBackground(message, sender) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) reject(new Error('background 未在超时内响应'));
      }, 2_000);
      const keepAlive = bgListeners[0](message, sender, (response) => {
        settled = true;
        clearTimeout(timer);
        resolve(response);
      });
      if (keepAlive !== true && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      }
    });
  }

  const previousChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      id: EXT_ID,
      sendMessage: (message) => dispatchToBackground(message, {
        id: EXT_ID,
        url: `chrome-extension://${EXT_ID}/popup.html`
      })
    }
  };

  const opened = [];
  return {
    localArea,
    relayedMessages,
    queriedPatterns,
    async openTab(tab) {
      const page = await openContentTab(tab);
      opened.push(page);
      return page;
    },
    setTabs(next) {
      currentTabs = next.map((tab) => ({ ...tab }));
    },
    fromContent(tabId, message) {
      const tab = currentTabs.find((item) => item.id === tabId);
      return dispatchToBackground(message, { id: EXT_ID, tab: { id: tabId, url: tab?.url }, url: tab?.url });
    },
    fromSender(message, sender) {
      return dispatchToBackground(message, sender);
    },
    async cleanup() {
      globalThis.chrome = previousChrome;
      for (const page of opened) page.dom.window.close();
    }
  };
}

test('tidy.lab.ensure 全链路：popup → background → 活跃 Kimi Web 标签页 → 内容脚本 → 响应返回 popup', async () => {
  const harness = await createRelayHarness({
    tabs: [
      { id: 1, active: false, url: 'http://127.0.0.1:58627/sessions/background-tab' },
      { id: 2, active: true, url: 'http://127.0.0.1:58627/sessions/active-tab' }
    ]
  });
  try {
    const inactive = await harness.openTab({ id: 1, url: 'http://127.0.0.1:58627/sessions/background-tab' });
    const active = await harness.openTab({ id: 2, url: 'http://127.0.0.1:58627/sessions/active-tab' });

    const response = await send('tidy.lab.ensure');
    assert.deepEqual({ ...response }, { ok: true, changed: true, reloading: true });
    assert.equal(active.window.localStorage.getItem(LAB_KEY), '1', '活跃标签页应写入多标签页侧栏开关');
    assert.equal(inactive.window.localStorage.getItem(LAB_KEY), null, '非活跃标签页不应被写入');
    assert.equal(harness.relayedMessages.length, 1);
    assert.equal(harness.relayedMessages[0].tabId, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(harness.relayedMessages[0].message)), {
      type: 'tidy.lab.ensure',
      payload: {}
    });
    assert.ok(active.window.document.getElementById('ksb-tidy-lab-notice'), '应显示即将刷新提示');
    assert.deepEqual(active.reloadDelays, [1_500], '应安排延迟刷新让 sendResponse 先返回');

    const second = await send('tidy.lab.ensure');
    assert.deepEqual({ ...second }, { ok: true, changed: false }, '已开启时幂等返回 changed:false');
    assert.deepEqual(active.reloadDelays, [1_500], '已开启时不重复安排刷新');
  } finally {
    await harness.cleanup();
  }
});

test('tidy.lab.ensure 中继覆盖动态授权的 Kimi Web 站点', async () => {
  const harness = await createRelayHarness({
    local: { kimiExtraWebHosts: ['http://192.168.1.5:3000/*'] },
    tabs: [{ id: 7, active: true, url: 'http://192.168.1.5:3000/sessions/lan-session' }]
  });
  try {
    const page = await harness.openTab({ id: 7, url: 'http://192.168.1.5:3000/sessions/lan-session' });
    const response = await send('tidy.lab.ensure');
    assert.deepEqual({ ...response }, { ok: true, changed: true, reloading: true });
    assert.equal(page.window.localStorage.getItem(LAB_KEY), '1');
    assert.ok(harness.queriedPatterns.includes('http://192.168.1.5:3000/*'));
  } finally {
    await harness.cleanup();
  }
});

test('tidy.lab.ensure 无打开页面或内容脚本未就绪时返回结构化错误', async () => {
  const noTab = await createRelayHarness({ tabs: [] });
  try {
    const response = await send('tidy.lab.ensure');
    assert.equal(response?.ok, false);
    assert.equal(response?.code, 'NO_WEB_TAB');
  } finally {
    await noTab.cleanup();
  }

  const staleTab = await createRelayHarness({
    tabs: [{ id: 3, active: true, url: 'http://127.0.0.1:58627/sessions/s1' }],
    failSendMessage: true
  });
  try {
    const response = await send('tidy.lab.ensure');
    assert.equal(response?.ok, false);
    assert.equal(response?.code, 'CONTENT_UNAVAILABLE');
  } finally {
    await staleTab.cleanup();
  }
});

test('tidy.lab.ensure 保留来源校验：内容脚本、未授权站点与他方扩展均拒绝且不转发', async () => {
  const harness = await createRelayHarness();
  try {
    const page = await harness.openTab({ id: 1, url: 'http://127.0.0.1:58627/sessions/s1' });

    const fromContent = await harness.fromContent(1, { type: 'tidy.lab.ensure', payload: {} });
    assert.equal(fromContent?.ok, false);
    assert.equal(fromContent?.code, 'UNTRUSTED_SENDER');

    const fromEvilWeb = await harness.fromSender(
      { type: 'tidy.lab.ensure' },
      { id: EXT_ID, url: 'https://evil.example.com/', tab: { id: 9, url: 'https://evil.example.com/' } }
    );
    assert.equal(fromEvilWeb?.code, 'UNTRUSTED_SENDER');

    const fromOtherExt = await harness.fromSender(
      { type: 'tidy.lab.ensure' },
      { id: 'other-extension', url: 'chrome-extension://other-extension/popup.html', tab: { id: 10 } }
    );
    assert.equal(fromOtherExt?.code, 'UNTRUSTED_SENDER');

    assert.equal(harness.relayedMessages.length, 0, '未授权来源不得触发标签页转发');
    assert.equal(page.window.localStorage.getItem(LAB_KEY), null);

    // 扩展选项页以标签页打开（sender 带 tab + 自身扩展 URL）仍应放行
    const fromOptionsTab = await harness.fromSender(
      { type: 'tidy.lab.ensure' },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html`, tab: { id: 11, url: `chrome-extension://${EXT_ID}/popup.html` } }
    );
    assert.deepEqual({ ...fromOptionsTab }, { ok: true, changed: true, reloading: true });
  } finally {
    await harness.cleanup();
  }
});
