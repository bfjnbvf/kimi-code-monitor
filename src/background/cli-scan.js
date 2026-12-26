/**
 * CLI 扫描域：本地 sessions 目录的增量扫描调度、状态持久化、SW 重启恢复。
 * 目录句柄只由 popup/options 的用户手势写入 IndexedDB，这里只读取。
 */

import * as KimiCliUsage from '../cli-usage.js';
import { createServerSessionsHandle, normalizeLoopbackOrigin } from '../cli-server-scan.js';
import { withStorageLock, updateStorage, failure } from './store.js';
import { queryKimiWebTabs } from './dynamic-hosts.js';
import { encryptSecret, decryptSecret } from './vault.js';

/* ---------- 本地 Kimi CLI 长期用量 ----------
 * 目录选择必须在 popup/options 的用户点击中完成；后台只读取已存入 IndexedDB
 * 的 sessions 目录句柄。CLI 文件是长期统计的权威来源，WebSocket 不与它相加。 */
let cliUsageScanPromise = null;
let cliUsageScanProgress = 0;
const CLI_AUTO_REFRESH_COOLDOWN_MS = 15_000;

const SERVER_SOURCE_STORAGE_KEY = 'kimiCliServerSourceEnc';
const SERVER_AUTO_DISABLED_KEY = 'kimiCliServerAutoDisabled';
const SERVER_STATUS_CACHE_TTL_MS = 5_000;
const SERVER_FAILURE_COOLDOWN_MS = 30_000;

let cachedServerSource; // undefined = 尚未从存储读取；null = 未配置；对象 = 已配置
let serverSourceLoadPromise = null;
let serverSourceRevision = 0;
let serverProbeCache = { ok: false, checkedAt: 0, info: null, promise: null };
let serverFailureCooldownUntil = 0;

async function loadServerSource() {
  if (cachedServerSource !== undefined) return cachedServerSource;
  if (serverSourceLoadPromise) return serverSourceLoadPromise;
  const rev = serverSourceRevision;
  const pending = (async () => {
    try {
      const stored = await chrome.storage.local.get(SERVER_SOURCE_STORAGE_KEY);
      const record = stored[SERVER_SOURCE_STORAGE_KEY];
      let loaded = null;
      if (record?.origin && record?.tokenEnc) {
        const token = await decryptSecret(record.tokenEnc);
        loaded = { origin: normalizeLoopbackOrigin(record.origin), token: String(token || '') };
      }
      if (rev !== serverSourceRevision) {
        return cachedServerSource !== undefined ? cachedServerSource : null;
      }
      cachedServerSource = loaded;
      return cachedServerSource;
    } catch {
      // 瞬时读取/解密失败不缓存 null：保持 undefined 供下次重读
      return cachedServerSource !== undefined ? cachedServerSource : null;
    }
  })().finally(() => {
    if (serverSourceLoadPromise === pending) serverSourceLoadPromise = null;
  });
  serverSourceLoadPromise = pending;
  return pending;
}

export async function setCliServerSource(payload = {}) {
  if (payload?.resume === true) {
    await chrome.storage.local.set({ [SERVER_AUTO_DISABLED_KEY]: false });
    return { ok: true };
  }
  let origin;
  try {
    origin = normalizeLoopbackOrigin(payload?.origin);
  } catch (error) {
    return failure(error, 'BAD_REQUEST');
  }
  const token = typeof payload?.token === 'string' ? payload.token.slice(0, 4096) : '';
  if (payload?.explicit !== true) {
    const stored = await chrome.storage.local.get(SERVER_AUTO_DISABLED_KEY);
    if (stored[SERVER_AUTO_DISABLED_KEY] === true) return { ok: true, ignored: true };
  }
  try {
    const tokenEnc = await encryptSecret(token);
    await chrome.storage.local.set({ [SERVER_SOURCE_STORAGE_KEY]: { origin, tokenEnc } });
    serverSourceRevision += 1;
    cachedServerSource = { origin, token };
    serverProbeCache = { ok: false, checkedAt: 0, info: null, promise: null };
    return { ok: true };
  } catch (error) {
    return failure(error, 'CLI_SERVER_SOURCE_SAVE_FAILED');
  }
}

async function probeServerSource(source) {
  const now = Date.now();
  if (!serverProbeCache.promise && now - serverProbeCache.checkedAt < SERVER_STATUS_CACHE_TTL_MS) {
    return { ok: serverProbeCache.ok, info: serverProbeCache.info };
  }
  if (serverProbeCache.promise) return serverProbeCache.promise;
  serverProbeCache.promise = (async () => {
    try {
      const info = await createServerSessionsHandle({ origin: source.origin, token: source.token });
      serverProbeCache.ok = true;
      serverProbeCache.info = info;
    } catch {
      serverProbeCache.ok = false;
      serverProbeCache.info = null;
    }
    serverProbeCache.checkedAt = Date.now();
    return { ok: serverProbeCache.ok, info: serverProbeCache.info };
  })().finally(() => { serverProbeCache.promise = null; });
  return serverProbeCache.promise;
}

export async function getCliUsageStatus() {
  const stored = await chrome.storage.local.get(KimiCliUsage.STATE_STORAGE_KEY);
  const state = stored[KimiCliUsage.STATE_STORAGE_KEY] || {};
  const baseStatus = {
    scanning: Boolean(state.scanning),
    progress: cliUsageScanPromise != null ? cliUsageScanProgress : null,
    lastScannedAt: state.lastScannedAt || null,
    fileCount: Number(state.fileCount) || 0,
    error: state.error || ''
  };

  const source = await loadServerSource();
  if (source && Date.now() >= serverFailureCooldownUntil) {
    const probe = await probeServerSource(source);
    if (probe.ok && probe.info) {
      const sameSource = state.sourceKey === probe.info.sourceKey;
      return {
        ok: true,
        connected: true,
        canRefresh: true,
        permission: 'granted',
        mode: 'server',
        // sourceKey 与上次扫描不一致（首次接入或换了本地服务）时把 lastScannedAt 置空，促使前端立即触发首次扫描
        directoryName: sameSource && state.directoryName ? state.directoryName : '.kimi-code',
        ...baseStatus,
        lastScannedAt: sameSource ? baseStatus.lastScannedAt : null
      };
    }
  }

  const handle = await KimiCliUsage.getDirectoryHandle().catch(() => null);
  const permission = await KimiCliUsage.permissionState(handle);
  return {
    ok: true,
    mode: 'handle',
    // prompt 表示浏览器要求再次点击恢复权限，不等于从未连接。
    // 已有扫描数据仍应展示；真正刷新时 refreshCliUsage 仍会强制要求 granted。
    connected: Boolean(handle) && (
      permission === 'granted' || (permission === 'prompt' && state.connected === true)
    ),
    canRefresh: Boolean(handle) && permission === 'granted',
    permission,
    directoryName: handle?.name || state.directoryName || '',
    ...baseStatus
  };
}

async function executeCliScan(rootHandle, { directoryName, sourceKey }) {
  const startedState = {
    connected: true,
    scanning: true,
    directoryName,
    sourceKey,
    lastScannedAt: null,
    error: ''
  };
  const before = await chrome.storage.local.get([
    KimiCliUsage.INDEX_STORAGE_KEY,
    KimiCliUsage.STATE_STORAGE_KEY
  ]);
  const previousState = before[KimiCliUsage.STATE_STORAGE_KEY] || {};
  startedState.lastScannedAt = previousState.lastScannedAt || null;
  await updateStorage(KimiCliUsage.STATE_STORAGE_KEY, () => startedState);

  try {
    const canReuseIndex = !previousState.sourceKey || previousState.sourceKey === sourceKey;
    const previousIndex = canReuseIndex ? before[KimiCliUsage.INDEX_STORAGE_KEY] : null;
    const result = await KimiCliUsage.scanSessionsDirectory(
      rootHandle,
      previousIndex,
      (progress) => {
        cliUsageScanProgress = progress;
      }
    );
    // 局部故障隔离：result.index 已为失败文件保留旧桶并标 failed:true，少量失败不阻塞健康文件落盘。
    // 仅系统性/灾难性失败拒更（全部失败、列到文件却一个没读到、或大面积失败 >50% 且超过 20 个）；
    // 真正清空会话时 failureCount=0，仍允许更新为空。
    const failureCount = Math.max(
      Number(result.skippedFiles) || 0,
      Array.isArray(result.failures) ? result.failures.length : 0
    );
    const fileCount = Number(result.fileCount) || 0;
    const previousFileCount = canReuseIndex
      ? (previousIndex?.files
        ? Object.keys(previousIndex.files).length
        : Number(previousState.fileCount) || 0)
      : 0;
    const systemicFailure = failureCount > 0 && (
      fileCount === 0
      || (previousFileCount > 0 && failureCount >= fileCount)
      || (failureCount > 20 && failureCount / fileCount > 0.5)
    );
    if (systemicFailure) {
      throw new Error(`扫描有 ${failureCount} 个文件读取失败（${result.firstError || '未知错误'}），已保留上次缓存`);
    }
    const state = {
      connected: true,
      scanning: false,
      directoryName,
      sourceKey,
      lastScannedAt: result.scannedAt,
      fileCount: result.fileCount,
      changedFiles: result.changedFiles,
      skippedFiles: result.skippedFiles || 0,
      error: failureCount > 0
        ? `${failureCount} 个文件读取失败，已保留其上次数据`
        : (result.firstError || '')
    };
    await withStorageLock(KimiCliUsage.STATE_STORAGE_KEY, async () => {
      await chrome.storage.local.set({
        [KimiCliUsage.DAILY_STORAGE_KEY]: result.daily,
        [KimiCliUsage.HOURLY_STORAGE_KEY]: result.hourly,
        [KimiCliUsage.INDEX_STORAGE_KEY]: result.index,
        [KimiCliUsage.SESSIONS_STORAGE_KEY]: result.sessions,
        [KimiCliUsage.STATE_STORAGE_KEY]: state
      });
      if (result.secondaryModel) {
        await chrome.storage.local.set({
          [KimiCliUsage.SECONDARY_MODEL_STORAGE_KEY]: result.secondaryModel
        });
      } else {
        await chrome.storage.local.remove(KimiCliUsage.SECONDARY_MODEL_STORAGE_KEY);
      }
    });
    broadcastCliUsageState('cli.usage.updated');
    return { ok: true, ...state };
  } catch (error) {
    // 失败时保留前次成功扫描的 fileCount，避免 UI 显示归零造成数据清空的错觉
    const state = {
      connected: true,
      scanning: false,
      directoryName,
      sourceKey,
      lastScannedAt: startedState.lastScannedAt,
      fileCount: Number(previousState.fileCount) || 0,
      changedFiles: 0,
      error: error?.message || String(error)
    };
    await updateStorage(KimiCliUsage.STATE_STORAGE_KEY, () => state);
    return failure(error, 'CLI_SCAN_FAILED');
  }
}

export function refreshCliUsage(options = {}) {
  if (cliUsageScanPromise) return cliUsageScanPromise;
  cliUsageScanProgress = 0;
  let promise;
  promise = (async () => {
    if (options?.force !== true) {
      const stored = await chrome.storage.local.get(KimiCliUsage.STATE_STORAGE_KEY);
      const lastScannedAt = Date.parse(stored[KimiCliUsage.STATE_STORAGE_KEY]?.lastScannedAt || '');
      if (Number.isFinite(lastScannedAt) && Date.now() - lastScannedAt < CLI_AUTO_REFRESH_COOLDOWN_MS) {
        return { ok: true, skipped: true, reason: 'cooldown' };
      }
    }

    const source = await loadServerSource();
    let serverScanError = null;
    if (source && Date.now() >= serverFailureCooldownUntil) {
      const probe = await probeServerSource(source);
      if (probe.ok && probe.info) {
        const result = await executeCliScan(probe.info.rootHandle, {
          directoryName: '.kimi-code',
          sourceKey: probe.info.sourceKey
        });
        if (result.ok) {
          serverFailureCooldownUntil = 0;
          return { ...result, mode: 'server' };
        }
        serverScanError = new Error(result.error || '本地服务扫描失败');
      } else {
        serverScanError = new Error('本地服务连接失败');
      }
      // 服务端失败进入短暂冷却，优先尝试旧目录句柄；无句柄时返回失败但保留旧缓存展示
      serverFailureCooldownUntil = Date.now() + SERVER_FAILURE_COOLDOWN_MS;
    }

    const handle = await KimiCliUsage.getDirectoryHandle().catch(() => null);
    if (!handle) {
      return serverScanError
        ? failure(serverScanError, 'CLI_SERVER_SCAN_FAILED')
        : failure(new Error('尚未连接本地 Kimi CLI'), 'CLI_NOT_CONNECTED');
    }
    const permission = await KimiCliUsage.permissionState(handle);
    if (permission !== 'granted') {
      return failure(new Error('需要重新授权本地 sessions 目录'), 'CLI_PERMISSION_REQUIRED');
    }
    return executeCliScan(handle, { directoryName: handle.name, sourceKey: 'handle' });
  })().finally(() => {
    if (cliUsageScanPromise === promise) cliUsageScanPromise = null;
  });
  cliUsageScanPromise = promise;
  return promise;
}

export async function disconnectCliUsage() {
  // 先等待进行中的扫描写完，避免断开后被扫描结果“复活”为已连接
  if (cliUsageScanPromise) await cliUsageScanPromise.catch(() => {});
  // 断开同时暂停本地服务自动接入，避免打开中的页面下一轮自动重新连上
  await chrome.storage.local.set({ [SERVER_AUTO_DISABLED_KEY]: true });
  serverSourceRevision += 1;
  cachedServerSource = null;
  serverProbeCache = { ok: false, checkedAt: 0, info: null, promise: null };
  serverFailureCooldownUntil = 0;
  await KimiCliUsage.clearDirectoryHandle().catch(() => {});
  await chrome.storage.local.remove([
    SERVER_SOURCE_STORAGE_KEY,
    KimiCliUsage.DAILY_STORAGE_KEY,
    KimiCliUsage.HOURLY_STORAGE_KEY,
    KimiCliUsage.INDEX_STORAGE_KEY,
    KimiCliUsage.SESSIONS_STORAGE_KEY,
    KimiCliUsage.SECONDARY_MODEL_STORAGE_KEY,
    KimiCliUsage.STATE_STORAGE_KEY
  ]);
  broadcastCliUsageState('cli.usage.disconnected');
  return { ok: true };
}

export async function openCliUsageSettings() {
  await chrome.runtime.openOptionsPage();
  return { ok: true };
}

function broadcastCliUsageState(type) {
  queryKimiWebTabs().then((tabs) => {
    for (const tab of tabs) chrome.tabs.sendMessage(tab.id, { type }).catch(() => {});
  });
}


// SW 被回收后重启：若 storage 里还残留 scanning:true，说明上次扫描中断，
// 将其标记为失败，避免 UI 永久卡在扫描中。
export async function recoverInterruptedCliScan() {
  try {
    await updateStorage(KimiCliUsage.STATE_STORAGE_KEY, (state) => {
      if (!state?.scanning || cliUsageScanPromise) return undefined;
      return {
        ...state,
        scanning: false,
        error: '上次扫描被浏览器中断，请手动刷新'
      };
    });
  } catch (error) {
    // 启动恢复失败静默
  }
}
