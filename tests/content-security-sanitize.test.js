// 收藏 HTML 消毒安全边界（src/content/bookmarks/sanitize.js）：
// 协议白名单（http/https/mailto/相对路径/纯片段）、去 ASCII 控制字符与空白后的
// 混淆协议拦截、data SVG / vbscript 拒绝、内联 style 移除、SVG <use> 片段保留。
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { sanitizeHtml, sanitizeStoredHtml } from '../src/content/bookmarks/sanitize.js';

function withDocument(markup, fn, url = 'http://127.0.0.1:58627/sessions/s1') {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="src">${markup}</div></body></html>`, { url });
  const previousDocument = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    return fn(dom.window.document.getElementById('src'));
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
}

function sanitizedLink(hrefMarkup) {
  return withDocument(`<a id="link" ${hrefMarkup}>链接</a>`, (root) => {
    const out = sanitizeHtml(root);
    const doc = new JSDOM(`<body>${out}</body>`).window.document;
    return doc.getElementById('link');
  });
}

test('收藏消毒：拦截大小写、空白、控制字符与 HTML 实体混淆的 javascript: 链接', () => {
  const variants = [
    'href="javascript:alert(1)"',
    'href="  \t\nJaVaScRiPt:alert(1)"',
    'href="java&#x09;script:alert(1)"',
    'href="java&#x0A;script:alert(1)"',
    'href="java&#x0D;script:alert(1)"',
    'href="java script:alert(1)"',
    'href="\x00\x01\x1F\x7Fjavascript:alert(1)"',
    'href="java\x00script:alert(1)"',
    'href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)"',
    'href="javascript&colon;alert(1)"',
    'xlink:href="javascript:alert(1)"'
  ];
  for (const markup of variants) {
    const link = sanitizedLink(markup);
    assert.equal(link.hasAttribute('href'), false, markup);
    assert.equal(link.hasAttribute('xlink:href'), false, markup);
    assert.equal(link.textContent, '链接');
  }

  // 未经 HTML 解析器（如脚本 setAttribute）写入的原始 NUL 混淆同样拦截
  const out = withDocument('<a id="raw">raw</a>', (root) => {
    root.querySelector('#raw').setAttribute('href', '\x00\x01\x1F\x7Fjavascript:alert(1)');
    return sanitizeHtml(root);
  });
  assert.equal(out, '<a id="raw">raw</a>');
});

test('收藏消毒：未知协议与 data SVG / vbscript / file / blob 等一律拒绝', () => {
  const rejected = [
    'data:text/html,<script>alert(1)</script>',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+',
    'vbscript:msgbox(1)',
    'VBScript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://evil.example/9f0c',
    'jar:https://evil.example/x.jar!/',
    'about:blank',
    'view-source:https://example.com',
    'unknownscheme:payload'
  ];
  for (const value of rejected) {
    const link = sanitizedLink(`href="${value.replace(/"/g, '&quot;')}"`);
    assert.equal(link.hasAttribute('href'), false, value);
  }
});

test('收藏消毒：保留 http/https/mailto、相对路径、查询串与纯 #fragment 导航链接', () => {
  const allowed = [
    'https://example.com/path?a=1:2#frag',
    'http://example.com/doc',
    'mailto:user@example.com',
    '/sessions/abc:def',
    './relative.html',
    '../up.html',
    'doc.html',
    '?page=2',
    '#section-3',
    '//example.com/protocol-relative'
  ];
  for (const value of allowed) {
    const link = sanitizedLink(`href="${value}"`);
    assert.equal(link.getAttribute('href'), value, value);
  }
});

test('收藏消毒：表单 action / formaction 同样执行协议白名单', () => {
  const out = withDocument(
    '<form action="javascript:alert(1)"><button formaction="data:text/html,x">go</button>' +
    '<button formaction="/submit">ok</button></form>',
    (root) => sanitizeHtml(root)
  );
  assert.doesNotMatch(out, /javascript:|data:text\/html/i);
  assert.match(out, /formaction="\/submit"/);
});

test('收藏消毒：删除 ping，保留普通导航地址', () => {
  const link = sanitizedLink('href="https://example.com/doc" ping="https://tracker.invalid/pixel"');
  assert.equal(link.getAttribute('href'), 'https://example.com/doc');
  assert.equal(link.hasAttribute('ping'), false);
});

test('收藏消毒：移除全部内联 style，阻断远程 style URL、CSS 表达式与整页覆盖', () => {
  const out = withDocument(
    '<p style="color:red">正文</p>' +
    '<div style="background-image:url(\'https://tracker.invalid/pixel.png\')">远程背景</div>' +
    '<span style="background:url(javascript:alert(1))">协议</span>' +
    '<section style="position:fixed;inset:0;z-index:9999">覆盖</section>',
    (root) => sanitizeHtml(root)
  );
  assert.doesNotMatch(out, /style=|tracker\.invalid|javascript:/i);
  assert.match(out, /<p>正文<\/p>/);
  assert.match(out, /<div>远程背景<\/div>/);
  assert.match(out, /<span>协议<\/span>/);
  assert.match(out, /<section>覆盖<\/section>/);
});

test('收藏消毒：保留 SVG <use>/<image> 合法 #fragment，剔除远程与 data SVG 引用', () => {
  const out = withDocument(
    '<svg viewBox="0 0 16 16">' +
    '<use href="#icon-star"></use>' +
    '<use xlink:href="#icon-copy"></use>' +
    '<use href="https://evil.example/icons.svg#remote"></use>' +
    '<use href="data:image/svg+xml;base64,PHN2Zz4="></use>' +
    '<image href="#local-image"></image>' +
    '<image href="https://tracker.invalid/pixel.png"></image>' +
    '</svg>',
    (root) => sanitizeHtml(root)
  );
  assert.match(out, /href="#icon-star"/);
  assert.match(out, /xlink:href="#icon-copy"/);
  assert.match(out, /href="#local-image"/);
  assert.doesNotMatch(out, /evil\.example|tracker\.invalid|data:image\/svg/i);
});

test('收藏消毒：保留 img 内联位图 data:image，剔除 img 的 SVG data URL、远程图与 srcset', () => {
  const out = withDocument(
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="png">' +
    '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+" alt="svg">' +
    '<img src="https://tracker.invalid/a.png" alt="remote">' +
    '<img srcset="https://tracker.invalid/b.png 1x" alt="srcset">',
    (root) => sanitizeHtml(root)
  );
  assert.match(out, /src="data:image\/png;base64,iVBORw0KGgo="/);
  assert.doesNotMatch(out, /tracker\.invalid|data:image\/svg|srcset=/i);
});

test('收藏消毒：无 baseURI（about:blank）下协议相对远程资源仍剔除、片段仍保留', () => {
  const out = withDocument(
    '<svg><use href="#icon"></use><use href="//evil.example/i.svg#x"></use></svg>' +
    '<a href="//example.com/doc">doc</a>',
    (root) => sanitizeHtml(root),
    'about:blank'
  );
  assert.match(out, /href="#icon"/);
  assert.match(out, /<a href="\/\/example\.com\/doc">doc<\/a>/);
  assert.doesNotMatch(out, /evil\.example/);
});

test('收藏消毒：sanitizeStoredHtml 读取存量 HTML 时完成端到端清理', () => {
  const previousDocument = globalThis.document;
  globalThis.document = new JSDOM('<!DOCTYPE html><body></body>', {
    url: 'http://127.0.0.1:58627/sessions/s1'
  }).window.document;
  try {
    const out = sanitizeStoredHtml(
      '<a href="java&#x09;script:alert(1)" style="background:url(https://tracker.invalid/x)">bad</a>' +
      '<a href="#frag">frag</a><svg><use xlink:href="#shape"></use></svg>'
    );
    assert.doesNotMatch(out, /javascript:|tracker\.invalid|style=/i);
    assert.match(out, /<a>bad<\/a>/);
    assert.match(out, /<a href="#frag">frag<\/a>/);
    assert.match(out, /xlink:href="#shape"/);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
