// 后台安全边界（src/background/dynamic-hosts.js + src/background/sender-guard.js）：
// 拒绝 http://*/* 等通配动态主机、限定当前标签页具体 origin 或显式白名单、
// 保留 permissions.contains 复核；消息守卫强制 sender.id === chrome.runtime.id。
import test from 'node:test';
import assert from 'node:assert/strict';

function installChromeStub() {
  const storage = new Map();
  const calls = {
    storageSet: [],
    registerContentScripts: [],
    updateDynamicRules: [],
    tabsReload: [],
    permissionsContains: []
  };
  const state = {
    activeTabs: [],
    queryTabs: null,
    permissionsGranted: true,
    runtimeId: 'test-ext-id'
  };
  globalThis.chrome = {
    runtime: {
      get id() {
        return state.runtimeId;
      }
    },
    storage: {
      local: {
        get: async (key) => ({ [key]: storage.get(key) }),
        set: async (obj) => {
          calls.storageSet.push(obj);
          for (const [k, v] of Object.entries(obj)) storage.set(k, v);
        },
        remove: async (key) => {
          storage.delete(key);
        }
      }
    },
    scripting: {
      registerContentScripts: async (defs) => calls.registerContentScripts.push(defs),
      unregisterContentScripts: async () => {},
    },
    declarativeNetRequest: {
      getDynamicRules: async () => [],
      updateDynamicRules: async (arg) => calls.updateDynamicRules.push(arg)
    },
    tabs: {
      query: async (arg) => (state.queryTabs ? state.queryTabs(arg) : arg?.active ? state.activeTabs : []),
      reload: async (tabId, opts) => calls.tabsReload.push({ tabId, opts })
    },
    permissions: {
      contains: async (req) => {
        calls.permissionsContains.push(req);
        return state.permissionsGranted;
      },
      onRemoved: { addListener() {} }
    }
  };
  return { storage, calls, state };
}

const { storage, calls, state } = installChromeStub();
const hosts = await import('../src/background/dynamic-hosts.js');
const { authorizeMessage } = await import('../src/background/sender-guard.js');

function resetCalls() {
  for (const list of Object.values(calls)) list.length = 0;
}

test('动态主机：拒绝 http://*/*、https://*/*、子域/端口通配与畸形 pattern，且不产生任何副作用', async () => {
  const invalid = [
    'http://*/*',
    'https://*/*',
    '*://*/*',
    'http://*.example.com/*',
    'https://*.example.com/*',
    'http://*example.com/*',
    'http://example.com:*/*',
    'http://user:pass@example.com/*',
    'http://example.com:0/*',
    'http://example.com:65536/*',
    'http://example.com:abc/*',
    'http://example.com:080/*',
    'http://example.com:80/*',
    'http://example.com/path/*',
    'http://example.com',
    'ftp://example.com/*',
    'chrome://*/*',
    ''
  ];
  for (const pattern of invalid) {
    resetCalls();
    await assert.rejects(() => hosts.grantExtraWebHost(pattern), /无效的站点地址/, pattern);
    await assert.rejects(() => hosts.revokeExtraWebHost(pattern), /无效的站点地址/, pattern);
    assert.equal(calls.storageSet.length, 0, pattern);
    assert.equal(calls.registerContentScripts.length, 0, pattern);
    assert.equal(calls.updateDynamicRules.length, 0, pattern);
    assert.equal(calls.tabsReload.length, 0, pattern);
  }
  assert.deepEqual(await hosts.listExtraWebHosts(), []);
});

test('动态主机：可读取当前标签页时只允许其具体 origin 或显式静态白名单', async () => {
  state.activeTabs = [{ id: 7, url: 'http://192.168.1.10:3000/sessions/s1' }];
  try {
    await assert.rejects(
      () => hosts.grantExtraWebHost('http://192.168.1.10:4000/*'),
      /只能为当前标签页启用站点访问/
    );
    await assert.rejects(
      () => hosts.grantExtraWebHost('http://other-host:3000/*'),
      /只能为当前标签页启用站点访问/
    );
    assert.equal(calls.permissionsContains.length, 0, '非当前标签页 origin 不应进入授权登记');

    const ok = await hosts.grantExtraWebHost('http://192.168.1.10:3000/*');
    assert.equal(ok.ok, true);
    assert.deepEqual(calls.permissionsContains.at(-1), { origins: ['http://192.168.1.10:3000/*'] });

    const whitelisted = await hosts.grantExtraWebHost('https://code-rc.kimi.com/*');
    assert.equal(whitelisted.ok, true);
  } finally {
    state.activeTabs = [];
    await hosts.revokeExtraWebHost('http://192.168.1.10:3000/*');
    await hosts.revokeExtraWebHost('https://code-rc.kimi.com/*');
  }
});

test('动态主机：当前标签页为非 http(s) 页面时拒绝登记', async () => {
  state.activeTabs = [{ id: 8, url: 'chrome://extensions/' }];
  try {
    await assert.rejects(
      () => hosts.grantExtraWebHost('http://192.168.1.10:3000/*'),
      /只能为当前标签页启用站点访问/
    );
  } finally {
    state.activeTabs = [];
  }
});

test('动态主机：当前标签页为空、缺失 url 或 tabs.query 失败/不可用时拒绝登记', async () => {
  const originalTabs = chrome.tabs;
  const scenarios = [
    ['空标签页结果', () => {}],
    ['缺失 tab.url', () => { state.activeTabs = [{ id: 10 }]; }],
    ['非法 tab.url', () => { state.activeTabs = [{ id: 11, url: 'not a url' }]; }],
    ['tabs.query 拒绝', () => { state.queryTabs = async () => { throw new Error('tabs unavailable'); }; }],
    ['tabs.query 不可用', () => { delete chrome.tabs; }]
  ];
  try {
    for (const [label, setup] of scenarios) {
      state.activeTabs = [];
      state.queryTabs = null;
      chrome.tabs = originalTabs;
      setup();
      resetCalls();
      await assert.rejects(
        () => hosts.grantExtraWebHost('https://unrelated.example/*'),
        /无法确认当前标签页地址/,
        label
      );
      assert.deepEqual(await hosts.listExtraWebHosts(), [], label);
      assert.equal(calls.storageSet.length, 0, label);
      assert.equal(calls.registerContentScripts.length, 0, label);
      assert.equal(calls.updateDynamicRules.length, 0, label);
      assert.equal(calls.tabsReload.length, 0, label);
      assert.equal(calls.permissionsContains.length, 0, label);
    }
  } finally {
    chrome.tabs = originalTabs;
    state.activeTabs = [];
    state.queryTabs = null;
  }
});

test('动态主机：保留 permissions.contains 后台复核，未授予权限时不登记', async () => {
  state.activeTabs = [{ id: 9, url: 'http://192.168.1.10:3000/sessions/s1' }];
  state.permissionsGranted = false;
  resetCalls();
  try {
    await assert.rejects(
      () => hosts.grantExtraWebHost('http://192.168.1.10:3000/*'),
      /未授予站点访问权限/
    );
    assert.deepEqual(await hosts.listExtraWebHosts(), []);
    assert.equal(calls.registerContentScripts.length, 0);
    assert.equal(calls.updateDynamicRules.length, 0);
  } finally {
    state.activeTabs = [];
    state.permissionsGranted = true;
  }
});

test('动态主机：存储中被污染/遗留的通配 pattern 在读取与同步时全部失效', async () => {
  storage.set('kimiExtraWebHosts', [
    'http://*/*',
    'https://*/*',
    'http://*.evil.example/*',
    'http://192.168.1.5:3000/*'
  ]);
  resetCalls();
  assert.deepEqual(await hosts.listExtraWebHosts(), ['http://192.168.1.5:3000/*']);
  assert.equal(await hosts.isAuthorizedContentUrl('http://unrelated.example/page'), false);
  assert.equal(await hosts.isAuthorizedContentUrl('https://unrelated.example/page'), false);
  assert.equal(await hosts.isAuthorizedContentUrl('http://192.168.1.5:3000/sessions/1'), true);

  await hosts.syncExtraWebHosts();
  assert.deepEqual(calls.registerContentScripts.at(-1)[0].matches, ['http://192.168.1.5:3000/*']);
  assert.deepEqual(
    calls.updateDynamicRules.at(-1).addRules.map((rule) => rule.condition.urlFilter),
    ['|http://192.168.1.5:3000/']
  );
  storage.delete('kimiExtraWebHosts');
});

test('消息守卫：sender.id 缺失或不等于 chrome.runtime.id 时一律拒绝', async () => {
  const url = 'http://127.0.0.1:58627/sessions/s1';
  for (const sender of [
    undefined,
    null,
    {},
    { url: 'chrome-extension://test-ext-id/popup.html' },
    { id: 'other-ext', url: 'chrome-extension://test-ext-id/popup.html' },
    { id: '', url },
    { id: 'other-ext', url, tab: { id: 1, url } }
  ]) {
    assert.equal(await authorizeMessage('quota.fetch', sender), false);
    assert.equal(await authorizeMessage('accounts.remove', sender), false);
    assert.equal(await authorizeMessage('hosts.grant', sender), false);
  }

  state.runtimeId = '';
  try {
    assert.equal(
      await authorizeMessage('accounts.remove', { id: '', url: 'chrome-extension:///popup.html' }),
      false
    );
  } finally {
    state.runtimeId = 'test-ext-id';
  }
});

test('消息守卫：扩展自有页面按自身 URL 前缀放行，无 tab 的非扩展 URL 拒绝', async () => {
  assert.equal(
    await authorizeMessage('accounts.remove', { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/popup.html' }),
    true
  );
  assert.equal(
    await authorizeMessage('accounts.remove', {
      id: 'test-ext-id',
      url: 'chrome-extension://test-ext-id/popup.html',
      tab: { id: 3 }
    }),
    true
  );
  assert.equal(
    await authorizeMessage('accounts.remove', { id: 'test-ext-id', url: 'https://evil.example/' }),
    false
  );
  assert.equal(await authorizeMessage('accounts.remove', { id: 'test-ext-id' }), false);
});

test('消息守卫：内容脚本保留白名单、授权来源与收藏写入限制', async () => {
  const local = { id: 'test-ext-id', url: 'http://127.0.0.1:58627/sessions/s1', tab: { id: 1 } };
  assert.equal(await authorizeMessage('quota.fetch', local), true);
  assert.equal(await authorizeMessage('bookmarks.mutate', local), true);
  assert.equal(await authorizeMessage('accounts.remove', local), false);
  assert.equal(await authorizeMessage('hosts.grant', local), false);

  storage.set('kimiExtraWebHosts', ['http://192.168.1.5:3000/*']);
  const dynamic = { id: 'test-ext-id', url: 'http://192.168.1.5:3000/sessions/s1', tab: { id: 2 } };
  assert.equal(await authorizeMessage('quota.fetch', dynamic), true);
  assert.equal(await authorizeMessage('bookmarks.mutate', dynamic), false);
  assert.equal(await authorizeMessage('hosts.grant', dynamic), false);
  storage.delete('kimiExtraWebHosts');
});
