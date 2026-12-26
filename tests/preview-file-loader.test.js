import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

async function loadPreviewModule(fetchImpl, { pathname = '/sessions/session_one' } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-preview-loader-'));
  const outfile = path.join(directory, 'file-loader.mjs');
  await build({
    entryPoints: ['components/preview/src/file-loader.ts'],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  });
  const dom = new JSDOM('<!DOCTYPE html><html></html>', {
    url: `http://127.0.0.1:58627${pathname}`,
  });
  dom.window.fetch = fetchImpl;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const module = await import(pathToFileURL(outfile).href);
  module.installFetchInterceptor();
  const listUrl = pathname.startsWith('/sessions/')
    ? 'http://127.0.0.1:58627/api/v1/sessions/session_one/fs:list'
    : 'http://127.0.0.1:58627/workspace/fs:list';
  await dom.window.fetch(listUrl, {
    headers: { Authorization: 'Bearer fixture' },
  });
  return {
    module,
    window: dom.window,
    cleanup() {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
      if (previousDocument === undefined) delete globalThis.document;
      else globalThis.document = previousDocument;
      dom.window.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('预览文档执行 10 MB 确认、50 MB 上限与无长度流式中止', async () => {
  const downloads = [];
  const fixture = new Uint8Array([1, 2, 3]);
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    if (url.includes('/fs:list')) {
      return new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/fs:read')) {
      const requestPath = typeof init.body === 'string' ? JSON.parse(init.body).path : '/workspace/large.docx';
      return new Response(JSON.stringify({ truncated: true, path: requestPath }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes(':download')) {
      downloads.push(url);
      if (url.includes('too-large')) {
        return new Response(fixture, { headers: { 'content-length': String(50 * 1024 * 1024 + 1) } });
      }
      if (url.includes('unknown-length')) {
        return new Response(new Uint8Array(10 * 1024 * 1024 + 1));
      }
      return new Response(fixture, { headers: { 'content-length': String(20 * 1024 * 1024) } });
    }
    throw new Error(`unexpected fetch: ${url} ${init.method ?? 'GET'}`);
  };
  const { module, cleanup } = await loadPreviewModule(fetchImpl);
  try {
    await assert.rejects(
      module.loadBytes('/workspace/large.docx'),
      (error) => error instanceof module.DocumentSizeError && error.requiresConfirmation && error.size === 20 * 1024 * 1024,
    );
    module.confirmLargeFile('/workspace/large.docx');
    assert.deepEqual(Array.from(await module.loadBytes('/workspace/large.docx')), [1, 2, 3]);
    assert.equal(downloads.filter((url) => url.includes('large.docx')).length, 2);

    await assert.rejects(
      module.loadBytes('/workspace/too-large.docx'),
      (error) => error instanceof module.DocumentSizeError && !error.requiresConfirmation && error.size === 50 * 1024 * 1024 + 1,
    );

    await assert.rejects(
      module.loadBytes('/workspace/unknown-length.docx'),
      (error) => error instanceof module.DocumentSizeError && error.requiresConfirmation,
    );
    module.confirmLargeFile('/workspace/unknown-length.docx');
    assert.equal((await module.loadBytes('/workspace/unknown-length.docx')).byteLength, 10 * 1024 * 1024 + 1);

    module.assertDocumentPreviewAllowed(10 * 1024 * 1024, '/workspace/exact.docx');
    assert.throws(
      () => module.assertDocumentPreviewAllowed(50 * 1024 * 1024 + 1, '/workspace/exact.docx', true),
      module.DocumentSizeError,
    );
  } finally {
    cleanup();
  }
});

test('草稿页通过全局接口读取、刷新文档并生成媒体地址', async () => {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes('/fs:list')) {
      return new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/fs:content')) {
      return new Response(new Uint8Array([80, 75, 3, 4]), {
        headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      });
    }
    throw new Error(`草稿页不应调用会话接口：${url}`);
  };
  const { module, cleanup } = await loadPreviewModule(fetchImpl, { pathname: '/' });
  try {
    const filePath = '/Users/fixture/草稿 表.xlsx';
    assert.deepEqual(Array.from(await module.loadBytes(filePath)), [80, 75, 3, 4]);
    assert.deepEqual(Array.from(await module.refreshBytes(filePath)), [80, 75, 3, 4]);
    const contentCalls = calls.filter((call) => call.url.includes('/fs:content'));
    assert.equal(contentCalls.length, 2);
    for (const call of contentCalls) {
      const url = new URL(call.url);
      assert.equal(url.origin, 'http://127.0.0.1:58627');
      assert.equal(url.pathname, '/api/v1/fs:content');
      assert.equal(url.searchParams.get('path'), filePath);
      assert.equal(new Headers(call.init.headers).get('authorization'), 'Bearer fixture');
      assert.equal(call.init.cache, 'no-store');
    }
    const mediaUrl = await module.loadMediaUrl('/Users/fixture/视频 1.mp4');
    assert.equal(new URL(mediaUrl).searchParams.get('path'), '/Users/fixture/视频 1.mp4');
    assert.equal(calls.filter((call) => call.url.includes('视频')).length, 0);
  } finally {
    cleanup();
  }
});

test('会话工作区外的绝对路径回退到全局接口', async () => {
  const calls = [];
  const fetchImpl = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/fs:list')) {
      return new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/fs:read')) {
      return new Response(JSON.stringify({ error: { code: 'outsideWorkspace' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/fs:content')) return new Response(new Uint8Array([1, 2, 3]));
    throw new Error(`unexpected fetch: ${url}`);
  };
  const { module, cleanup } = await loadPreviewModule(fetchImpl);
  try {
    assert.deepEqual(Array.from(await module.loadBytes('/Users/fixture/outside.xlsx')), [1, 2, 3]);
    assert.equal(calls.filter((url) => url.includes('/fs:read')).length, 1);
    assert.equal(calls.filter((url) => url.includes('/fs:content')).length, 1);
  } finally {
    cleanup();
  }
});

test('fs:read base64 非截断分支在解码前按预估字节数拦截超限内容', async () => {
  const payloadBytes = new Uint8Array(10 * 1024 * 1024 + 128);
  payloadBytes[0] = 42;
  const base64Content = Buffer.from(payloadBytes).toString('base64');
  let readCalls = 0;
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    if (url.includes('/fs:list')) {
      return new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/fs:read')) {
      readCalls += 1;
      return new Response(JSON.stringify({ content: base64Content, encoding: 'base64' }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch: ${url} ${init.method ?? 'GET'}`);
  };
  const { module, cleanup } = await loadPreviewModule(fetchImpl);
  try {
    const filePath = '/workspace/inline-large.docx';
    await assert.rejects(
      module.loadBytes(filePath),
      (error) => error instanceof module.DocumentSizeError && error.requiresConfirmation && error.size === payloadBytes.byteLength,
    );
    assert.equal(readCalls, 1);
    module.confirmLargeFile(filePath);
    const loaded = await module.loadBytes(filePath);
    assert.equal(loaded.byteLength, payloadBytes.byteLength);
    assert.equal(loaded[0], 42);
  } finally {
    cleanup();
  }
});

test('媒体使用下载端点流式播放，不请求完整 Blob', async () => {
  const calls = [];
  const fetchImpl = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/fs:list')) {
      return new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`媒体不应由 fetch 完整下载：${url}`);
  };
  const { module, cleanup } = await loadPreviewModule(fetchImpl);
  try {
    const url = await module.loadMediaUrl('/workspace/video.mp4');
    assert.equal(url, 'http://127.0.0.1:58627/api/v1/sessions/session_one/fs/video.mp4:download');
    assert.equal(url.startsWith('blob:'), false);
    assert.equal(url.includes('Bearer'), false);
    assert.equal(calls.filter((call) => call.includes(':download')).length, 0);
  } finally {
    cleanup();
  }
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function textResponse(text) {
  return new Response(JSON.stringify({ content: text }), {
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

test('会话切换 clearFileCache 后，旧会话在途 loadBytes/refreshBytes 不得写回缓存', async () => {
  const pending = [];
  const fetchImpl = (input, init = {}) => {
    const url = String(input);
    if (url.includes('/fs:list')) {
      return Promise.resolve(new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } }));
    }
    if (url.includes('/fs:read')) {
      const d = deferred();
      pending.push({ url, body: JSON.parse(init.body), d });
      return d.promise;
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  };
  const { module, window, cleanup } = await loadPreviewModule(fetchImpl);
  const decode = (bytes) => new TextDecoder().decode(bytes);
  try {
    const oldLoad = module.loadBytes('/workspace/shared.docx');
    const oldRefresh = module.refreshBytes('/workspace/other.docx');
    await flushMicrotasks();
    assert.equal(pending.length, 2);

    window.history.pushState({}, '', '/sessions/session_two');
    await window.fetch('http://127.0.0.1:58627/api/v1/sessions/session_two/fs:list');

    const bLoad = module.loadBytes('/workspace/shared.docx');
    await flushMicrotasks();
    assert.equal(pending.length, 3);
    pending[2].d.resolve(textResponse('SESSION_B_CONTENT'));
    await bLoad;
    assert.equal(decode(module.getCachedBytes('/workspace/shared.docx')), 'SESSION_B_CONTENT');

    pending[0].d.resolve(textResponse('SESSION_A_SECRET'));
    pending[1].d.resolve(textResponse('SESSION_A_OTHER'));
    await Promise.all([oldLoad, oldRefresh]);

    assert.equal(decode(module.getCachedBytes('/workspace/shared.docx')), 'SESSION_B_CONTENT', '旧会话 loadBytes 不得覆盖新会话已缓存内容');
    assert.equal(module.getCachedBytes('/workspace/other.docx'), undefined, '旧会话 refreshBytes 不得写回已清空缓存');
  } finally {
    cleanup();
  }
});

test('并发 loadBytes 慢 V1 与 refreshBytes 快 V2 乱序完成时保留新字节 V2', async () => {
  const pending = [];
  const fetchImpl = (input, init = {}) => {
    const url = String(input);
    if (url.includes('/fs:list')) {
      return Promise.resolve(new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } }));
    }
    if (url.includes('/fs:read')) {
      const d = deferred();
      pending.push({ url, body: JSON.parse(init.body), init, d });
      return d.promise;
    }
    if (url.includes(':download')) {
      const d = deferred();
      pending.push({ url, init, d });
      return d.promise;
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  };
  const { module, cleanup } = await loadPreviewModule(fetchImpl);
  const decode = (bytes) => new TextDecoder().decode(bytes);
  try {
    const slowV1 = module.loadBytes('/workspace/race.docx');
    const fastV2 = module.refreshBytes('/workspace/race.docx');
    await flushMicrotasks();
    assert.equal(pending.length, 2);

    pending[1].d.resolve(textResponse('VERSION_2'));
    await fastV2;
    assert.equal(decode(module.getCachedBytes('/workspace/race.docx')), 'VERSION_2');

    pending[0].d.resolve(textResponse('VERSION_1'));
    await slowV1;
    assert.equal(decode(module.getCachedBytes('/workspace/race.docx')), 'VERSION_2', '慢完成的旧 loadBytes 不得覆盖新 refreshBytes 缓存');

    const truncatedLoad = module.loadBytes('/workspace/trunc-race.docx');
    await flushMicrotasks();
    pending[2].d.resolve(new Response(JSON.stringify({ truncated: true }), { headers: { 'content-type': 'application/json' } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(pending[3], 'truncated 分支应发起 :download 请求');
    const fastRefresh = module.refreshBytes('/workspace/trunc-race.docx');
    await flushMicrotasks();
    pending[4].d.resolve(textResponse('REFRESH_AFTER_TRUNC'));
    await fastRefresh;
    pending[3].d.resolve(new Response(new Uint8Array(Buffer.from('OLD_DOWNLOAD')), { headers: { 'content-length': '12' } }));
    await truncatedLoad;
    assert.equal(decode(module.getCachedBytes('/workspace/trunc-race.docx')), 'REFRESH_AFTER_TRUNC', '旧 downloadFullBytes 完成不得覆盖新 refreshBytes 缓存');
  } finally {
    cleanup();
  }
});
