import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

async function loadPreviewModule(fetchImpl) {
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
    url: 'http://127.0.0.1:58627/sessions/session_one',
  });
  dom.window.fetch = fetchImpl;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const module = await import(pathToFileURL(outfile).href);
  module.installFetchInterceptor();
  await dom.window.fetch('http://127.0.0.1:58627/api/v1/sessions/session_one/fs:list', {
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
