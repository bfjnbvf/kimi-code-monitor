import test from 'node:test';
import assert from 'node:assert/strict';

import { createIndexedDBMock } from './background-test-helper.js';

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

globalThis.chrome = {
  permissions: { onRemoved: { addListener() {} } }
};

const {
  normalizeAuthorizationUrl,
  startOAuth,
  clearPendingAuthorization
} = await import('../src/background/oauth.js');

function setupRuntime(t, { local = {}, session = {}, deviceResponse } = {}) {
  const localArea = storageArea(local);
  const sessionArea = storageArea(session);
  const createdTabs = [];
  const updatedTabs = [];
  const removedTabs = [];

  globalThis.indexedDB = createIndexedDBMock();
  globalThis.fetch = async (url) => {
    if (String(url).includes('device_authorization')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            device_code: 'device-1',
            user_code: 'CODE-1',
            expires_in: 900,
            interval: 5,
            ...deviceResponse
          };
        }
      };
    }
    if (String(url).includes('/token')) {
      return {
        ok: false,
        status: 400,
        async json() { return { error: 'authorization_pending' }; }
      };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  globalThis.chrome = {
    alarms: {
      async create() {},
      async clear() { return true; },
      async get() { return null; }
    },
    permissions: { onRemoved: { addListener() {} } },
    runtime: {
      getManifest() { return { version: 'test' }; }
    },
    storage: { local: localArea, session: sessionArea },
    tabs: {
      async create({ url }) {
        createdTabs.push(url);
        return { id: 10 + createdTabs.length };
      },
      async query() { return []; },
      async remove(id) { removedTabs.push(id); },
      async sendMessage() {},
      async update(id, props) { updatedTabs.push({ id, ...props }); }
    }
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform: 'test', userAgent: 'test' },
    configurable: true,
    writable: true,
    enumerable: true
  });

  t.after(async () => {
    await clearPendingAuthorization();
  });

  return { local: localArea.data, session: sessionArea.data, createdTabs, updatedTabs, removedTabs };
}

test('normalizeAuthorizationUrl 接受并规范化官方授权地址（auth.kimi.com 与 www.kimi.com）', () => {
  assert.equal(
    normalizeAuthorizationUrl('https://auth.kimi.com/activate'),
    'https://auth.kimi.com/activate'
  );
  assert.equal(
    normalizeAuthorizationUrl('https://auth.kimi.com/oauth/device?user_code=ABCD-1234'),
    'https://auth.kimi.com/oauth/device?user_code=ABCD-1234'
  );
  assert.equal(
    normalizeAuthorizationUrl('HTTPS://AUTH.KIMI.COM:443/activate'),
    'https://auth.kimi.com/activate'
  );
  assert.equal(
    normalizeAuthorizationUrl('https://www.kimi.com/code/authorize_device?user_code=ABCD-1234'),
    'https://www.kimi.com/code/authorize_device?user_code=ABCD-1234'
  );
});

test('normalizeAuthorizationUrl 拒绝非 https 协议', () => {
  for (const raw of [
    'http://auth.kimi.com/activate',
    'http://www.kimi.com/code/authorize_device',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'blob:https://auth.kimi.com/1111-2222',
    'chrome://settings',
    'file:///etc/passwd'
  ]) {
    assert.throws(() => normalizeAuthorizationUrl(raw), /设备授权地址/, raw);
  }
});

test('normalizeAuthorizationUrl 拒绝非预期 Kimi 授权主机、仿冒域名、内嵌凭据与非默认端口', () => {
  for (const raw of [
    'https://evil.example.com/activate',
    'https://auth.kimi.com.evil.example.com/activate',
    'https://evil.auth.kimi.com/activate',
    'https://www.kimi.com.evil.example.com/code/authorize_device',
    'https://evil.www.kimi.com/code/authorize_device',
    'https://notkimi.com/activate',
    'https://auth.kimi.com@evil.example.com/activate',
    'https://evil.example.com@auth.kimi.com/activate',
    'https://www.kimi.com@evil.example.com/code/authorize_device',
    'https://user:pass@www.kimi.com/code/authorize_device',
    'https://auth.kimi.com:8443/activate',
    'https://www.kimi.com:8443/code/authorize_device',
    'https://auth.kimi.com./activate',
    'https://www.kimi.com./code/authorize_device',
    'https://api.kimi.com/activate',
    'https://code-rc.kimi.com/activate'
  ]) {
    assert.throws(() => normalizeAuthorizationUrl(raw), /不受信任/, raw);
  }
});

test('normalizeAuthorizationUrl 拒绝缺失或格式非法的地址', () => {
  for (const raw of ['', '   ', undefined, null, 42, 'not a url', 'https://']) {
    assert.throws(() => normalizeAuthorizationUrl(raw), /设备授权/, String(raw));
  }
});

test('startOAuth 接受 verification_uri_complete 与 verification_uri 回退并打开授权页', async (t) => {
  const complete = setupRuntime(t, {
    deviceResponse: { verification_uri_complete: 'https://auth.kimi.com/activate?user_code=CODE-1' }
  });
  const first = await startOAuth({ forceNew: true });
  assert.equal(first.ok, true);
  assert.equal(first.userCode, 'CODE-1');
  assert.deepEqual(complete.createdTabs, ['https://auth.kimi.com/activate?user_code=CODE-1']);
  await clearPendingAuthorization({ closeTab: true });

  const fallback = setupRuntime(t, {
    deviceResponse: { verification_uri: 'https://auth.kimi.com/activate' }
  });
  const second = await startOAuth({ forceNew: true });
  assert.equal(second.ok, true);
  assert.deepEqual(fallback.createdTabs, ['https://auth.kimi.com/activate']);
  await clearPendingAuthorization({ closeTab: true });

  const currentOfficial = setupRuntime(t, {
    deviceResponse: {
      verification_uri: 'https://www.kimi.com/code/authorize_device',
      verification_uri_complete: 'https://www.kimi.com/code/authorize_device?user_code=CODE-1'
    }
  });
  const third = await startOAuth({ forceNew: true });
  assert.equal(third.ok, true);
  assert.deepEqual(currentOfficial.createdTabs, ['https://www.kimi.com/code/authorize_device?user_code=CODE-1']);
});

test('startOAuth 遇到恶意或缺失的授权地址直接失败：不开标签页、不回退、不写 pending', async (t) => {
  for (const verificationUriComplete of [
    'http://auth.kimi.com/activate',
    'javascript:alert(1)',
    'https://auth.kimi.com.evil.example.com/activate',
    'https://evil.example.com/activate'
  ]) {
    const env = setupRuntime(t, {
      deviceResponse: {
        verification_uri_complete: verificationUriComplete,
        // 即使 verification_uri 合法，也不允许用回退掩盖被篡改的 complete 地址
        verification_uri: 'https://auth.kimi.com/activate'
      }
    });
    await assert.rejects(startOAuth({ forceNew: true }), /设备授权地址/);
    assert.equal(env.createdTabs.length, 0);
    assert.equal(env.updatedTabs.length, 0);
    assert.equal(env.session.kimiPendingAuthorization, undefined);
    assert.equal(env.local.kimiOAuthAccounts, undefined);
  }

  const missing = setupRuntime(t, { deviceResponse: {} });
  await assert.rejects(startOAuth({ forceNew: true }), /缺少授权地址/);
  assert.equal(missing.createdTabs.length, 0);
  assert.equal(missing.session.kimiPendingAuthorization, undefined);
});

test('session 缓存中被篡改的 pending 授权地址在复用（含已有 tabId）时同样被拒绝', async (t) => {
  for (const tabId of [null, 42]) {
    const env = setupRuntime(t, {
      session: {
        kimiPendingAuthorization: {
          deviceCode: 'device-cached',
          userCode: 'CODE-CACHED',
          expiresAt: Date.now() + 60_000,
          intervalMs: 5_000,
          tabId,
          authorizationUrl: 'http://auth.kimi.com/activate'
        }
      }
    });
    await assert.rejects(startOAuth(), /设备授权地址不受信任/);
    assert.equal(env.createdTabs.length, 0);
    assert.equal(env.updatedTabs.length, 0);
  }
});
