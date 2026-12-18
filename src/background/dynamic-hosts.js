/**
 * 动态站点授权：kimi web 的非默认端口、以及 kimi web --host 暴露的局域网地址。
 *
 * 静态 content_scripts 只覆盖默认端口（见 src/host-patterns.js）与 code-rc.kimi.com；
 * 用户在 popup 对其他 http(s) origin 点「在此站点启用」后，这里负责：
 * - 把 origin pattern 登记进 chrome.storage.local（REGISTRY_STORAGE_KEY）；
 * - 用 chrome.scripting 动态注册与静态一致的内容脚本（持久化，重启后仍生效）；
 * - 为该 origin 补一条动态 CSP 放行规则（与 rules/csp_relax.json 同动作）；
 * - 刷新已打开的匹配标签页（文档 CSP 只在加载时确定，刷新后注册脚本与
 *   CSP 规则同时生效，宠物 Rive 的 WASM 才能编译）。
 * 授权被移除（popup 撤销或浏览器站点设置）时同步清理以上三处。
 */
import { STATIC_URL_PATTERNS, isStaticOrigin, originPatternOf } from '../host-patterns.js';

const REGISTRY_STORAGE_KEY = 'kimiExtraWebHosts';
const CONTENT_SCRIPT_ID = 'kimi-extra-web-hosts';
// 动态 CSP 规则 id 段：与 rules/csp_relax.json 的静态规则（id 1）错开
const CSP_RULE_ID_BASE = 1000;

const CONTENT_SCRIPT_FILES = ['rive/rive.js', 'dist/content.js'];
const CONTENT_CSS_FILES = ['content.css'];

const CONCRETE_ORIGIN_PATTERN_RE = /^(https?):\/\/(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::(\d+))?\/\*$/;

// 只接受具体 origin（http://host[:port]/*）：拒绝 http://*/*、*.example.com、:* 等通配，
// 避免动态内容脚本与 DNR 摘 CSP 规则扩散到未授权站点。返回规范化后的 pattern，非法返回 null。
function parseConcreteOriginPattern(pattern) {
  if (typeof pattern !== 'string') return null;
  const match = CONCRETE_ORIGIN_PATTERN_RE.exec(pattern);
  if (!match) return null;
  const [, protocol, host, portText] = match;
  let port = '';
  if (portText !== undefined) {
    if (!/^(0|[1-9]\d{0,4})$/.test(portText)) return null;
    const portNumber = Number(portText);
    if (portNumber < 1 || portNumber > 65535) return null;
    port = `:${portNumber}`;
  }
  let url;
  try {
    url = new URL(`${protocol}://${host}${port}/`);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  const normalizedHost = `${host.toLowerCase()}${port}`;
  if (url.host.toLowerCase() !== normalizedHost) return null;
  return `${protocol}://${url.host.toLowerCase()}/*`;
}

function isConcreteOriginPattern(pattern) {
  return parseConcreteOriginPattern(pattern) !== null;
}

async function loadRegistry() {
  const stored = await chrome.storage.local.get(REGISTRY_STORAGE_KEY);
  const list = stored[REGISTRY_STORAGE_KEY];
  // 存储里即便混入通配或畸形 pattern 也不再生效，防止污染动态注册与 CSP 规则
  return Array.isArray(list) ? list.filter(isConcreteOriginPattern) : [];
}

async function saveRegistry(list) {
  if (list.length) {
    await chrome.storage.local.set({ [REGISTRY_STORAGE_KEY]: list });
  } else {
    await chrome.storage.local.remove(REGISTRY_STORAGE_KEY);
  }
}

// pattern（http://host:port/*）→ 主帧 URL 左锚过滤串，供 DNR urlFilter 使用
function patternToUrlFilter(pattern) {
  return `|${pattern.replace(/\*$/, '')}`;
}

async function syncContentScripts(registry) {
  await chrome.scripting
    .unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] })
    .catch(() => {});
  if (!registry.length) return;
  await chrome.scripting.registerContentScripts([
    {
      id: CONTENT_SCRIPT_ID,
      matches: registry,
      js: CONTENT_SCRIPT_FILES,
      css: CONTENT_CSS_FILES,
      runAt: 'document_start',
      persistAcrossSessions: true
    }
  ]);
}

async function syncCspRules(registry) {
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing
    .map((rule) => rule.id)
    .filter((id) => id >= CSP_RULE_ID_BASE);
  // 只放行主文档：扩展（无 all_frames）从不在子框架运行，摘子框架 CSP
  // 只有风险没有收益。远程 origin 摘整页 CSP 本就是重斧——放行 WASM 编译
  // 无法在 DNR 里按指令粒度改写（append 只会更严），删头是保页面不坏的
  // 唯一可行操作，因此把作用面压到最小。
  const addRules = registry.map((pattern, index) => ({
    id: CSP_RULE_ID_BASE + index,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      responseHeaders: [{ header: 'content-security-policy', operation: 'remove' }]
    },
    condition: {
      urlFilter: patternToUrlFilter(pattern),
      resourceTypes: ['main_frame']
    }
  }));
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
}

// 授权前就已打开的页面不会被动态注册覆盖，且文档 CSP 在加载时已确定、
// 无法追溯修改（宠物 Rive 的 WASM 编译依赖 CSP 放行），直接整页刷新最干净。
// bypassCache 确保文档重新走网络，DNR 规则才有机会摘掉 CSP 头。
async function reloadOpenTabs(patterns) {
  const tabs = await chrome.tabs.query({ url: patterns }).catch(() => []);
  for (const tab of tabs) {
    await chrome.tabs.reload(tab.id, { bypassCache: true }).catch(() => {});
  }
}

// 静态授权站点 + 已动态授权 origin 的完整匹配表，供各处 tabs.query 使用
export async function kimiWebUrlPatterns() {
  return [...STATIC_URL_PATTERNS, ...(await loadRegistry())];
}

// 消息来源守卫用：该 URL 是否属于静态注入站点或已动态授权的站点。
// 内容脚本只可能出现在这两类 origin 上；其余一律视为不可信来源。
// 回环不再整体放行：未授权的本机端口上没有内容脚本，不该有合法消息。
export async function isAuthorizedContentUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (isStaticOrigin(parsed)) return true;
  const registry = await loadRegistry();
  return registry.includes(originPatternOf(parsed));
}

export async function queryKimiWebTabs() {
  try {
    return await chrome.tabs.query({ url: await kimiWebUrlPatterns() });
  } catch {
    return [];
  }
}

export async function listExtraWebHosts() {
  return loadRegistry();
}

function assertOriginPattern(pattern) {
  const concrete = parseConcreteOriginPattern(pattern);
  if (!concrete) throw new Error('无效的站点地址');
  return concrete;
}

// 授权目标必须是当前标签页的具体 origin（或静态白名单 origin）；
// 读不到当前标签页具体地址时一律拒绝，不凭已有权限放行其他 origin。
async function assertCurrentTabOrigin(pattern) {
  if (STATIC_URL_PATTERNS.includes(pattern)) return;
  if (typeof chrome.tabs?.query !== 'function') {
    throw new Error('无法确认当前标签页地址');
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (!tab?.url) throw new Error('无法确认当前标签页地址');
  let url;
  try {
    url = new URL(tab.url);
  } catch {
    throw new Error('无法确认当前标签页地址');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || originPatternOf(url) !== pattern) {
    throw new Error('只能为当前标签页启用站点访问');
  }
}

export async function grantExtraWebHost(originPattern) {
  const pattern = assertOriginPattern(originPattern);
  await assertCurrentTabOrigin(pattern);
  // 后台复核权限：登记/CSP 规则只应发生在浏览器 optional host 权限真正授予
  // 之后（popup 已在用户手势里 request，这里防的是绕过 popup 直接发消息）。
  const granted = await chrome.permissions.contains({ origins: [pattern] });
  if (!granted) throw new Error('未授予站点访问权限');
  const registry = await loadRegistry();
  if (!registry.includes(pattern)) {
    registry.push(pattern);
    await saveRegistry(registry);
  }
  await syncContentScripts(registry);
  await syncCspRules(registry);
  await reloadOpenTabs([pattern]);
  return { ok: true };
}

export async function revokeExtraWebHost(originPattern) {
  const pattern = assertOriginPattern(originPattern);
  const registry = (await loadRegistry()).filter((p) => p !== pattern);
  await saveRegistry(registry);
  await syncContentScripts(registry);
  await syncCspRules(registry);
  return { ok: true };
}

// 用户在浏览器站点设置里撤销权限时，同步清掉登记表与动态规则
chrome.permissions?.onRemoved?.addListener((permissions) => {
  const removed = new Set(permissions.origins || []);
  if (!removed.size) return;
  loadRegistry()
    .then(async (registry) => {
      const kept = registry.filter((p) => !removed.has(p));
      if (kept.length === registry.length) return;
      await saveRegistry(kept);
      await syncContentScripts(kept);
      await syncCspRules(kept);
    })
    .catch((error) => console.warn('[Kimi Status] 清理已撤销站点授权失败', error));
});

// 安装/更新时对齐动态注册与登记表（注册与 DNR 动态规则本身跨会话持久，
// SW 日常唤醒无需重同步；权限变化由 grant/revoke/onRemoved 各自维护）
export async function syncExtraWebHosts() {
  const registry = await loadRegistry();
  await syncContentScripts(registry);
  await syncCspRules(registry);
}
