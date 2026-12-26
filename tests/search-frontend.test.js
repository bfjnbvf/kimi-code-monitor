import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleep(25);
  }
  throw new Error('等待前端状态超时');
}

test('全文搜索前端挂载、携带令牌查询并安全渲染结果', async () => {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div class="sd-body">
      <div class="sd-search"><input value="alpha"></div>
      <div class="sd-list"><button class="native-result">原生结果</button></div>
      <div class="sd-foot"></div>
    </div>
  </body></html>`, { url: 'https://client.test/', runScripts: 'outside-only' });
  const { window } = dom;
  window.HTMLCanvasElement.prototype.getContext = () => ({
    measureText: (text) => ({ width: String(text).length * 7 }),
  });
  window.__KCS_CONFIG = {
    origin: 'http://127.0.0.1:17893',
    controlOrigin: 'http://127.0.0.1:17894',
    token: 'fixture-token',
  };
  const calls = [];
  window.fetch = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {} });
    if (url.endsWith('/reindex')) return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
    if (url.endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, stats: { sessions: 1, last_indexed_at: 1766030400 } }) };
    }
    if (url.includes('/search?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          total: 1,
          results: [{
            session_id: 'session_one', title: 'alpha <img src=x onerror=alert(1)>', workspace: 'project',
            role: 'user', ts: 1766030400, archived: false, snippet: 'alpha beta', other_matches: 0,
          }],
        }),
      };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  window.eval(fs.readFileSync('components/search/frontend/loader.js', 'utf8'));
  const check = await waitFor(() => window.document.querySelector('.kcs-check'));
  check.click();
  const row = await waitFor(() => window.document.querySelector('.kcs-results .sd-row'));
  assert.ok(row.textContent.includes('alpha <img src=x onerror=alert(1)>'));
  assert.equal(row.querySelector('img'), null);
  assert.ok(row.querySelector('mark'));
  // 无宿主 Vue 样式时也不能退回浏览器默认按钮外观。
  assert.doesNotMatch(row.parentElement.outerHTML, /data-v-[0-9a-f]+/);
  const style = window.getComputedStyle(row);
  assert.equal(style.display, 'flex');
  assert.equal(style.width, '100%');
  assert.equal(style.textAlign, 'left');
  assert.equal(style.borderTopWidth, '0px');
  assert.equal(window.getComputedStyle(row.querySelector('.sd-line1')).display, 'flex');
  assert.ok(calls.some((call) => call.url.includes('/search?')));
  for (const call of calls) assert.equal(call.headers['X-Search-Token'], 'fixture-token');
  check.click();
  assert.notEqual(window.document.querySelector('.sd-list').style.display, 'none');
});
