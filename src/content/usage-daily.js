import { REFRESH, visibleInterval } from '../refresh.js';
/**
 * 长期统计域（CLI 按天汇总 + 外部账户）
 *
 * 职责边界：
 * - 读取 background 的 CLI 扫描状态与按天汇总缓存，写入 panel-state 并触发渲染。
 * - 轮次结束后的低频增量校准（防抖）。
 * - 外部账户（DeepSeek / Kimi API / 智谱 / MiniMax）的定时拉取。
 */

import * as KimiCliUsage from '../cli-usage.js';
import { panel } from './panel-state.js';
import { renderChart, renderAgents, renderStatSlots, renderExternal } from './render.js';
import { allowSensitiveLocalData } from './data-boundary.js';

const CLI_REFRESH_AFTER_TURN_MS = REFRESH.settle;
const CLI_REFRESH_STALE_MS = 60_000;
// 后台 getCliUsageStatus 内部权限查询已有 ~2.5s 超时；前端仍保留消息超时兜底，防止极端情况下 sendMessage 永久 pending。
const CLI_STATUS_TIMEOUT_MS = 8_000;
const CLI_AUTO_POLL_INTERVAL_MS = REFRESH.slow;
const SERVER_SOURCE_SYNC_INTERVAL_MS = REFRESH.slow;
const SERVER_SOURCE_RETRY_INTERVAL_MS = 5_000;
const SERVER_META_PROBE_TIMEOUT_MS = 3_000;
const SERVER_CREDENTIAL_KEY = 'kimi-web.server-credential';

let cliRefreshTimer = null;
let cliAutoPollTimer = null;
let lastServerSyncAt = 0;
let lastServerSyncOk = false;
let serverSyncPromise = null;

let deps = { isDisposed: () => false };

function sendRuntimeMessageWithTimeout(message, timeoutMs = CLI_STATUS_TIMEOUT_MS) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('后台消息请求超时')), timeoutMs);
  });
  const request = Promise.resolve().then(() => chrome.runtime.sendMessage(message));
  return Promise.race([request, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function sendCliStatusWithTimeout(timeoutMs = CLI_STATUS_TIMEOUT_MS) {
  return sendRuntimeMessageWithTimeout({ type: 'cli.usage.status' }, timeoutMs);
}

function readLocalServerToken() {
  try {
    const raw = localStorage.getItem(SERVER_CREDENTIAL_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return typeof parsed?.credential === 'string' ? parsed.credential : '';
  } catch {
    return '';
  }
}

// 在本机 kimi web 页面上探测本地 HTTP 服务可用并把 { origin, token } 上报后台（token 由后台加密落盘）。
function syncLocalServerSource({ force = false } = {}) {
  if (deps.isDisposed() || !allowSensitiveLocalData()) return Promise.resolve(false);
  // 远程中继页面 /devices/... 背后是远端机器，不当作本机文件来源
  if (typeof location !== 'undefined' && /^\/devices\/[^/?#]+/.test(location.pathname || '')) {
    return Promise.resolve(false);
  }
  const now = Date.now();
  const minInterval = lastServerSyncOk ? SERVER_SOURCE_SYNC_INTERVAL_MS : SERVER_SOURCE_RETRY_INTERVAL_MS;
  if (!force && lastServerSyncAt && now - lastServerSyncAt < minInterval) {
    return serverSyncPromise || Promise.resolve(lastServerSyncOk);
  }
  if (serverSyncPromise) return serverSyncPromise;

  serverSyncPromise = (async () => {
    lastServerSyncAt = Date.now();
    try {
      const token = readLocalServerToken();
      const headers = token ? { Authorization: `Bearer ${token}`, Accept: 'application/json' } : { Accept: 'application/json' };
      const origin = location.origin;
      const response = await fetch(`${origin}/api/v1/meta`, {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(SERVER_META_PROBE_TIMEOUT_MS)
      });
      if (!response.ok) {
        lastServerSyncOk = false;
        return false;
      }
      // 本地服务与数据目录校验由后台 createServerSessionsHandle 统一完成；
      // kimi web（CLI）的 meta 不返回 home_dir，这里不能强求该字段。
      await response.json().catch(() => ({}));
      const result = await sendRuntimeMessageWithTimeout(
        { type: 'cli.usage.server.source', payload: { origin, token } },
        10_000
      );
      lastServerSyncOk = result?.ok === true && result?.ignored !== true;
      return lastServerSyncOk;
    } catch {
      lastServerSyncOk = false;
      return false;
    }
  })().finally(() => { serverSyncPromise = null; });
  return serverSyncPromise;
}

function ensureAutoPoll() {
  if (cliAutoPollTimer) return;
  cliAutoPollTimer = visibleInterval(() => {
    if (deps.isDisposed() || (typeof document !== 'undefined' && document.hidden)) return;
    return loadUsageDaily({ refreshIfStale: true }).catch(() => {});
  }, CLI_AUTO_POLL_INTERVAL_MS);
  cliAutoPollTimer?.unref?.();
}

export function initUsageDaily(nextDeps) {
  deps = { ...deps, ...nextDeps };
  ensureAutoPoll();
}

export async function loadUsageDaily({ refreshIfStale = false } = {}) {
  if (deps.isDisposed() || !allowSensitiveLocalData()) {
    panel.cliUsageConnected = false;
    panel.secondaryModelName = '';
    panel.usageDailyCache = {};
    panel.usageHourlyCache = {};
    return;
  }
  ensureAutoPoll();
  try {
    await syncLocalServerSource();
    const status = await sendCliStatusWithTimeout();
    panel.cliUsageConnected = status?.ok === true && status.connected === true;
    const stored = await chrome.storage.local.get([
      KimiCliUsage.DAILY_STORAGE_KEY,
      KimiCliUsage.HOURLY_STORAGE_KEY,
      KimiCliUsage.SECONDARY_MODEL_STORAGE_KEY
    ]);
    panel.secondaryModelName = panel.cliUsageConnected
      ? stored[KimiCliUsage.SECONDARY_MODEL_STORAGE_KEY] || ''
      : '';
    panel.usageDailyCache = panel.cliUsageConnected
      ? stored[KimiCliUsage.DAILY_STORAGE_KEY] || {}
      : {};
    panel.usageHourlyCache = panel.cliUsageConnected
      ? stored[KimiCliUsage.HOURLY_STORAGE_KEY] || {}
      : {};
    renderChart();
    renderAgents();
    renderStatSlots();
    const lastScannedAt = Date.parse(status?.lastScannedAt || '');
    if (
      refreshIfStale &&
      panel.cliUsageConnected &&
      status.canRefresh === true &&
      !status.scanning &&
      (!Number.isFinite(lastScannedAt) || Date.now() - lastScannedAt >= CLI_REFRESH_STALE_MS)
    ) {
      chrome.runtime.sendMessage({ type: 'cli.usage.refresh' }).catch(() => {});
    }
  } catch (error) {
    panel.cliUsageConnected = false;
    panel.secondaryModelName = '';
    renderChart();
    renderAgents();
    renderStatSlots();
  }
}

export function scheduleCliUsageRefresh() {
  if (!panel.cliUsageConnected || !allowSensitiveLocalData()) return;
  if (cliRefreshTimer) clearTimeout(cliRefreshTimer);
  // turn.ended 可能早于 wire 异步落盘；稍后只触发一次低频增量校准。
  cliRefreshTimer = setTimeout(() => {
    cliRefreshTimer = null;
    if (deps.isDisposed() || globalThis.document?.hidden) return;
    sendCliStatusWithTimeout()
      .then((status) => {
        if (!status?.canRefresh || deps.isDisposed()) return null;
        return chrome.runtime.sendMessage({ type: 'cli.usage.refresh' });
      })
      .catch(() => {});
  }, CLI_REFRESH_AFTER_TURN_MS);
}

export async function fetchExternalProviders() {
  if (deps.isDisposed() || !allowSensitiveLocalData() || panel.widgetConfig.modules.external?.show === 'hidden') return;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'external.status' });
    if (response?.ok) {
      panel.externalProviders = response.providers || [];
      renderExternal();
    }
  } catch (error) {
    console.warn('[Kimi Status] 读取外部账户失败', error);
  }
}

// dispose 时清理（content.js 调用）
export function disposeUsageDaily() {
  if (cliRefreshTimer) clearTimeout(cliRefreshTimer);
  cliRefreshTimer = null;
  if (cliAutoPollTimer) cliAutoPollTimer();
  cliAutoPollTimer = null;
}
