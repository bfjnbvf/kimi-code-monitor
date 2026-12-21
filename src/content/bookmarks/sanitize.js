const NAVIGATION_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
const INLINE_RASTER_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)[;,]/i;
const NAVIGATION_URL_ATTRS = new Set([
  'action', 'formaction', 'cite', 'longdesc', 'manifest', 'codebase', 'classid'
]);
const RESOURCE_URL_ATTRS = new Set(['src', 'poster', 'srcset', 'background', 'dynsrc', 'lowsrc']);

// 浏览器解析 URL 会忽略 Tab/换行并剥掉首尾控制字符；协议检测前移除全部
// ASCII 控制字符（含 DEL）与空白，堵住 java&#x09;script:、\x00javascript: 等混淆。
function compactUrl(value) {
  return String(value || '').replace(/[\x00-\x20\x7F\uFFFD\s]+/g, '');
}

function urlScheme(compact) {
  if (!compact || compact.startsWith('#')) return '';
  const match = compact.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  return match ? `${match[1].toLowerCase()}:` : '';
}

function isSafeNavigationUrl(compact) {
  const scheme = urlScheme(compact);
  return !scheme || NAVIGATION_SCHEMES.has(scheme);
}

function isSafeResourceUrl(el, attrName, compact) {
  if (attrName === 'srcset') return false;
  // 纯片段（如 SVG <use href="#icon"> / xlink:href="#icon">）只引用文档内节点，不加载远程资源
  if (compact.startsWith('#')) return true;
  // 保留 Markdown 内联位图 data:image，明确排除可携带脚本/外链的 SVG
  return el.localName === 'img' && attrName === 'src' && INLINE_RASTER_IMAGE.test(compact);
}

export function sanitizeHtml(node) {
  const clone = node.cloneNode(true);
  clone
    .querySelectorAll(
      'script, iframe, object, embed, link, meta, base, style, ' +
      'animate, set, animateTransform, animateMotion, ' +
      'img[src^="http:"], img[src^="https:"], ' +
      '.a-msg-ft, .kbm-star'
    )
    .forEach((el) => el.remove());
  for (const el of [clone, ...clone.querySelectorAll('*')]) {
    for (const attr of [...el.attributes]) {
      const attrName = attr.name.toLowerCase();
      const isEvent = attr.name.startsWith('on');
      const compact = compactUrl(attr.value);
      const isDangerousUrl = /^(javascript:|vbscript:|data:text\/html|data:image\/svg\+xml)/i.test(compact);
      // 内联 style 可经 url() 请求远程资源或覆盖整页样式，直接移除
      const isInlineStyle = attrName === 'style';
      let isInvalidUrl = attrName === 'ping';
      // <a href> 是普通导航链接，不能和会主动加载远程资源的 src 一样删除；
      // SVG <image>/<use> 等元素的 href 仍按远程资源处理。危险协议统一拦截。
      const isLinkAttr = attrName === 'href' || attrName === 'xlink:href';
      const isNavigationLink = isLinkAttr && el.localName === 'a';
      if (isNavigationLink || NAVIGATION_URL_ATTRS.has(attrName)) {
        isInvalidUrl = !isSafeNavigationUrl(compact);
      } else if (RESOURCE_URL_ATTRS.has(attrName) || isLinkAttr) {
        isInvalidUrl = !isSafeResourceUrl(el, attrName, compact);
      }
      if (isEvent || isDangerousUrl || isInlineStyle || isInvalidUrl) el.removeAttribute(attr.name);
    }
  }
  stripComments(clone);
  return clone.innerHTML.replace(/>\s+</g, '><');
}

function stripComments(node) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 8) child.remove();
    else stripComments(child);
  }
}

export function sanitizeStoredHtml(html) {
  if (!html || typeof document === 'undefined') return '';
  const container = document.createElement('div');
  container.innerHTML = html;
  return sanitizeHtml(container);
}
