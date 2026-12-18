import test from 'node:test';
import assert from 'node:assert/strict';

import {
  send,
  sendTimeoutMs,
  SEND_TIMEOUT_MS,
  OAUTH_SEND_TIMEOUT_MS,
  SCAN_SEND_TIMEOUT_MS
} from '../src/popup/shared.js';

function mockSendMessage(t, impl) {
  const originalChrome = globalThis.chrome;
  const calls = [];
  globalThis.chrome = {
    runtime: {
      sendMessage(message) {
        calls.push(message);
        return impl(message);
      }
    }
  };
  t.after(() => {
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  });
  return calls;
}

function trackTimers(t) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const live = new Set();
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = originalSetTimeout(fn, ms, ...args);
    live.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    live.delete(handle);
    return originalClearTimeout(handle);
  };
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  });
  return live;
}

test('按消息类型分配超时：OAuth 与扫描放宽，其余保持默认 8s', () => {
  assert.ok(OAUTH_SEND_TIMEOUT_MS > SEND_TIMEOUT_MS);
  assert.ok(SCAN_SEND_TIMEOUT_MS > SEND_TIMEOUT_MS);

  for (const type of ['oauth.start', 'oauth.add', 'oauth.reauth', 'oauth.reset']) {
    assert.equal(sendTimeoutMs(type), OAUTH_SEND_TIMEOUT_MS, type);
  }
  for (const type of ['cli.usage.refresh', 'tidy.candidates', 'tidy.apply']) {
    assert.equal(sendTimeoutMs(type), SCAN_SEND_TIMEOUT_MS, type);
  }
  for (const type of ['auth.status', 'quota.fetch', 'cli.usage.status', 'accounts.switch', 'unknown.type', '']) {
    assert.equal(sendTimeoutMs(type), SEND_TIMEOUT_MS, type);
  }
});

test('OAuth 与扫描消息超过 8s 不提前超时，到达各自上限才拒绝且不重发', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = mockSendMessage(t, () => new Promise(() => {}));
  const outcomes = [];
  const track = (name, promise) => promise.then(
    (value) => outcomes.push({ name, status: 'fulfilled', value }),
    (error) => outcomes.push({ name, status: 'rejected', code: error.code, timeoutMs: error.timeoutMs })
  );

  const pending = [
    track('oauth', send('oauth.add', { label: '工作号' })),
    track('scan', send('cli.usage.refresh', { force: true })),
    track('status', send('auth.status'))
  ];

  t.mock.timers.tick(SEND_TIMEOUT_MS + 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(outcomes, [
    { name: 'status', status: 'rejected', code: 'SEND_TIMEOUT', timeoutMs: SEND_TIMEOUT_MS }
  ]);

  // 推进到 59_999ms（距 60s 上限还差 1ms），OAuth 与扫描仍在等待
  t.mock.timers.tick(SCAN_SEND_TIMEOUT_MS - SEND_TIMEOUT_MS - 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(outcomes.length, 1);

  t.mock.timers.tick(1);
  await Promise.all(pending);
  assert.deepEqual(outcomes, [
    { name: 'status', status: 'rejected', code: 'SEND_TIMEOUT', timeoutMs: SEND_TIMEOUT_MS },
    { name: 'oauth', status: 'rejected', code: 'SEND_TIMEOUT', timeoutMs: OAUTH_SEND_TIMEOUT_MS },
    { name: 'scan', status: 'rejected', code: 'SEND_TIMEOUT', timeoutMs: SCAN_SEND_TIMEOUT_MS }
  ]);
  // 超时只拒绝当前调用，不在 send 层自动重试，避免重复打开授权页或重复扫描
  assert.deepEqual(calls, [
    { type: 'oauth.add', payload: { label: '工作号' } },
    { type: 'cli.usage.refresh', payload: { force: true } },
    { type: 'auth.status', payload: undefined }
  ]);
});

test('成功返回时清理超时定时器并透传原始响应', async (t) => {
  const live = trackTimers(t);
  const calls = mockSendMessage(t, async () => ({ ok: true, authorized: true }));
  const result = await send('auth.status');
  assert.deepEqual(result, { ok: true, authorized: true });
  assert.deepEqual(calls, [{ type: 'auth.status', payload: undefined }]);
  assert.equal(live.size, 0);
});

test('异步拒绝与同步抛错时都清理超时定时器', async (t) => {
  const live = trackTimers(t);
  mockSendMessage(t, (message) => {
    if (message.type === 'sync.fail') throw new Error('同步失败');
    return Promise.reject(new Error('后台拒绝'));
  });

  await assert.rejects(send('auth.status'), /后台拒绝/);
  assert.equal(live.size, 0);

  await assert.rejects(send('sync.fail'), /同步失败/);
  assert.equal(live.size, 0);
});

test('超时拒绝后清理定时器，迟到的响应不会产生二次 settle 或未处理拒绝', async (t) => {
  const live = trackTimers(t);
  let release;
  const late = new Promise((resolve) => { release = resolve; });
  mockSendMessage(t, () => late);

  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.removeListener('unhandledRejection', onUnhandled));

  await assert.rejects(
    send('auth.status', undefined, { timeoutMs: 20 }),
    (error) => {
      assert.equal(error.code, 'SEND_TIMEOUT');
      assert.equal(error.timeoutMs, 20);
      assert.match(error.message, /请求超时/);
      return true;
    }
  );
  assert.equal(live.size, 0);

  release({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(live.size, 0);
  assert.equal(unhandled, 0);
});

test('显式 timeoutMs 覆盖生效，非法覆盖回退到按类型默认值', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockSendMessage(t, () => new Promise(() => {}));

  let overrideError = null;
  const fastOAuth = send('oauth.add', {}, { timeoutMs: 25 }).catch((error) => { overrideError = error; });
  t.mock.timers.tick(25);
  await fastOAuth;
  assert.equal(overrideError?.code, 'SEND_TIMEOUT');
  assert.equal(overrideError?.timeoutMs, 25);

  for (const timeoutMs of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    let fallbackError = null;
    const status = send('auth.status', undefined, { timeoutMs }).catch((error) => { fallbackError = error; });
    t.mock.timers.tick(SEND_TIMEOUT_MS - 1);
    await Promise.resolve();
    assert.equal(fallbackError, null);
    t.mock.timers.tick(1);
    await status;
    assert.equal(fallbackError?.code, 'SEND_TIMEOUT');
    assert.equal(fallbackError?.timeoutMs, SEND_TIMEOUT_MS);
  }
});
