// 面板与弹窗安全边界（src/panel-app/shims.js + src/i18n.js）：
// storageLocalGet(null) 只暴露 kimi-statusbar. / kimiCli 前缀键；
// info-tip / data-i18n 用文本节点 + <br> 渲染译文，不再经 innerHTML。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { syncLocaleFromPage, applyPopupI18n } from '../src/i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const i18nSource = fs.readFileSync(path.join(ROOT, 'src', 'i18n.js'), 'utf8');
const popupHtml = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');

function installDom(html = '<!DOCTYPE html><html><body></body></html>') {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:58627/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  return dom;
}

test('shims：storageLocalGet(null) 只返回 kimi-statusbar. / kimiCli 前缀键', async () => {
  installDom();
  localStorage.setItem('kimi-statusbar.config', JSON.stringify({ version: 3 }));
  localStorage.setItem('kimi-statusbar.locale', JSON.stringify('en'));
  localStorage.setItem('kimiCliUsageDaily', JSON.stringify({ '2026-12-18': { output: 10 } }));
  localStorage.setItem('kimiCliSecondaryModel', JSON.stringify('k2'));
  // 桌面客户端/页面自身的敏感或无关键：get(null) 绝不能带出
  localStorage.setItem('kimi-web.server-credential', JSON.stringify('secret-credential'));
  localStorage.setItem('kimi-locale', JSON.stringify('en'));
  localStorage.setItem('kcm.kapOrigin', JSON.stringify('http://127.0.0.1:58627'));
  localStorage.setItem('authToken', JSON.stringify('client-secret'));
  localStorage.setItem('kimi-statusbar', JSON.stringify('no-trailing-dot'));

  await import('../src/panel-app/shims.js');
  const all = await chrome.storage.local.get(null);
  assert.deepEqual(all, {
    'kimi-statusbar.config': { version: 3 },
    'kimi-statusbar.locale': 'en',
    kimiCliUsageDaily: { '2026-12-18': { output: 10 } },
    kimiCliSecondaryModel: 'k2'
  });

  // 显式按键读取行为不变
  assert.deepEqual(await chrome.storage.local.get('kimi-web.server-credential'), {
    'kimi-web.server-credential': 'secret-credential'
  });
});

test('shims：localStorage 不可用时 memoryStore 的 get(null) 同样按前缀白名单过滤', async () => {
  const throwingStorage = {
    setItem() {
      throw new Error('SecurityError');
    },
    getItem() {
      throw new Error('SecurityError');
    },
    removeItem() {},
    key() {
      return null;
    },
    length: 0
  };
  globalThis.localStorage = throwingStorage;
  await import('../src/panel-app/shims.js?memory-fallback');

  await chrome.storage.local.set({
    'kimi-statusbar.mini': true,
    kimiCliUsageState: { connected: true },
    authToken: 'memory-secret',
    'kimi-web.server-credential': 'memory-credential'
  });
  const all = await chrome.storage.local.get(null);
  assert.deepEqual(all, {
    'kimi-statusbar.mini': true,
    kimiCliUsageState: { connected: true }
  });
});

test('i18n：applyPopupI18n 不再给元素赋 innerHTML', () => {
  assert.doesNotMatch(i18nSource, /\.innerHTML\s*=/);
  assert.match(i18nSource, /data-i18n/);
  assert.match(i18nSource, /createTextNode/);
});

test('i18n：真实 popup.html 的 info-tip 英文翻译保留 <br> 换行且只生成文本与 br 节点', () => {
  installDom(popupHtml);
  localStorage.setItem('kimi-locale', 'en');
  syncLocaleFromPage();
  applyPopupI18n(document);

  const tips = [...document.querySelectorAll('.info-tip')];
  assert.equal(tips.length, 4);
  const withBreaks = tips.filter((tip) => tip.querySelectorAll('br').length > 0);
  assert.equal(withBreaks.length, 2);
  assert.equal(tips.filter((tip) => tip.querySelectorAll('br').length === 0).length, 2);
  for (const tip of withBreaks) {
    assert.equal(tip.querySelectorAll('br').length, 2);
    for (const node of tip.childNodes) {
      assert.ok(node.nodeType === 3 || (node.nodeType === 1 && node.localName === 'br'));
    }
  }
  assert.match(
    tips[2].textContent,
    /^Pick a pet at codexpet\.top or petdex\.dev,.*Pet assets are shared by the community/s
  );
  assert.equal(
    tips[3].textContent,
    'AI reply bookmarks: click the star below an AI reply to bookmark it and revisit from the sidebar; content stays on this device.' +
    'Auto-archive inactive chats: moves inactive sessions to "Done" after their idle days threshold, keeping the "Open" list clean.'
  );
});

test('i18n：data-i18n 显式键与空值回退均按文本节点渲染，恶意标签不会解析为 DOM', () => {
  installDom(
    '<!DOCTYPE html><html><body>' +
    '<span id="explicit" data-i18n="AI 回复收藏：点击 AI 回复下方的星标即可收藏，在侧栏随时回看；内容只保存在本地。<br><br>自动归档不活跃对话：按静默天数把不活跃的对话自动移入「已完成」，保持「进行中」列表干净。"></span>' +
    '<span id="fallback" class="info-tip" data-i18n="">到 codexpet.top 或 petdex.dev 挑选喜欢的宠物，复制它的安装命令（那段 bash），回到这里点「+ 添加宠物」粘贴即可。<br><br>宠物素材来自社区分享，其权利归属与使用限制以各发布页面为准；本扩展仅提供本地播放功能，不持有也不担保素材的任何权利。</span>' +
    '<span id="xss-key" data-i18n="<img src=x onerror=alert(1)><br><script>alert(2)</script>">x</span>' +
    '<span id="xss-child" class="info-tip">安全文本<img src=x onerror=alert(3)><script>alert(4)</script></span>' +
    '</body></html>'
  );
  localStorage.setItem('kimi-locale', 'en');
  syncLocaleFromPage();
  applyPopupI18n(document);

  const explicit = document.getElementById('explicit');
  assert.equal(explicit.querySelectorAll('br').length, 2);
  assert.match(explicit.textContent, /^AI reply bookmarks:/);

  const fallback = document.getElementById('fallback');
  assert.equal(fallback.querySelectorAll('br').length, 2);
  assert.match(fallback.textContent, /^Pick a pet at codexpet\.top/);

  for (const id of ['xss-key', 'xss-child']) {
    const el = document.getElementById(id);
    assert.equal(el.querySelector('img'), null, id);
    assert.equal(el.querySelector('script'), null, id);
    assert.equal(el.querySelector('br') !== null, id === 'xss-key');
  }
  assert.equal(
    document.getElementById('xss-key').textContent,
    '<img src=x onerror=alert(1)><script>alert(2)</script>'
  );
  assert.equal(document.getElementById('xss-child').textContent, '安全文本');
});

test('i18n：中文环境下 applyPopupI18n 不改动 info-tip DOM', () => {
  installDom('<!DOCTYPE html><html><body><span class="info-tip">第一行<br><br>第二行</span></body></html>');
  localStorage.setItem('kimi-locale', 'zh');
  syncLocaleFromPage();
  const tip = document.querySelector('.info-tip');
  const before = tip.innerHTML;
  applyPopupI18n(document);
  assert.equal(tip.innerHTML, before);
});
