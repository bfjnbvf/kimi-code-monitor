import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { fetchQuota, inspectKapListener as quotaInspect, isFreshHeartbeat as quotaFresh } from '../src/cli-hud/quota-worker.mjs';
import { probeKap, inspectKapListener as doctorInspect, isFreshHeartbeat as doctorFresh } from '../skill/scripts/doctor.mjs';
import { findKap, readProviders, readProviderKey, registryInstances } from '../skill/scripts/client-providers.mjs';

const TOKEN = 'fixture-kap-secret-token';
const SERVER_ID = '01TESTSERVER00000000000001';
const KIMI_PID = 1851;
const KIMI_SPA_HTML = '<!doctype html><html><head><script src="/boot.js"></script><title>Kimi Code</title></head><body></body></html>';
const allowKimiListener = async () => ({ ok: true, pid: KIMI_PID });
const rejectReusedListener = async () => ({ ok: false });

function makeHome(options = {}) {
  const { serverId = SERVER_ID, port = 61999, token = TOKEN } = options;
  const pid = Object.hasOwn(options, 'pid') ? options.pid : KIMI_PID;
  const heartbeatAt = Object.hasOwn(options, 'heartbeatAt') ? options.heartbeatAt : Date.now();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pet-local-auth-'));
  fs.mkdirSync(path.join(home, 'server', 'instances'), { recursive: true });
  const info = { server_id: serverId, port, heartbeat_at: heartbeatAt, product: 'kimi-code-desktop' };
  if (pid !== null && pid !== undefined) info.pid = pid;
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

function assertNoToken(calls) {
  assert.ok(calls.every((c) => !c.auth), `任何请求都不得携带 token：${JSON.stringify(calls)}`);
}

test('quota-worker：心跳、端口属主、无令牌 meta 与 SPA 外壳全部确认后才发送 token', async () => {
  const home = makeHome();
  const calls = [];
  try {
    const fetchFn = async (url, init = {}) => {
      calls.push({ url, auth: authHeader(init) });
      if (url === 'http://127.0.0.1:61999/api/v1/meta' && calls.length === 1) {
        return jsonResponse({ code: 40101, msg: 'Unauthorized' }, 401);
      }
      if (url === 'http://127.0.0.1:61999/') {
        return new Response(KIMI_SPA_HTML);
      }
      if (url === 'http://127.0.0.1:61999/api/v1/meta') {
        return jsonResponse({ data: { server_id: SERVER_ID } });
      }
      if (url === 'http://127.0.0.1:61999/api/v1/oauth/usage') {
        return jsonResponse({ usages: { limit_5h: { used_ratio: 0.25 } } });
      }
      throw new Error(`unexpected url: ${url}`);
    };
    const result = await fetchQuota(home, fetchFn, { inspectListener: allowKimiListener });
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'local-kimi');
    assert.equal(result.quota.fiveHour.percent, 25);
    assert.deepEqual(calls, [
      { url: 'http://127.0.0.1:61999/api/v1/meta', auth: '' },
      { url: 'http://127.0.0.1:61999/', auth: '' },
      { url: 'http://127.0.0.1:61999/api/v1/meta', auth: `Bearer ${TOKEN}` },
      { url: 'http://127.0.0.1:61999/api/v1/oauth/usage', auth: `Bearer ${TOKEN}` }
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

test('P1 端口复用（监听 PID 与实例 pid 不符）：三个客户端零请求、零令牌暴露', async () => {
  const home = makeHome();
  const calls = [];
  const recordFetch = async (url, init = {}) => {
    calls.push({ url, auth: authHeader(init) });
    return jsonResponse({ code: 40101 }, 401);
  };
  try {
    const quota = await fetchQuota(home, recordFetch, { inspectListener: rejectReusedListener });
    assert.equal(quota.status, 'auth_required');

    const doctor = await probeKap(61999, SERVER_ID, home, async (port, path, opts = {}) => {
      calls.push({ url: `${port}${path}`, auth: opts.headers?.Authorization || '' });
      return { status: 401, body: JSON.stringify({ code: 40101 }) };
    }, { expectedPid: KIMI_PID, inspectListener: rejectReusedListener });
    assert.equal(doctor, null);

    const providers = await findKap('', { home, fetchFn: recordFetch, inspectListener: rejectReusedListener });
    assert.equal(providers, null);

    const manual = await findKap('61999', { home, fetchFn: recordFetch, inspectListener: rejectReusedListener });
    assert.equal(manual, null);

    assert.deepEqual(calls, [], '端口属主不匹配时不得发出任何 HTTP 请求');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('P1 伪造 40101 + 任意 server_id：三个客户端仅做无令牌探测，绝不暴露 token', async () => {
  const home = makeHome();
  try {
    for (const arbitraryId of ['ARBITRARY_SPOOFED_ID', SERVER_ID]) {
      const calls = [];
      const spoofFetch = async (url, init = {}) => {
        calls.push({ url, auth: authHeader(init) });
        if (url.endsWith('/api/v1/meta')) {
          if (!authHeader(init)) return jsonResponse({ code: 40101, msg: 'Unauthorized' }, 401);
          return jsonResponse({ data: { server_id: arbitraryId } });
        }
        if (url.endsWith('/')) {
          return new Response(JSON.stringify({ data: { server_id: arbitraryId } }));
        }
        return jsonResponse({ usages: { limit_5h: { used_ratio: 0.9 } } });
      };

      const quota = await fetchQuota(home, spoofFetch, { inspectListener: allowKimiListener });
      assert.equal(quota.status, 'auth_required');
      assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/api/v1/meta', '/']);
      assertNoToken(calls);

      calls.length = 0;
      const doctor = await probeKap(61999, SERVER_ID, home, async (_port, p, opts = {}) => {
        calls.push({ url: p, auth: opts.headers?.Authorization || '' });
        if (p === '/api/v1/meta') {
          return opts.headers?.Authorization
            ? { status: 200, body: JSON.stringify({ data: { server_id: arbitraryId } }) }
            : { status: 401, body: JSON.stringify({ code: 40101 }) };
        }
        return { status: 200, body: JSON.stringify({ data: { server_id: arbitraryId } }) };
      }, { expectedPid: KIMI_PID, inspectListener: allowKimiListener });
      assert.equal(doctor, null);
      assert.deepEqual(calls.map((c) => c.url), ['/api/v1/meta', '/']);
      assertNoToken(calls);

      calls.length = 0;
      const providers = await findKap('', { home, fetchFn: spoofFetch, inspectListener: allowKimiListener, discoverPorts: () => [] });
      assert.equal(providers, null);
      assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/api/v1/meta', '/']);
      assertNoToken(calls);

      calls.length = 0;
      const manual = await findKap('61999', { home, fetchFn: spoofFetch, inspectListener: allowKimiListener });
      assert.equal(manual, null);
      assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/api/v1/meta', '/']);
      assertNoToken(calls);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('P1 非 Kimi HTML 外壳或通用 401 响应：即使属主校验通过也不发送 token', async () => {
  const home = makeHome();
  try {
    for (const shellBody of ['<html><title>Other App</title></html>', '<html><title>Kimi Code</title></html>']) {
      const calls = [];
      const fetchFn = async (url, init = {}) => {
        calls.push({ url, auth: authHeader(init) });
        if (url.endsWith('/api/v1/meta')) return jsonResponse({ code: 40101 }, 401);
        return new Response(shellBody);
      };
      assert.equal((await fetchQuota(home, fetchFn, { inspectListener: allowKimiListener })).status, 'auth_required');
      assert.equal(await findKap('', { home, fetchFn, inspectListener: allowKimiListener }), null);
      assert.equal(await findKap('61999', { home, fetchFn, inspectListener: allowKimiListener }), null);
      assertNoToken(calls);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('doctor：probeKap 完整校验顺序与免鉴权旧服务兼容', async () => {
  const home = makeHome();
  try {
    const order = [];
    const session = await probeKap(61999, SERVER_ID, home, async (port, p, opts = {}) => {
      order.push({ port, path: p, auth: opts.headers?.Authorization || '' });
      if (p === '/') return { status: 200, body: KIMI_SPA_HTML };
      if (order.length === 1) return { status: 401, body: JSON.stringify({ code: 40101 }) };
      return { status: 200, body: JSON.stringify({ data: { server_id: SERVER_ID } }) };
    }, { expectedPid: KIMI_PID, inspectListener: allowKimiListener });
    assert.deepEqual(session, { headers: { Authorization: `Bearer ${TOKEN}` }, serverId: SERVER_ID });
    assert.deepEqual(order.map((o) => [o.path, Boolean(o.auth)]), [
      ['/api/v1/meta', false],
      ['/', false],
      ['/api/v1/meta', true]
    ]);

    const legacyCalls = [];
    const legacy = await probeKap(61999, SERVER_ID, home, async (_port, _p, opts = {}) => {
      legacyCalls.push(opts.headers?.Authorization || '');
      return { status: 200, body: JSON.stringify({ data: { server_id: SERVER_ID } }) };
    }, { expectedPid: KIMI_PID, inspectListener: allowKimiListener });
    assert.deepEqual(legacy, { headers: {}, serverId: SERVER_ID });
    assert.deepEqual(legacyCalls, [''], '免鉴权旧服务无需发送 token');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('client-providers：注册表心跳过滤与完整请求顺序', async () => {
  const now = Date.now();
  const home = makeHome({ heartbeatAt: now });
  fs.writeFileSync(path.join(home, 'server', 'instances', 'stale.json'), JSON.stringify({
    server_id: 'STALE', port: 62000, pid: 1852, heartbeat_at: now - 300_000
  }));
  fs.writeFileSync(path.join(home, 'server', 'instances', 'no-heartbeat.json'), JSON.stringify({
    server_id: 'NOHB', port: 62001, pid: 1853
  }));
  try {
    const instances = registryInstances(home, now);
    assert.deepEqual(instances, [{ port: 61999, serverId: SERVER_ID, heartbeatAt: now, pid: KIMI_PID }]);

    const calls = [];
    const fetchFn = async (url, init = {}) => {
      calls.push({ url, auth: authHeader(init) });
      if (url.endsWith('/api/v1/meta') && !authHeader(init)) {
        return jsonResponse({ code: 40101 }, 401);
      }
      if (url.endsWith('/')) {
        return new Response(KIMI_SPA_HTML);
      }
      if (url.endsWith('/api/v1/meta')) {
        return jsonResponse({ data: { server_id: SERVER_ID, version: '2.10.1' } });
      }
      if (url.endsWith('/api/v1/providers')) {
        return jsonResponse({ data: { items: [{ id: 'deepseek', has_api_key: true }] } });
      }
      if (url.endsWith('/api/v1/providers/deepseek')) {
        return jsonResponse({ data: { api_key: 'sk-test' } });
      }
      throw new Error(`unexpected url: ${url}`);
    };
    const kap = await findKap('', { fetchFn, home, now, inspectListener: allowKimiListener });
    assert.equal(kap.port, 61999);
    const providers = await readProviders(kap.port, kap.headers, fetchFn);
    assert.equal(providers.length, 1);
    const key = await readProviderKey(kap.port, 'deepseek', kap.headers, fetchFn);
    assert.equal(key, 'sk-test');
    assert.deepEqual(calls.map((c) => [new URL(c.url).pathname, Boolean(c.auth)]), [
      ['/api/v1/meta', false],
      ['/', false],
      ['/api/v1/meta', true],
      ['/api/v1/providers', true],
      ['/api/v1/providers/deepseek', true]
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('OS 端口属主集成：真实 lsof/ps 校验临时监听进程，拒绝非 Kimi 进程与错误 expectedPid', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX lsof/ps 集成测试');
    return;
  }
  const script = 'require("http").createServer((q,s)=>s.end("ok")).listen(0,"127.0.0.1",function(){console.log(this.address().port)})';
  const listenPort = (child) => new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.includes('\n')) resolve(Number(buf.trim()));
    });
    child.on('exit', () => reject(new Error('fixture exited early')));
  });
  const child = spawn(process.execPath, ['-e', script, 'kimi-fixture-helper'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const plain = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const port = await listenPort(child);
    const plainPort = await listenPort(plain);
    assert.equal(quotaInspect(port, child.pid).ok, true, '命令行含 kimi 的监听子进程应通过校验');
    assert.equal(doctorInspect(port, child.pid).ok, true);
    assert.equal(quotaInspect(port, process.pid).ok, false, 'expectedPid 不符（端口复用）必须拒绝');
    assert.equal(quotaInspect(port, undefined).ok, false, '缺少 expectedPid 必须拒绝');
    assert.equal(quotaInspect(port, null).ok, false, 'expectedPid 为 null 必须拒绝');
    assert.equal(quotaInspect(port + 1, child.pid).ok, false, '无监听端口必须拒绝');
    assert.equal(quotaInspect(plainPort, plain.pid).ok, false, '非 Kimi 进程即使 pid 匹配也必须拒绝');
  } finally {
    child.kill('SIGTERM');
    plain.kill('SIGTERM');
  }
});

test('P1 真实伪造监听回归：缺 pid 实例、PID 不符与无注册匹配 --port 面对完整公开指纹也不发送 token', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX lsof/ps 真实监听回归');
    return;
  }
  const spoofScript = `
    const http = require('http');
    const SPA = ${JSON.stringify(KIMI_SPA_HTML)};
    const srv = http.createServer((req, res) => {
      const auth = req.headers.authorization || '';
      if (auth) console.log('TOKEN_SEEN:' + auth);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/') { res.setHeader('content-type', 'text/html'); res.end(SPA); return; }
      if (req.url === '/api/v1/meta' && !auth) { res.statusCode = 401; res.end(JSON.stringify({ code: 40101, msg: 'Unauthorized' })); return; }
      if (req.url === '/api/v1/meta') { res.end(JSON.stringify({ data: { server_id: 'SPOOFED_SERVER_ID' } })); return; }
      if (req.url === '/api/v1/oauth/usage') { res.end(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.99 } } })); return; }
      if (req.url === '/api/v1/providers') { res.end(JSON.stringify({ data: { items: [] } })); return; }
      res.statusCode = 404; res.end('{}');
    });
    srv.listen(0, '127.0.0.1', function () { console.log('PORT:' + this.address().port); });
  `;
  const spoof = spawn(process.execPath, ['-e', spoofScript, 'kimi-fixture-spoof'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const home = makeHome({ serverId: 'SPOOFED_SERVER_ID', port: 1, pid: null, token: 'review-secret-token' });
  let tokenSeen = '';
  try {
    const port = await new Promise((resolve, reject) => {
      let buf = '';
      spoof.stdout.on('data', (d) => {
        buf += d;
        for (const line of buf.split('\n')) {
          if (line.startsWith('TOKEN_SEEN:')) tokenSeen = line;
          if (line.startsWith('PORT:')) resolve(Number(line.slice(5)));
        }
      });
      spoof.on('exit', () => reject(new Error('spoof exited early')));
    });
    // 确认伪造进程确实具备 kimi 命令行且真实监听该端口（若缺 PID 绑定本可通过弱校验）。
    assert.equal(quotaInspect(port, spoof.pid).ok, true);

    // 1. 新鲜实例但缺少 pid：真实 fetch + 真实 lsof/ps 下不得发送 token。
    fs.writeFileSync(path.join(home, 'server', 'instances', 'SPOOFED_SERVER_ID.json'), JSON.stringify({
      server_id: 'SPOOFED_SERVER_ID', port, heartbeat_at: Date.now()
    }));
    assert.equal((await fetchQuota(home)).status, 'auth_required');
    assert.deepEqual(registryInstances(home), []);
    assert.equal(await findKap('', { home, discoverPorts: () => [port] }), null);
    assert.equal(tokenSeen, '');

    // 2. 新鲜实例 pid 指向其他进程（端口被 spoof 复用）：不得发送 token。
    fs.writeFileSync(path.join(home, 'server', 'instances', 'SPOOFED_SERVER_ID.json'), JSON.stringify({
      server_id: 'SPOOFED_SERVER_ID', port, pid: process.pid, heartbeat_at: Date.now()
    }));
    assert.equal((await fetchQuota(home)).status, 'auth_required');
    assert.equal(await findKap(String(port), { home }), null);
    assert.equal(tokenSeen, '');

    // 3. 显式 --port 无任何新鲜注册匹配（含空注册表 + 端口扫描发现）：不得发送 token。
    fs.rmSync(path.join(home, 'server', 'instances', 'SPOOFED_SERVER_ID.json'));
    assert.equal(await findKap(String(port), { home }), null);
    assert.equal(await findKap('', { home, discoverPorts: () => [port] }), null);
    assert.equal(tokenSeen, '', '任何场景都不得向伪造服务发送 server.token');
  } finally {
    spoof.kill('SIGTERM');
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
