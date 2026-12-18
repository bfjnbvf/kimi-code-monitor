import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fetchQuota, isFreshHeartbeat as quotaFresh } from '../src/cli-hud/quota-worker.mjs';
import { probeKap, isFreshHeartbeat as doctorFresh } from '../skill/scripts/doctor.mjs';
import { findKap, readProviders, readProviderKey, registryInstances } from '../skill/scripts/client-providers.mjs';

const TOKEN = 'fixture-kap-secret-token';
const SERVER_ID = '01TESTSERVER00000000000001';

function makeHome(options = {}) {
  const { serverId = SERVER_ID, port = 61999, token = TOKEN } = options;
  const heartbeatAt = Object.hasOwn(options, 'heartbeatAt') ? options.heartbeatAt : Date.now();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pet-local-auth-'));
  fs.mkdirSync(path.join(home, 'server', 'instances'), { recursive: true });
  const info = { server_id: serverId, port, heartbeat_at: heartbeatAt, product: 'kimi-code-desktop' };
  fs.writeFileSync(path.join(home, 'server', 'instances', `${serverId}.json`), JSON.stringify(info));
  if (token !== null) fs.writeFileSync(path.join(home, 'server.token'), `${token}\n`);
  return home;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function authHeader(init) {
  return init?.headers?.Authorization || init?.headers?.authorization || '';
}

test('quota-worker：先校验心跳并无令牌识别 kap，40101 复核 server_id 后才发送 token', async () => {
  const home = makeHome();
  const calls = [];
  try {
    const fetchFn = async (url, init = {}) => {
      calls.push({ url, auth: authHeader(init) });
      if (url === 'http://127.0.0.1:61999/api/v1/meta' && calls.length === 1) {
        assert.equal(authHeader(init), '', '首次探测不得携带 server.token');
        return jsonResponse({ code: 40101, msg: 'Unauthorized' }, 401);
      }
      if (url === 'http://127.0.0.1:61999/api/v1/meta') {
        assert.equal(authHeader(init), `Bearer ${TOKEN}`);
        return jsonResponse({ data: { server_id: SERVER_ID } });
      }
      if (url === 'http://127.0.0.1:61999/api/v1/oauth/usage') {
        assert.equal(authHeader(init), `Bearer ${TOKEN}`);
        return jsonResponse({ usages: { limit_5h: { used_ratio: 0.25 } } });
      }
      throw new Error(`unexpected url: ${url}`);
    };
    const result = await fetchQuota(home, fetchFn);
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'local-kimi');
    assert.equal(result.quota.fiveHour.percent, 25);
    assert.deepEqual(calls.map((c) => [c.url, Boolean(c.auth)]), [
      ['http://127.0.0.1:61999/api/v1/meta', false],
      ['http://127.0.0.1:61999/api/v1/meta', true],
      ['http://127.0.0.1:61999/api/v1/oauth/usage', true]
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('quota-worker：过期或缺失心跳的实例完全不发起本地请求', async () => {
  for (const heartbeatAt of [Date.now() - 10 * 60_000, 0, undefined]) {
    const home = makeHome({ heartbeatAt });
    const calls = [];
    try {
      const result = await fetchQuota(home, async (url, init = {}) => {
        calls.push({ url, auth: authHeader(init) });
        return jsonResponse({});
      });
      assert.equal(result.status, 'auth_required');
      assert.equal(calls.length, 0, `heartbeat_at=${heartbeatAt} 不应触发任何请求`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test('quota-worker：端口被其他服务复用时绝不发送 server.token', async () => {
  for (const reused of [
    () => new Response('<html>other dev server</html>'),
    () => jsonResponse({ error: 'not found' }, 404),
    () => jsonResponse({ code: 0, msg: 'unauthorized' }, 401)
  ]) {
    const home = makeHome();
    const calls = [];
    try {
      await fetchQuota(home, async (url, init = {}) => {
        calls.push({ url, auth: authHeader(init) });
        return reused();
      });
      assert.equal(calls.length, 1, '未确认 kap 身份前不得发第二次请求');
      assert.equal(calls[0].auth, '');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test('quota-worker：伪装 40101 但复核 server_id 不符时，不向业务接口发送 token', async () => {
  const home = makeHome();
  const calls = [];
  try {
    const result = await fetchQuota(home, async (url, init = {}) => {
      calls.push({ url, auth: authHeader(init) });
      if (calls.length === 1) return jsonResponse({ code: 40101 }, 401);
      return jsonResponse({ data: { server_id: 'DIFFERENT_SERVER' } });
    });
    assert.equal(result.status, 'auth_required');
    assert.deepEqual(calls.map((c) => c.url), [
      'http://127.0.0.1:61999/api/v1/meta',
      'http://127.0.0.1:61999/api/v1/meta'
    ]);
    assert.equal(calls[0].auth, '');
    assert.equal(calls[1].auth, `Bearer ${TOKEN}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('doctor：probeKap 无令牌识别优先，兼容免鉴权旧服务，拒绝端口复用', async () => {
  const home = makeHome();
  try {
    const order = [];
    const headers = await probeKap(61999, SERVER_ID, home, async (port, path, opts = {}) => {
      order.push({ port, path, auth: opts.headers?.Authorization || '' });
      if (order.length === 1) return { status: 401, body: JSON.stringify({ code: 40101 }) };
      return { status: 200, body: JSON.stringify({ data: { server_id: SERVER_ID } }) };
    });
    assert.deepEqual(headers, { headers: { Authorization: `Bearer ${TOKEN}` }, serverId: SERVER_ID });
    assert.deepEqual(order.map((o) => [o.path, Boolean(o.auth)]), [
      ['/api/v1/meta', false],
      ['/api/v1/meta', true]
    ]);

    const legacyCalls = [];
    const legacy = await probeKap(61999, SERVER_ID, home, async (_port, _path, opts = {}) => {
      legacyCalls.push(opts.headers?.Authorization || '');
      return { status: 200, body: JSON.stringify({ data: { server_id: SERVER_ID } }) };
    });
    assert.deepEqual(legacy, { headers: {}, serverId: SERVER_ID });
    assert.deepEqual(legacyCalls, [''], '免鉴权旧服务无需发送 token');

    const reusedCalls = [];
    const reused = await probeKap(61999, SERVER_ID, home, async (_port, _path, opts = {}) => {
      reusedCalls.push(opts.headers?.Authorization || '');
      return { status: 200, body: '<html>other service</html>' };
    });
    assert.equal(reused, null);
    assert.deepEqual(reusedCalls, ['']);

    const mismatch = await probeKap(61999, SERVER_ID, home, async (_port, _path, opts = {}) =>
      opts.headers
        ? { status: 200, body: JSON.stringify({ data: { server_id: 'OTHER' } }) }
        : { status: 401, body: JSON.stringify({ code: 40101 }) }
    );
    assert.equal(mismatch, null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('client-providers：心跳过滤、无令牌探测优先、复核后读取 providers 与 key', async () => {
  const now = Date.now();
  const home = makeHome({ heartbeatAt: now });
  fs.writeFileSync(path.join(home, 'server', 'instances', 'stale.json'), JSON.stringify({
    server_id: 'STALE', port: 62000, heartbeat_at: now - 300_000
  }));
  fs.writeFileSync(path.join(home, 'server', 'instances', 'no-heartbeat.json'), JSON.stringify({
    server_id: 'NOHB', port: 62001
  }));
  try {
    const instances = registryInstances(home, now);
    assert.deepEqual(instances, [{ port: 61999, serverId: SERVER_ID, heartbeatAt: now }]);

    const calls = [];
    const fetchFn = async (url, init = {}) => {
      calls.push({ url, auth: authHeader(init) });
      if (url.endsWith('/api/v1/meta') && calls.length === 1) {
        assert.equal(authHeader(init), '');
        return jsonResponse({ code: 40101 }, 401);
      }
      if (url.endsWith('/api/v1/meta')) {
        assert.equal(authHeader(init), `Bearer ${TOKEN}`);
        return jsonResponse({ data: { server_id: SERVER_ID, version: '2.10.1' } });
      }
      if (url.endsWith('/api/v1/providers')) {
        assert.equal(authHeader(init), `Bearer ${TOKEN}`);
        return jsonResponse({ data: { items: [{ id: 'deepseek', has_api_key: true }] } });
      }
      if (url.endsWith('/api/v1/providers/deepseek')) {
        assert.equal(authHeader(init), `Bearer ${TOKEN}`);
        return jsonResponse({ data: { api_key: 'sk-test' } });
      }
      throw new Error(`unexpected url: ${url}`);
    };
    const kap = await findKap('', { fetchFn, home, now });
    assert.equal(kap.port, 61999);
    const providers = await readProviders(kap.port, kap.headers, fetchFn);
    assert.equal(providers.length, 1);
    const key = await readProviderKey(kap.port, 'deepseek', kap.headers, fetchFn);
    assert.equal(key, 'sk-test');
    assert.deepEqual(calls.map((c) => [c.url.split(':').pop(), Boolean(c.auth)]), [
      ['61999/api/v1/meta', false],
      ['61999/api/v1/meta', true],
      ['61999/api/v1/providers', true],
      ['61999/api/v1/providers/deepseek', true]
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('client-providers：手动指定被复用端口时，未确认 kap 身份绝不发送 token', async () => {
  const home = makeHome();
  try {
    for (const response of [
      new Response('<html>other</html>'),
      new Response('not found', { status: 404 }),
      jsonResponse({ code: 0, msg: 'unauthorized' }, 401)
    ]) {
      const calls = [];
      const kap = await findKap('61999', {
        home,
        fetchFn: async (_url, init = {}) => {
          calls.push(authHeader(init));
          return response;
        }
      });
      assert.equal(kap, null);
      assert.deepEqual(calls, ['']);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('心跳新鲜度窗口边界一致（90 秒）', () => {
  const now = 1_800_000_000_000;
  for (const check of [quotaFresh, doctorFresh]) {
    assert.equal(check(now - 15_000, now), true);
    assert.equal(check(now - 90_000, now), true);
    assert.equal(check(now - 90_001, now), false);
    assert.equal(check(0, now), false);
    assert.equal(check(undefined, now), false);
    assert.equal(check(now + 31_000, now), false);
  }
});
