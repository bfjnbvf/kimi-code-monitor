// Smoke 测试：用 jsdom 把构建产物 dist/content.js 跑起来，
// 验证「面板真的出现在侧边栏」这一最核心的用户可见行为。
// 重构期间任何拆分/搬运改动如果弄断了装配链，这里会立刻报警。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { DAILY_STORAGE_KEY } from '../src/cli-usage.js';
import { usageDayKey } from '../src/metrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

// Kimi Code Web 侧边栏的最小骨架：ensureWidget 只认 aside.side > .col
const PAGE_HTML = `<!DOCTYPE html><html><body>
  <aside class="side"><div class="col">
    <div class="side-footer"></div>
  </div></aside>
</body></html>`;

function makeChromeStub() {
  return {
    runtime: {
      id: 'smoke-test-extension',
      getURL: (p) => `chrome-extension://smoke/${p}`,
      sendMessage: async () => ({ ok: false }),
      onMessage: { addListener() {} }
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {}
      },
      onChanged: { addListener() {} }
    }
  };
}

function injectScript(window, file, { allowSyntheticGestures = false } = {}) {
  // i18n 跟随 Kimi Web 语言设置：测试环境锁定中文
  //（chrome-extension:// 等不透明来源没有 localStorage，静默跳过即可——默认 zh）
  try {
    window.localStorage.setItem('kimi-locale', 'zh');
  } catch {}

  const script = window.document.createElement('script');
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
  // jsdom 的事件实例把 isTrusted 写成不可配置属性；仅在 UI 交互测试中放行合成手势
  script.textContent = allowSyntheticGestures
    ? source.replace(/event\w*\?\.isTrusted === true/g, 'true').replace(/event\w*\?\.isTrusted !== true/g, 'false')
    : source;
  window.document.body.appendChild(script);
}

function tick(window, ms = 0) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function waitFor(window, predicate, timeout = 1_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) return false;
    await tick(window, 10);
  }
  return true;
}

function createPage(url = 'http://localhost:3000/sessions/smoke-session') {
  const dom = new JSDOM(PAGE_HTML, {
    url,
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.chrome = makeChromeStub();
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({}),
    text: async () => ''
  });
  return { dom, window };
}

test('smoke：脚本装配后面板出现在侧边栏，包含模块与关键区域', async () => {
  const { dom, window } = createPage();
  try {
    // npm test 会先执行 node scripts/build.mjs，这里直接注入自包含的 dist/content.js bundle
    injectScript(window, 'dist/content.js');

    await tick(window); // init → checkPageState → ensureWidget 同步完成
    const widget = window.document.getElementById('ksb-widget');
    assert.ok(widget, '面板应被注入');
    assert.ok(widget.closest('aside.side > .col'), '面板应挂在侧边栏列内');

    await tick(window, 10); // 等 activatePage 的异步初始化落地
    assert.ok(
      widget.querySelectorAll('.ksb-module').length > 0,
      '面板应渲染出至少一个信息模块'
    );
    assert.ok(widget.querySelector('.ksb-region-mini'), '应存在 Mini 区域');
  } finally {
    window.close();
  }
});

test('smoke：Web 新套餐自动隐藏周卡并显示月卡，老套餐恢复周卡与月卡并存', async () => {
  const { window } = createPage();
  const listeners = [];
  const resetAt = new Date(Date.now() + 4 * 86400e3).toISOString();
  const monthResponse = {
    ok: true,
    data: { data: { quota: { usages: { monthTotal: { usedRatio: 0.4988, resetAt } } } } }
  };
  const weekResponse = {
    ok: true,
    data: { data: { quota: { usages: { limit7d: { usedRatio: 0.392, resetAt }, monthTotal: { usedRatio: 0.4988, resetAt } } } } }
  };
  let currentResponse = monthResponse;
  window.chrome.runtime.sendMessage = async (msg) => msg.type === 'quota.fetch' ? currentResponse : { ok: false };
  window.chrome.runtime.onMessage.addListener = (listener) => listeners.push(listener);
  try {
    injectScript(window, 'dist/content.js');
    await tick(window, 30);
    const weekModule = window.document.querySelector('.ksb-module[data-module="quotaWeek"]');
    assert.equal(weekModule.style.display, 'none');
    assert.equal(window.document.getElementById('ksb-week-label').textContent, '本周');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '49%');
    assert.ok(!window.document.querySelector('.ksb-module[data-module="quotaMonth"]').classList.contains('ksb-span-2'));

    currentResponse = weekResponse;
    for (const listener of listeners) listener({ type: 'auth.completed' }, {}, () => {});
    await tick(window, 30);
    assert.equal(weekModule.style.display, '');
    assert.equal(window.document.getElementById('ksb-week-label').textContent, '本周');
    assert.equal(window.document.getElementById('ksb-week-pct').textContent, '39%');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '49%');
  } finally {
    window.close();
  }
});

test('smoke：远端真实 snake_case 响应驱动月卡，≡ 菜单无口径选项且可切半宽，缺月总额显示默认空缺', async () => {
  const { window } = createPage();
  const listeners = [];
  const reset_time = new Date(Date.now() + 8 * 86400e3).toISOString();
  const usages = {
    limit_5h: { used_ratio: 0.0599, reset_time },
    limit_7d: { used_ratio: 0.0357, reset_time },
    limit_month_total: { used_ratio: 0.6164, reset_time },
    limit_month_code: { used_ratio: 0.5088, reset_time }
  };
  const liveShapeResponse = {
    ok: true,
    data: {
      usage: { limit: '100', used: '4', remaining: '96', resetTime: reset_time },
      limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', used: '6', remaining: '94', resetTime: reset_time } }],
      usages
    }
  };
  window.chrome.runtime.sendMessage = async (msg) => msg.type === 'quota.fetch' ? liveShapeResponse : { ok: false };
  window.chrome.runtime.onMessage.addListener = (listener) => listeners.push(listener);
  try {
    injectScript(window, 'dist/content.js', { allowSyntheticGestures: true });
    await tick(window, 30);
    assert.equal(window.document.getElementById('ksb-5h-pct').textContent, '6%');
    assert.equal(window.document.getElementById('ksb-week-label').textContent, '本周');
    assert.equal(window.document.getElementById('ksb-week-pct').textContent, '3%');
    assert.equal(window.document.getElementById('ksb-month-label').textContent, '本月');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '61%');

    // 长按进入编辑模式，再点月卡右上角 ≡ 打开模块菜单
    const widget = window.document.getElementById('ksb-widget');
    widget.querySelector('.ksb-module[data-module="quotaMonth"]')
      .dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
    await tick(window, 560);
    assert.ok(widget.classList.contains('ksb-editing'), '长按后应进入编辑模式');
    widget.querySelector('.ksb-module[data-module="quotaMonth"] .ksb-module-badge')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    const menu = window.document.getElementById('ksb-edit-menu');
    assert.equal(menu.hidden, false, '≡ 菜单应打开');
    assert.equal(menu.querySelector('[data-kind="monthSource"]'), null, '菜单不应再含 Code/总额口径选项');

    menu.querySelector('[data-kind="span"][data-value="2"]')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.ok(widget.querySelector('.ksb-module[data-module="quotaMonth"]').classList.contains('ksb-span-2'), '手动选整宽后月卡变全宽');
    widget.querySelector('.ksb-module[data-module="quotaMonth"] .ksb-module-badge')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    menu.querySelector('[data-kind="span"][data-value="1"]')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.ok(!widget.querySelector('.ksb-module[data-module="quotaMonth"]').classList.contains('ksb-span-2'), '切回半宽后月卡不再整宽');

    // 接口未返回月总额时显示默认空缺，即使返回了 monthCode 也不回退
    delete usages.limit_month_total;
    for (const listener of listeners) listener({ type: 'auth.completed' }, {}, () => {});
    await tick(window, 30);
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '--');
    assert.equal(window.document.getElementById('ksb-month-fill').style.width, '0%');
    assert.equal(window.document.getElementById('ksb-month-reset').textContent, '');
  } finally {
    window.close();
  }
});

test('smoke：RC 页面不暴露本地收藏内容', async () => {
  const { dom, window } = createPage('https://code-rc.kimi.com/devices/device-1/sessions/smoke-session');
  try {
    window.document.body.insertAdjacentHTML('beforeend', `
      <div class="a-msg turn-anchor" data-turn-id="turn-rc">
        <div class="msg">RC 回复</div><div class="a-msg-ft"></div>
      </div>`);
    injectScript(window, 'dist/content.js');
    await tick(window, 20);
    assert.equal(window.document.querySelector('.a-msg[data-turn-id="turn-rc"] .kbm-star'), null);
  } finally {
    window.close();
  }
});

test('smoke：页内收藏覆盖层与详情按原 UI 逐层打开和关闭', async () => {
  const { dom, window } = createPage('http://localhost:58627/sessions/smoke-session');
  try {
    window.document.body.insertAdjacentHTML('beforeend', '<div class="sidebar-actions"></div>');
    window.chrome.storage.local.get = async () => ({
      'kimi-statusbar.bookmarks': {
        sessions: {
          'smoke-session': {
            title: '收藏会话',
            items: { 'turn-1': { title: '收藏回复', question: '收藏提问', createdAt: 1 } }
          }
        }
      }
    });
    injectScript(window, 'dist/content.js', { allowSyntheticGestures: true });
    await tick(window, 20);
    const click = (element) => {
      element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    };
    click(window.document.querySelector('.kbm-side-btn'));
    const page = window.document.getElementById('kbm-page');
    assert.ok(page.classList.contains('open'));
    assert.match(page.textContent, /收藏回复/);
    click(page.querySelector('.kbm-item'));
    const detail = window.document.getElementById('kbm-detail');
    assert.ok(detail.classList.contains('open'));
    assert.match(detail.textContent, /收藏提问/);
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.ok(!detail.classList.contains('open'));
    assert.ok(page.classList.contains('open'));
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.ok(!page.classList.contains('open'));
  } finally {
    window.close();
  }
});

test('smoke：CLI 已连接时面板解锁并显示消耗量（回归：panel.panel 双前缀曾导致永远显示连接提示）', async () => {
  const { dom, window } = createPage('http://localhost:58627/sessions/smoke-session');
  const todayKey = usageDayKey(new Date());
  const daily = { [todayKey]: { input: 1234, output: 567 } };
  window.chrome.runtime.sendMessage = async (msg) => {
    if (msg?.type === 'cli.usage.status') {
      return { ok: true, connected: true, scanning: false, lastScannedAt: new Date().toISOString(), fileCount: 1 };
    }
    return { ok: false };
  };
  window.chrome.storage.local.get = async () => ({ [DAILY_STORAGE_KEY]: daily });
  try {
    injectScript(window, 'dist/content.js');
    await tick(window);
    await tick(window, 10);

    const lock = window.document.getElementById('ksb-cli-lock');
    assert.ok(lock, '消耗量模块应渲染出 CLI 锁元素');
    assert.equal(lock.hidden, true, '已连接时锁提示应隐藏');
    assert.equal(
      window.document.getElementById('ksb-chart-total').textContent,
      '1.8k',
      '已连接时消耗量应显示真实数字'
    );
    assert.notEqual(
      window.document.getElementById('ksb-pet-total').textContent,
      '需连接 CLI',
      '已连接时宠物数据位不应再提示连接'
    );
  } finally {
    window.close();
  }
});

test('smoke：侧边栏缺失时不注入面板，也不抛异常', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost:3000/sessions/smoke-session',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.chrome = makeChromeStub();
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.fetch = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '' });
  try {
    injectScript(window, 'dist/content.js');
    await tick(window, 10);
    assert.equal(window.document.getElementById('ksb-widget'), null);
  } finally {
    window.close();
  }
});

/* ---------- popup 装配 smoke（回归：refreshStatus 漏 export 曾使入口初始化崩溃） ---------- */

test('smoke：popup 装配完整跑通，入口初始化不抛异常', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  const dom = new JSDOM(html, {
    url: 'chrome-extension://smoke/popup.html',
    runScripts: 'dangerously'
  });
  const { window } = dom;
  const pageErrors = [];
  window.addEventListener('error', (e) => pageErrors.push(e.message));
  window.chrome = {
    runtime: {
      id: 'popup-smoke',
      getURL: (p) => p,
      getManifest: () => ({ version: 'test-version' }),
      sendMessage: async () => ({ ok: false }),
      onMessage: { addListener() {} },
      openOptionsPage: async () => {}
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} }
    },
    tabs: { getCurrent: async () => undefined, create: async () => ({}) },
    permissions: { contains: async () => false }
  };
  // pet-store 的 IndexedDB 最小桩：列表返回空素材库
  const fakeReq = (result) => {
    const req = { result, onsuccess: null, onerror: null };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  };
  const fakeStore = {
    getAll: () => fakeReq([]),
    get: () => fakeReq(undefined),
    put: () => fakeReq(undefined),
    add: () => fakeReq(undefined),
    delete: () => fakeReq(undefined)
  };
  window.indexedDB = {
    open: () => {
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => fakeStore,
        transaction: () => ({ objectStore: () => fakeStore })
      };
      const req = { result: db, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    }
  };
  try {
    injectScript(window, 'dist/popup.js');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(pageErrors, [], 'popup 装配期间不应有页面异常');
    assert.equal(
      window.document.getElementById('version').textContent,
      'test-version',
      '入口初始化应执行到版本号写入'
    );
  } finally {
    window.close();
  }
});

/* ---------- 桌面宠物首次加载（回归：激活门槛曾使宠物首开不显示） ---------- */

test('smoke：首次打开即启用桌面宠物（无需先关再开）', async () => {
  const { dom, window } = createPage();
  // 图集校验要求 width=CELL_W*COLS(1536)、height 为 CELL_H(208) 的倍数且 ≥9 行
  window.Image = class {
    set src(_v) {
      this.width = 1536;
      this.height = 208 * 9;
      window.setTimeout(() => this.onload?.(), 0);
    }
  };
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  window.chrome.runtime.sendMessage = async (msg) => {
    if (msg?.type === 'pet.asset.active') return { ok: true, dataUrl: 'data:image/webp;base64,smoke' };
    return { ok: false };
  };
  window.chrome.storage.local.get = async () => ({ 'kimi-statusbar.roamPet': true });
  try {
    injectScript(window, 'dist/content.js');
    assert.ok(
      await waitFor(window, () => window.document.body.querySelector('.codex-roam-pet')),
      '首开时应出现桌面宠物元素'
    );
  } finally {
    window.close();
  }
});
