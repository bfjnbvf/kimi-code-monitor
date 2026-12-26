import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';

let moduleSeq = 0;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('pet/sprites.js') || specifier === '../pet/sprites.js') {
      return { url: 'mock:kcm-sprites', shortCircuit: true };
    }
    if (specifier === './render.js') {
      return { url: 'mock:kcm-render', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'mock:kcm-sprites') {
      return {
        format: 'module',
        source: 'export const create = (...args) => globalThis.__createRoamPet(...args);\nexport const STATES = {};',
        shortCircuit: true,
      };
    }
    if (url === 'mock:kcm-render') {
      return {
        format: 'module',
        source: 'export const getDisplayedAgentStatus = () => "idle";',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function loadPetModule({ stored = {}, onGet = () => {} } = {}) {
  const calls = { get: [], set: [], created: [] };
  globalThis.document = { body: {} };
  globalThis.chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      sendMessage: async () => ({ ok: true, dataUrl: 'data:image/webp;base64,fixture' }),
    },
    storage: {
      local: {
        get: async (keys) => {
          calls.get.push(keys);
          onGet(keys);
          return stored;
        },
        set: async (value) => { calls.set.push(value); },
      },
    },
  };
  const mod = await import(`../src/content/pet-panel.js?race-case=${++moduleSeq}`);
  mod.initPet({ isDisposed: () => false });
  return { mod, calls };
}

function makeInstance() {
  const inst = {
    destroyed: 0,
    statuses: [],
    destroy() { inst.destroyed += 1; },
    setStatus(s) { inst.statuses.push(s); },
  };
  return inst;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('桌面宠物竞态：加载途中 roamPetStop 使在途 seq 失效，完成后立即销毁且不挂载', async () => {
  const { mod, calls } = await loadPetModule();
  const d1 = deferred();
  const first = makeInstance();
  globalThis.__createRoamPet = (opts) => {
    calls.created.push(opts);
    return d1.promise;
  };

  mod.roamPetApplyDesktopConfig({ enabled: true, activeId: 'a', scale: 100, revision: 1, assetExt: 'webp' });
  assert.equal(calls.created.length, 0, '等待位置读取时不应同步调用 create');
  await tick();
  assert.equal(calls.created.length, 1);

  // roamPet 尚为 null（实例未返回）时调用 stop：旧实现直接 return 无法取消在途加载
  mod.roamPetStop();
  d1.resolve(first);
  await tick();
  assert.equal(first.destroyed, 1, '在途实例返回后发现 seq 已失效必须销毁');
  assert.deepEqual(first.statuses, [], '失效实例不得被当成当前宠物设置状态');

  // 失效实例回收后，再次开启能正常挂载新实例
  const d2 = deferred();
  const second = makeInstance();
  globalThis.__createRoamPet = (opts) => {
    calls.created.push(opts);
    return d2.promise;
  };
  mod.roamPetApplyDesktopConfig({ enabled: true, activeId: 'a', scale: 100, revision: 1, assetExt: 'webp' });
  await tick();
  d2.resolve(second);
  await tick();
  assert.equal(second.destroyed, 0);
  assert.deepEqual(second.statuses, ['idle']);
  mod.roamPetStop();
  assert.equal(second.destroyed, 1);
});

test('桌面宠物竞态：加载途中切换素材/缩放由新 seq 取代旧加载，仅最新实例存活', async () => {
  const { mod } = await loadPetModule();
  const deferreds = [];
  const instances = [];
  globalThis.__createRoamPet = (opts) => {
    const d = deferred();
    deferreds.push({ d, opts });
    return d.promise;
  };
  mod.roamPetApplyDesktopConfig({ enabled: true, activeId: 'a', scale: 100, revision: 1, assetExt: 'webp' });
  await tick();
  assert.equal(deferreds.length, 1);

  // 大小从 100 改为 150：触发重建与新 seq
  mod.roamPetApplyDesktopConfig({ enabled: true, activeId: 'a', scale: 150, revision: 2, assetExt: 'webp' });
  await tick();
  assert.equal(deferreds.length, 2);

  const instOld = makeInstance();
  const instNew = makeInstance();
  instances.push(instOld, instNew);
  deferreds[1].d.resolve(instNew);
  deferreds[0].d.resolve(instOld);
  await tick();
  assert.equal(instOld.destroyed, 1, '较旧 seq 的实例即使后完成也必须销毁');
  assert.equal(instNew.destroyed, 0);
  assert.equal(deferreds[1].opts.scale, 1.5);
  assert.equal(instances.length, 2);
});

test('桌面宠物位置持久化：roamPetStart 仅读一次位置且不覆盖开关/素材/缩放，复用拖拽后位置', async () => {
  const storedPos = { x: 123, y: 456 };
  const { mod, calls } = await loadPetModule({
    stored: {
      'kimi-statusbar.petPos': storedPos,
      'kimi-statusbar.roamPet': false,
      'kimi-statusbar.petScale': 50,
    },
  });
  const optsSeen = [];
  globalThis.__createRoamPet = async (opts) => {
    optsSeen.push(opts);
    return makeInstance();
  };

  mod.roamPetApplyDesktopConfig({ enabled: true, activeId: 'pet-x', scale: 120, revision: 9, assetExt: 'webp' });
  await tick();
  assert.equal(optsSeen.length, 1);
  assert.deepEqual(optsSeen[0].position, { x: 123, y: 456 }, '启动时应用持久化位置');
  assert.equal(optsSeen[0].scale, 1.2, '位置读取不得覆盖当前缩放配置');

  // 触发一次用户拖拽回调后位置更新到内存
  optsSeen[0].onPositionChange({ x: 300, y: 410 });
  assert.deepEqual(calls.set.at(-1), { 'kimi-statusbar.petPos': { x: 300, y: 410 } });

  mod.roamPetStop();
  mod.roamPetApplyDesktopConfig({ enabled: true, activeId: 'pet-x', scale: 120, revision: 9, assetExt: 'webp' });
  await tick();
  assert.equal(optsSeen.length, 2);
  assert.deepEqual(optsSeen[1].position, { x: 300, y: 410 });
  const posReads = calls.get.filter((keys) => Array.isArray(keys) && keys.length === 1 && keys[0] === 'kimi-statusbar.petPos');
  assert.equal(posReads.length, 1, '位置读取 promise 缓存，只读一次 storage');

  // 非数值坐标忽略，position 传 null
  const invalid = await loadPetModule({ stored: { 'kimi-statusbar.petPos': { x: 'oops', y: 10 } } });
  const invalidOpts = [];
  globalThis.__createRoamPet = async (opts) => { invalidOpts.push(opts); return makeInstance(); };
  invalid.mod.roamPetApplyDesktopConfig({ enabled: true, activeId: 'pet-x', scale: 100, revision: 1, assetExt: 'webp' });
  await tick();
  assert.equal(invalidOpts[0].position, null);
});

test('桌面宠物网页端 roamPetLoadConfig 保持原有配置读取行为', async () => {
  const { mod } = await loadPetModule({
    stored: {
      'kimi-statusbar.roamPet': true,
      'kimi-statusbar.petPos': { x: 11, y: 22 },
      'kimi-statusbar.petScale': 130,
    },
  });
  const optsSeen = [];
  globalThis.__createRoamPet = async (opts) => { optsSeen.push(opts); return makeInstance(); };
  await mod.roamPetLoadConfig();
  await tick();
  assert.equal(optsSeen.length, 1);
  assert.equal(optsSeen[0].scale, 1.3);
  assert.deepEqual(optsSeen[0].position, { x: 11, y: 22 });
});

function runLoaderHarness({ autoLoadPet = true } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><aside class="side"><div class="col"></div></aside></body></html>', {
    url: 'http://localhost:3000/?kimi_origin=http%3A%2F%2F127.0.0.1%3A61545',
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  const timers = new Map();
  let timerId = 0;
  window.setTimeout = (cb, ms) => { const id = ++timerId; timers.set(id, { cb, ms }); return id; };
  window.clearTimeout = (id) => timers.delete(id);
  window.setInterval = () => ++timerId;
  window.clearInterval = () => {};

  const pushes = [];
  window.__kcm = { push: (msg) => pushes.push(msg) };
  const petScripts = [];
  const append = window.document.head.appendChild.bind(window.document.head);
  window.document.head.appendChild = (node) => {
    if (node.tagName !== 'SCRIPT') return append(node);
    const src = node.src || '';
    if (src.includes('/kcm/pet/config.js')) {
      petScripts.push(node);
      if (autoLoadPet) {
        window.__kcmPetConfig = { enabled: true, activeId: 'pet-1', scale: 100, revision: 1, assetExt: 'webp' };
        queueMicrotask(() => node.onload());
      }
      return node;
    }
    // 其它轮询脚本与面板资源静默挂起，避免干扰计数
    return node;
  };

  window.eval(fs.readFileSync(new URL('../src/panel-app/patch/loader.js', import.meta.url), 'utf8'));

  const flushMicrotasks = async () => { await Promise.resolve(); await Promise.resolve(); };
  const stepTimer = async () => {
    const due = [...timers.entries()].filter(([, item]) => item.cb.name === 'check');
    assert.ok(due.length > 0, '应有待执行的宠物轮询定时器');
    for (const [id, item] of due) {
      timers.delete(id);
      item.cb();
    }
    await flushMicrotasks();
  };
  const petPushCount = () => pushes.filter((p) => p.type === 'petConfig').length;
  const fallbackPushes = () => pushes.filter((p) => p.type === 'petConfig' && p.config?.enabled === false);

  return { window, petScripts, timers, flushMicrotasks, stepTimer, petPushCount, fallbackPushes, close: () => dom.window.close() };
}

test('loader petPoller：未成功加载过不兜底；加载后连续失败 3 次推一次关闭配置并在恢复后重新武装', async () => {
  // 先从未加载成功的场景开始
  const neverLoaded = runLoaderHarness({ autoLoadPet: false });
  try {
    for (let i = 0; i < 4; i += 1) {
      neverLoaded.petScripts.at(-1).onerror();
      await neverLoaded.stepTimer();
    }
    assert.equal(neverLoaded.fallbackPushes().length, 0, '从未成功 loaded 时不推送关闭配置');
  } finally {
    neverLoaded.close();
  }

  const h = runLoaderHarness({ autoLoadPet: false });
  try {
    await h.flushMicrotasks();
    const succeedOnce = async (revision) => {
      h.window.__kcmPetConfig = { enabled: true, activeId: 'pet-1', scale: 100, revision, assetExt: 'webp' };
      h.petScripts.at(-1).onload();
      await h.flushMicrotasks();
    };
    await succeedOnce(1);
    assert.equal(h.fallbackPushes().length, 0);

    // 连续 2 次失败不触发，第 3 次触发一次，后续继续失败不重复触发
    h.petScripts.at(-1).onerror();
    await h.stepTimer();
    h.petScripts.at(-1).onerror();
    await h.stepTimer();
    assert.equal(h.fallbackPushes().length, 0);
    h.petScripts.at(-1).onerror();
    await h.flushMicrotasks();
    assert.equal(h.fallbackPushes().length, 1, '加载成功后连续失败 3 次推送一次关闭配置');
    const fallback = h.fallbackPushes()[0];
    assert.equal(fallback.v, 1);
    assert.equal(fallback.config.activeId, '');
    assert.equal(fallback.config.scale, 100);
    assert.equal(fallback.config.assetExt, 'webp');
    assert.equal(typeof fallback.config.revision, 'number');

    for (let i = 0; i < 2; i += 1) {
      h.petScripts.at(-1).onerror();
      await h.stepTimer();
    }
    assert.equal(h.fallbackPushes().length, 1, '未恢复前退避重试失败不重复推送');

    // 恢复 loaded 后不再额外推关闭配置，且重新武装
    await succeedOnce(2);
    assert.equal(h.fallbackPushes().length, 1);
    for (let i = 0; i < 3; i += 1) {
      h.petScripts.at(-1).onerror();
      if (i < 2) await h.stepTimer();
      else await h.flushMicrotasks();
    }
    assert.equal(h.fallbackPushes().length, 2, 'loaded 恢复后再次连续失败 3 次应再次兜底');
  } finally {
    h.close();
  }
});
