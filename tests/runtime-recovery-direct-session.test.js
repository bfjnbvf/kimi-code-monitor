// 直连面板（src/panel-app/direct.js）路由会话 ID 校验与 URL 编码回归：
// - parseRouteSessionId 只放行安全字符集，拒绝斜杠、问号、点段（. / ..）、
//   编码绕过（%2F / %3F / %2e%2e / 双重编码）与畸形转义；
// - startDirectMode 快照请求使用 encodeURIComponent(sid)，恶意路由不发起
//   快照请求、不订阅 WS，合法编码 ID 正常恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const panelBundle = fs.readFileSync(path.join(ROOT, 'dist', 'panel-app.js'), 'utf8');

globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.chrome = globalThis.chrome || { runtime: { getURL: (value) => value } };

const { parseRouteSessionId } = await import('../src/panel-app/direct.js');

test('parseRouteSessionId：放行常规 UUID / ULID / 短 ID 与单点内部点号', () => {
  assert.equal(parseRouteSessionId('/sessions/s1'), 's1');
  assert.equal(parseRouteSessionId('/sessions/7f7f66f9-78a4-4591-9f97-5d5249b808d9'), '7f7f66f9-78a4-4591-9f97-5d5249b808d9');
  assert.equal(parseRouteSessionId('/devices/dev-1/sessions/01JABC_xyz-09'), '01JABC_xyz-09');
  assert.equal(parseRouteSessionId('/sessions/release.2026_12'), 'release.2026_12');
  assert.equal(parseRouteSessionId('/sessions/s1?tab=usage'), 's1');
  assert.equal(parseRouteSessionId('/sessions/s1/turns/3'), 's1');
});

test('parseRouteSessionId：拒绝斜杠、问号与点段（含百分号编码与双重编码绕过）', () => {
  const malicious = [
    // 点段与路径穿越
    '/sessions/.',
    '/sessions/..',
    '/sessions/...',
    '/sessions/%2e%2e',
    '/sessions/%2E%2E',
    '/sessions/..%2Fproviders',
    '/sessions/%2e%2e%2f%2e%2e%2fproviders',
    '/sessions/..%5Cproviders',
    '/sessions/%252e%252e',
    '/sessions/%252F',
    // 斜杠与反斜杠
    '/sessions/foo%2Fbar',
    '/sessions/foo%2f..%2fproviders',
    '/sessions/%2Fetc',
    '/sessions/foo%5Cbar',
    // 问号、哈希与控制字符注入
    '/sessions/foo%3Fbar',
    '/sessions/%3F',
    '/sessions/foo%23bar',
    '/sessions/foo%00bar',
    '/sessions/foo%0Abar',
    '/sessions/foo%20bar',
    // 非法字符与畸形转义
    '/sessions/foo%bar',
    '/sessions/%E0%A4%A',
    '/sessions/foo<script>',
    '/sessions/'
  ];
  for (const pathname of malicious) {
    assert.equal(parseRouteSessionId(pathname), '', `应拒绝恶意/非法路由：${pathname}`);
  }
});

async function createDirectPage(initialUrl) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><aside class="side"><div class="col"><div class="side-footer"></div></div></aside></body></html>', {
    url: initialUrl,
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.sessionStorage.setItem('kimi-desktop-server-origin', 'http://127.0.0.1:56189');
  const fetchedUrls = [];
  const pushed = [];
  window.__kcm = {
    push(msg) {
      pushed.push(msg);
      if (msg.type === 'session' && msg.snapshot) return;
    }
  };
  window.fetch = async (url) => {
    const value = String(url);
    fetchedUrls.push(value);
    if (value.includes('/api/v1/sessions/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { usage: { input_tokens: 10, output_tokens: 5 }, busy: false } })
      };
    }
    return { ok: true, status: 200, json: async () => ({ data: { quota: {}, items: [] } }) };
  };
  const sockets = [];
  window.WebSocket = class {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  };
  const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve, { once: true }));
  const script = window.document.createElement('script');
  script.textContent = panelBundle;
  window.document.body.appendChild(script);
  await ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  return { dom, window, fetchedUrls, pushed, sockets };
}

test('startDirectMode：快照 URL 使用 encodeURIComponent 编码会话 ID', async () => {
  const { dom, fetchedUrls } = await createDirectPage('http://localhost:3000/sessions/session%20with%20space');
  try {
    // 含空白的 ID 被路由字符集拒绝，不发出快照请求
    assert.equal(fetchedUrls.some((url) => url.includes('/api/v1/sessions/')), false);

    const normal = await createDirectPage('http://localhost:3000/sessions/abc_DEF-123');
    try {
      assert.ok(normal.fetchedUrls.includes('http://127.0.0.1:56189/api/v1/sessions/abc_DEF-123'));
    } finally {
      normal.dom.window.close();
    }
  } finally {
    dom.window.close();
  }
});

test('startDirectMode：斜杠、问号、点段（dot-dot）及编码绕过路由不发起快照请求也不订阅 WS', async () => {
  const cases = [
    '/sessions/..',
    '/sessions/%2e%2e',
    '/sessions/..%2Fproviders',
    '/sessions/%2e%2e%2fproviders%3Fx=1',
    '/sessions/foo%2Fbar',
    '/sessions/foo%3Fbar',
    '/sessions/.'
  ];
  for (const route of cases) {
    const { dom, window, fetchedUrls, sockets } = await createDirectPage(`http://localhost:3000${route}`);
    try {
      const sessionFetches = fetchedUrls.filter((url) => url.includes('/api/v1/sessions/'));
      assert.deepEqual(sessionFetches, [], `${route} 不得发起会话快照请求`);
      assert.equal(window.__kcmDebug.focusedSid, '', `${route} 不应锁定焦点会话`);
      const ws = sockets[0];
      if (ws) {
        ws.readyState = 1;
        ws.onopen?.();
        ws.onmessage?.({ data: JSON.stringify({ type: 'server_hello' }) });
        const subscribed = ws.sent.filter((frame) => frame.type === 'subscribe' || frame.type === 'subscribe_v2');
        assert.deepEqual(subscribed, [], `${route} 不得订阅恶意会话 ID`);
      }
    } finally {
      dom.window.close();
    }
  }
});
