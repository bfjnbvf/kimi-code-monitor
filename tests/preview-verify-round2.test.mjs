import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

async function withDockPage(fn) {
  const dom = new JSDOM('<!doctype html><html><body><div id="panel"><div class="panel-file-head-actions"><button class="ui-button"></button></div></div></body></html>', {
    url: 'http://127.0.0.1:58627/sessions/s1',
  });
  const { document } = dom.window;
  dom.window.fetch = async () => new Response(JSON.stringify({ apps: [] }), { headers: { 'content-type': 'application/json' } });
  const activeMousedown = new Set();
  const origAdd = document.addEventListener.bind(document);
  const origRemove = document.removeEventListener.bind(document);
  document.addEventListener = (type, listener, options) => {
    if (type === 'mousedown') activeMousedown.add(listener);
    origAdd(type, listener, options);
  };
  document.removeEventListener = (type, listener, options) => {
    if (type === 'mousedown') activeMousedown.delete(listener);
    origRemove(type, listener, options);
  };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
  };
  globalThis.window = dom.window;
  globalThis.document = document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-dock-verify-'));
  const outfile = path.join(directory, 'dock.mjs');
  try {
    await build({
      entryPoints: ['components/preview/src/ui/dock.ts'],
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      logLevel: 'silent',
    });
    const { PreviewDock } = await import(pathToFileURL(outfile).href);
    const panel = document.getElementById('panel');
    const makeHandlers = () => ({
      onRefresh: async () => {},
      onCompareWith: async () => {},
      onQuickCompare: async () => {},
      onPickFile: () => {},
      onExport: () => {},
      onExitDiff: () => {},
      onOpenExternal: () => {},
      onZoomIn: () => {},
      onZoomOut: () => {},
      onZoomMode: () => {},
      onZoomCustom: () => {},
      onError: () => {},
    });
    const makeDock = (kind = 'docx') => new PreviewDock(panel, {
      kind,
      filePath: '/tmp/sample.docx',
      diffActive: false,
      zoomLabel: '100%',
      zoomMode: 'actual',
    }, makeHandlers());

    await fn({ makeDock, activeMousedown });
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.window.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('PreviewDock 正常打开弹层注册全局 mousedown，关闭后移除', async () => {
  await withDockPage(async ({ makeDock, activeMousedown }) => {
    const dock = makeDock();
    try {
      dock.element.querySelector('.kfp-dock-zoom-label').click();
      assert.ok(dock.element.querySelector('.kfp-dock-zoom-menu'));
      await sleep(20);
      assert.equal(activeMousedown.size, 1, '正常弹层应在下一轮 tick 注册外部点击监听');
      dock.closePopover();
      assert.equal(activeMousedown.size, 0, 'closePopover 后监听应立即移除');
    } finally {
      dock.destroy();
    }
    assert.equal(activeMousedown.size, 0);
  });
});

test('PreviewDock zoom 弹层在 setTimeout 触发前 closePopover/destroy 不泄漏监听', async () => {
  await withDockPage(async ({ makeDock, activeMousedown }) => {
    const d1 = makeDock();
    d1.element.querySelector('.kfp-dock-zoom-label').click();
    d1.destroy();
    await sleep(20);
    assert.equal(activeMousedown.size, 0, 'destroy 后延时器不得再注册 mousedown');
    assert.equal(d1.element.isConnected, false);

    const d2 = makeDock();
    d2.element.querySelector('.kfp-dock-zoom-label').click();
    d2.closePopover();
    await sleep(20);
    assert.equal(activeMousedown.size, 0, 'closePopover 后延时器不得再注册 mousedown');
    d2.destroy();
  });
});

test('PreviewDock open-with 与 history 异步弹层在 await 前后销毁均不泄漏监听', async () => {
  await withDockPage(async ({ makeDock, activeMousedown }) => {
    const openArrow = (dock) => dock.element.querySelector('.kfp-dock-split .kfp-dock-arrow');

    const o1 = makeDock();
    openArrow(o1).click();
    o1.destroy();
    await sleep(20);
    assert.equal(activeMousedown.size, 0);

    const o2 = makeDock();
    openArrow(o2).click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    o2.closePopover();
    await sleep(20);
    assert.equal(activeMousedown.size, 0);
    o2.destroy();

    const h1 = makeDock();
    const hp1 = h1.showHistoryPopover();
    h1.destroy();
    await hp1;
    await sleep(20);
    assert.equal(activeMousedown.size, 0);

    const h2 = makeDock();
    await h2.showHistoryPopover();
    h2.closePopover();
    await sleep(20);
    assert.equal(activeMousedown.size, 0);
    h2.destroy();
    assert.equal(activeMousedown.size, 0);
  });
});
