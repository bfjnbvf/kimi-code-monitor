import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

async function loadSanitizer() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-preview-sanitize-'));
  const outfile = path.join(directory, 'docx.mjs');
  await build({
    entryPoints: ['components/preview/src/renderers/docx.ts'],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    external: ['docxodus/core'],
    logLevel: 'silent',
  });
  const module = await import(pathToFileURL(outfile).href);
  return {
    sanitize: module.sanitizeDocxHtml,
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

test('预览 DOCX 清洗移除动态载体、事件与远程资源', async () => {
  const { sanitize, cleanup } = await loadSanitizer();
  const dom = new JSDOM('<!DOCTYPE html><html></html>');
  const previous = {
    document: globalThis.document,
    NodeFilter: globalThis.NodeFilter,
  };
  globalThis.document = dom.window.document;
  globalThis.NodeFilter = dom.window.NodeFilter;
  try {
    const output = sanitize(`
      <div onclick="alert(1)">
        <script>alert(1)</script><iframe src="https://evil.invalid"></iframe>
        <a id="safe" href="https://example.com">safe</a><a id="bad" href="javascript:alert(1)">bad</a>
        <img id="inline" src="data:image/png;base64,iVBORw0KGgo=">
        <img id="remote" src="https://tracker.invalid/pixel">
        <style>@import "https://evil.invalid/x.css"; .x{background:url("https://tracker.invalid/x")}</style>
      </div>
    `);
    assert.doesNotMatch(output, /script|iframe|onclick|javascript:|tracker\.invalid|evil\.invalid|@import/i);
    assert.match(output, /id="safe" href="https:\/\/example\.com"/);
    assert.match(output, /id="inline" src="data:image\/png;base64,iVBORw0KGgo="/);
    assert.doesNotMatch(output, /id="remote" src=/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.window.close();
    cleanup();
  }
});

test('预览 DOCX 清洗拦截 template、background、srcset 与 CSSOM 绕过载荷', async () => {
  const { sanitize, cleanup } = await loadSanitizer();
  const dom = new JSDOM('<!DOCTYPE html><html></html>');
  const previous = {
    document: globalThis.document,
    NodeFilter: globalThis.NodeFilter,
  };
  globalThis.document = dom.window.document;
  globalThis.NodeFilter = dom.window.NodeFilter;
  try {
    const tableOutput = sanitize('<table background="https://evil.example/bg.png"><tr><td background="https://evil.example/td.png">x</td></tr></table>');
    assert.doesNotMatch(tableOutput, /background\s*=|evil\.example/i);
    assert.match(tableOutput, /<td>x<\/td>/);

    const styleOutput = sanitize("<style>@\\69mport \"https://evil.example/a.css\"; p { color: red; background-image: url('https://evil.example/a)b.png'); }</style>");
    assert.doesNotMatch(styleOutput, /@import|@\\|evil\.example/i);
    assert.match(styleOutput, /color:\s*red/);

    const srcsetOutput = sanitize('<img srcset="data:image/png;base64,AAAA 1x, https://evil.example/x.png 2x" src="data:image/png;base64,iVBORw0KGgo=">');
    assert.doesNotMatch(srcsetOutput, /srcset/i);
    assert.match(srcsetOutput, /src="data:image\/png;base64,iVBORw0KGgo="/);

    const templateOutput = sanitize('<template><img src="x" onerror="globalThis.__pwned=1"><script>globalThis.__pwned=1</script></template>');
    assert.doesNotMatch(templateOutput, /<template|onerror|__pwned/i);

    const groupOutput = sanitize('<style>@media (min-width: 1px) { .a { color: blue; background: url(https://evil.example/m.png) } }</style><p style="font-size: 12pt; background-image: url(https://evil.example/inline.png)">hi</p>');
    assert.doesNotMatch(groupOutput, /evil\.example/i);
    assert.match(groupOutput, /color:\s*blue/);
    assert.match(groupOutput, /font-size:\s*12pt/);

    const normalOutput = sanitize('<style>.docx-test { font-family: Arial; color: rgb(1, 2, 3); }</style><img src="data:image/png;base64,iVBORw0KGgo=">');
    assert.match(normalOutput, /font-family:\s*Arial/);
    assert.match(normalOutput, /rgb\(1,\s*2,\s*3\)|color:\s*#010203/i);
    assert.match(normalOutput, /src="data:image\/png;base64,iVBORw0KGgo="/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.window.close();
    cleanup();
  }
});
