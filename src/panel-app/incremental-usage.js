/**
 * 桌面补丁的页内增量用量扫描：复用 cli-usage.js 的 scanFile 增量字节扫描与
 * combineFileDaily / combineFileHourly / summarizeSessions 汇总，经 kap 官方
 * /api/v1/fs:browse 与 /api/v1/fs:content（HEAD + Range）读取 wire.jsonl 新增部分。
 *
 * 不启动任何外部进程，也不写 usage-daily.js：
 * - 每分钟主心跳只遍历活跃集合（近期变动 / 当前聚焦 / 热会话 + 未入索引的新会话），
 *   冷会话按小批次轮转抽查，避免对全部历史 wire.jsonl 每分钟刷几千个 HEAD；
 * - 索引（各文件 offset 与按天/小时桶）持久化在独立 IndexedDB，重开页面从书签续扫，
 *   只有首次建索引全量读一次历史日志；
 * - 局部故障局部隔离：agents 目录 404 视为空目录跳过；单文件 HEAD/读取失败保留该文件
 *   旧桶（未推进旧 offset），失败 workspace 保留其旧桶；有合并结果即推送 onResult，
 *   并以 partial 标记的 degraded 上报局部失败（不触发 bridge 整轮回退）；
 * - 仅全局凭据失效（/meta、/fs:home、sessions 根列表 401/403）报 auth 且不推结果；
 *   首次尚无完整基线且存在 workspace 列表失败时不推残缺结果，只报 degraded 待下轮重试。
 */

import {
  INDEX_VERSION,
  combineFileDaily,
  combineFileHourly,
  scanFile,
  summarizeSessions
} from '../cli-usage.js';
import { normalizeLoopbackOrigin, joinFsPath } from '../cli-server-scan.js';
import {
  isSessionDirName,
  isSubagentAgentName,
  parseWirePath,
  wirePathOf
} from '../session-files.js';

const CREDENTIAL_KEY = 'kimi-web.server-credential';
const IDB_NAME = 'kcm-desktop-usage-scan';
const IDB_VERSION = 1;
const IDB_STORE = 'kv';
const IDB_INDEX_KEY = 'index';

const HEARTBEAT_INTERVAL_MS = 60_000;
const TURN_CALIBRATION_DELAY_MS = 2_000;
const MIN_SCAN_GAP_MS = 10_000;
const HOT_SESSION_TTL_MS = 10 * 60_000;
const ACTIVE_FILE_WINDOW_MS = 24 * 60 * 60_000;
const CONFIG_REFRESH_MS = 10 * 60_000;
const COLD_SESSION_BATCH = 12;
const LIST_CONCURRENCY = 6;
const HEAD_CONCURRENCY = 8;
const READ_CONCURRENCY = 4;
const MAX_CONFIG_BYTES = 256 * 1024;

const LIST_TIMEOUT_MS = 10_000;
const HEAD_TIMEOUT_MS = 5_000;
const FILE_TIMEOUT_MS = 30_000;

/** 与桌面 SPA 及 src/content/usage-daily.js 同一约定读取 kap Bearer 凭据（仅放请求头）。 */
export function readKapToken(storageRoot = globalThis) {
  for (const name of ['localStorage', 'sessionStorage']) {
    let raw = '';
    try {
      raw = storageRoot?.[name]?.getItem(CREDENTIAL_KEY) || '';
    } catch {
      continue;
    }
    if (!raw) continue;
    const text = String(raw).trim();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.credential === 'string' && parsed.credential) {
        if (typeof parsed.expiresAt !== 'number' || parsed.expiresAt > Date.now()) {
          return parsed.credential;
        }
      }
    } catch {
      if (text && text[0] !== '{' && text[0] !== '[') return text;
    }
  }
  return '';
}

function openIndexDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB 不可用'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打开扫描索引库失败'));
  });
}

async function loadPersistedIndex() {
  try {
    const db = await openIndexDb();
    try {
      return await new Promise((resolve, reject) => {
        const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(IDB_INDEX_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

async function savePersistedIndex(index) {
  try {
    const db = await openIndexDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(index, IDB_INDEX_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('索引落盘中止'));
      });
    } finally {
      db.close();
    }
  } catch {
    // 内存索引仍在本页生效，落盘失败不阻断扫描
  }
}

function mapLimit(items, limit, worker) {
  const list = [...items];
  const results = new Array(list.length);
  let next = 0;
  async function runWorker() {
    while (next < list.length) {
      const index = next++;
      results[index] = await worker(list[index], index);
    }
  }
  const pool = Array.from({ length: Math.min(limit, Math.max(1, list.length)) }, () => runWorker());
  return Promise.all(pool).then(() => results);
}

export function createIncrementalUsageScanner(options = {}) {
  const fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
  const kapOriginGetter = options.kapOrigin || (() => '');
  const getToken = options.getToken || (() => readKapToken());
  const getFocusedSid = options.getFocusedSid || (() => '');
  const isHidden = options.isHidden || (() => (typeof document !== 'undefined' ? Boolean(document.hidden) : false));
  const now = options.now || (() => Date.now());
  const loadIndex = options.loadIndex || loadPersistedIndex;
  const saveIndex = options.saveIndex || savePersistedIndex;
  const onResult = options.onResult || (() => {});
  const onState = options.onState || (() => {});

  const turnDelayMs = options.turnDelayMs ?? TURN_CALIBRATION_DELAY_MS;
  const minScanGapMs = options.minScanGapMs ?? MIN_SCAN_GAP_MS;
  const coldBatchSize = options.coldBatchSize ?? COLD_SESSION_BATCH;

  let memoryIndex = null;
  let hasFullBaseline = false;
  let indexLoadedPromise = null;
  let running = null;
  let rerunQueued = false;
  let rerunOptions = null;
  let disposed = false;
  let turnTimer = null;
  let focusTimer = null;
  let lastFinishedAt = 0;
  let lastConfigAt = 0;
  let secondaryModel = '';
  let resolvedHomeDir = '';
  let homeDirBase = '';
  let sessionDirsCache = new Map(); // sid -> { absPath, wsName }
  let lastDiscoveryAt = 0;
  let sessionDiscoveryDirty = false;
  let coldCursor = 0;
  let persistChain = Promise.resolve();
  const hotSessions = new Map(); // sid -> lastActivityAt

  function baseUrl() {
    const raw = String(kapOriginGetter() || '').trim();
    if (!raw) return '';
    try {
      return normalizeLoopbackOrigin(raw) || '';
    } catch {
      return '';
    }
  }

  function apiUrl(path) {
    const base = baseUrl();
    return `${base}/api/v1${path}`;
  }

  async function fetchWithTimeout(url, init, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const headers = { ...(init?.headers || {}) };
      const token = getToken();
      if (token) headers.Authorization = `Bearer ${token}`;
      return await fetchImpl(url, { ...init, headers, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function assertOk(response, label) {
    if (!response.ok) {
      const err = new Error(`${label} HTTP ${response.status}`);
      err.status = response.status;
      if (response.status === 401 || response.status === 403) err.authFailure = true;
      throw err;
    }
  }

  function assertBusinessOk(body, label) {
    if (body && body.code !== undefined && body.code !== 0) {
      const err = new Error(body.msg || `${label} code ${body.code}`);
      err.status = body.code;
      if (body.code === 40101 || body.code === 40301) err.authFailure = true;
      throw err;
    }
  }

  async function ensureHomeDir() {
    const currentBase = baseUrl();
    if (resolvedHomeDir && homeDirBase === currentBase) return resolvedHomeDir;
    const metaRes = await fetchWithTimeout(apiUrl('/meta'), {}, HEAD_TIMEOUT_MS);
    if (metaRes.ok) {
      const body = await metaRes.json().catch(() => null);
      assertBusinessOk(body, 'meta');
      const dir = body?.data?.home_dir || body?.home_dir;
      if (typeof dir === 'string' && dir) {
        resolvedHomeDir = dir;
        homeDirBase = currentBase;
        return dir;
      }
    } else {
      assertOk(metaRes, 'meta');
    }
    const homeRes = await fetchWithTimeout(apiUrl('/fs:home'), {}, HEAD_TIMEOUT_MS);
    assertOk(homeRes, 'fs:home');
    const homeBody = await homeRes.json();
    assertBusinessOk(homeBody, 'fs:home');
    const data = homeBody?.data || homeBody || {};
    const fallbackDir = data.home || data.home_dir || data.path;
    if (!fallbackDir || typeof fallbackDir !== 'string') throw new Error('fs:home 未返回目录');
    resolvedHomeDir = fallbackDir;
    homeDirBase = currentBase;
    return fallbackDir;
  }

  async function browseDirs(dirPath) {
    const res = await fetchWithTimeout(
      apiUrl(`/fs:browse?path=${encodeURIComponent(dirPath)}`),
      {},
      LIST_TIMEOUT_MS
    );
    assertOk(res, 'fs:browse');
    const body = await res.json();
    assertBusinessOk(body, 'fs:browse');
    const data = body?.data && typeof body.data === 'object' ? body.data : body;
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    return entries
      .filter((e) => e && e.is_dir === true && typeof e.name === 'string' && e.name !== '.' && e.name !== '..')
      .map((e) => ({
        name: e.name,
        absPath: typeof e.path === 'string' && e.path
          ? e.path
          : joinFsPath(dirPath, e.name)
      }));
  }

  async function headWire(absPath) {
    const res = await fetchWithTimeout(
      apiUrl(`/fs:content?path=${encodeURIComponent(absPath)}`),
      { method: 'HEAD' },
      HEAD_TIMEOUT_MS
    );
    assertOk(res, 'fs:content HEAD');
    const size = Number(res.headers.get('content-length'));
    if (!Number.isFinite(size) || size < 0) throw new Error('缺少 content-length');
    const lastModified = Date.parse(res.headers.get('last-modified') || '') || 0;
    return { size, lastModified };
  }

  async function readRangeBytes(absPath, start, end) {
    const expected = Math.max(0, end - start);
    if (expected === 0) return new ArrayBuffer(0);
    const res = await fetchWithTimeout(
      apiUrl(`/fs:content?path=${encodeURIComponent(absPath)}`),
      { headers: { Range: `bytes=${start}-${end - 1}` } },
      FILE_TIMEOUT_MS
    );
    assertOk(res, 'fs:content Range');
    const buffer = await res.arrayBuffer();
    if (res.status === 206) {
      if (buffer.byteLength !== expected) throw new Error('Range 响应长度不一致');
      return buffer;
    }
    if (buffer.byteLength >= end) return buffer.slice(start, end);
    throw new Error('Range 响应不完整');
  }

  async function readSecondaryModel(homeDir) {
    try {
      const configPath = joinFsPath(homeDir, 'config.toml');
      const meta = await headWire(configPath);
      const end = Math.min(meta.size, MAX_CONFIG_BYTES);
      if (end <= 0) return '';
      const bytes = await readRangeBytes(configPath, 0, end);
      const text = new TextDecoder().decode(bytes);
      const match = text.match(/\[secondary_model\][\s\S]*?model\s*=\s*"([^"]+)"/);
      return match ? match[1] : '';
    } catch {
      return secondaryModel;
    }
  }

  function ensureIndexLoaded() {
    if (!indexLoadedPromise) {
      indexLoadedPromise = Promise.resolve()
        .then(() => loadIndex())
        .then((saved) => {
          if (!memoryIndex) {
            memoryIndex = saved?.version === INDEX_VERSION && saved.files
              ? saved
              : { version: INDEX_VERSION, scannedAt: '', files: Object.create(null) };
          }
          if (Object.keys(memoryIndex.files).length > 0) hasFullBaseline = true;
          return memoryIndex;
        })
        .catch(() => {
          memoryIndex = memoryIndex || { version: INDEX_VERSION, scannedAt: '', files: Object.create(null) };
          return memoryIndex;
        });
    }
    return indexLoadedPromise;
  }

  function sessionIndexCoverage(files) {
    const covered = new Set();
    for (const key of Object.keys(files || {})) {
      const parsed = parseWirePath(key);
      if (parsed) covered.add(parsed.sessionId);
    }
    return covered;
  }

  function pruneHotSessions(nowMs) {
    for (const [sid, at] of hotSessions) {
      if (nowMs - at > HOT_SESSION_TTL_MS) hotSessions.delete(sid);
    }
  }

  async function refreshSessionDiscovery(homeDir) {
    const sessionsRoot = joinFsPath(homeDir, 'sessions');
    const workspaces = await browseDirs(sessionsRoot);
    const listedWsNames = new Set(workspaces.map((ws) => ws.name));
    const nextMap = new Map();
    const confirmedWsNames = new Set();
    const failedWsNames = new Set();
    await mapLimit(workspaces, LIST_CONCURRENCY, async (ws) => {
      let sessionDirs = [];
      try {
        sessionDirs = await browseDirs(ws.absPath);
      } catch (error) {
        if (error?.status === 404 || error?.status === 40409) {
          confirmedWsNames.add(ws.name);
          return;
        }
        failedWsNames.add(ws.name);
        return;
      }
      confirmedWsNames.add(ws.name);
      for (const s of sessionDirs) {
        if (isSessionDirName(s.name)) {
          nextMap.set(s.name, { absPath: s.absPath, wsName: ws.name });
        }
      }
    });
    // 只有目录列表失败的 workspace 才保留旧缓存项；成功列举的 workspace 以本轮结果为准（已删会话剔除）
    for (const [sid, info] of sessionDirsCache) {
      if (!nextMap.has(sid) && failedWsNames.has(info.wsName)) nextMap.set(sid, info);
    }
    sessionDirsCache = nextMap;
    sessionDiscoveryDirty = failedWsNames.size > 0;
    if (!sessionDiscoveryDirty) lastDiscoveryAt = now();
    return {
      rootConfirmed: true,
      listedWsNames,
      confirmedWsNames,
      failedWsNames: [...failedWsNames],
      workspaceFailures: failedWsNames.size
    };
  }

  async function runScan(runOptions = {}) {
    if (disposed) return null;
    await ensureIndexLoaded();
    const nowMs = now();
    const quick = Boolean(runOptions.quick);

    if (quick && runOptions.reason !== 'turn-end' && !runOptions.queued
      && lastFinishedAt && nowMs - lastFinishedAt < minScanGapMs && runOptions.force !== true) {
      return null;
    }

    const token = getToken();
    if (!token) {
      onState({ status: 'auth', detail: 'no-token' });
      return null;
    }

    onState({ status: 'scanning' });
    try {
      const homeDir = await ensureHomeDir();
      const focusedSid = getFocusedSid();
      const needDiscovery = !quick
        || sessionDiscoveryDirty
        || sessionDirsCache.size === 0
        || (focusedSid && !sessionDirsCache.has(focusedSid))
        || nowMs - lastDiscoveryAt >= HEARTBEAT_INTERVAL_MS;
      const discovery = needDiscovery
        ? await refreshSessionDiscovery(homeDir)
        : {
            rootConfirmed: false,
            listedWsNames: null,
            confirmedWsNames: new Set(),
            failedWsNames: [],
            workspaceFailures: 0
          };

      pruneHotSessions(nowMs);
      const nextFiles = Object.assign(Object.create(null), memoryIndex.files);
      // 根列表成功时：已从根列表消失的 workspace（目录删除/改名）旧 key 一并清理；
      // 仍在根列表但 browse 失败的 workspace 保留全部旧 key；其余确认列表的 workspace 剔除已删会话与移动旧路径
      const failedWsSet = new Set(discovery.failedWsNames);
      for (const key of Object.keys(nextFiles)) {
        if (!discovery.rootConfirmed) continue;
        const slash = key.indexOf('/');
        const wsName = slash > 0 ? key.slice(0, slash) : '';
        if (!discovery.listedWsNames.has(wsName)) {
          delete nextFiles[key];
          continue;
        }
        if (failedWsSet.has(wsName) || !discovery.confirmedWsNames.has(wsName)) continue;
        const parsed = parseWirePath(key);
        const info = parsed ? sessionDirsCache.get(parsed.sessionId) : null;
        if (!info || key !== wirePathOf(info.wsName, parsed.sessionId, parsed.agentName)) {
          delete nextFiles[key];
        }
      }
      const coveredSessions = sessionIndexCoverage(nextFiles);
      const inspectIds = new Set();
      const activeCutoff = nowMs - ACTIVE_FILE_WINDOW_MS;

      for (const [sid] of sessionDirsCache) {
        if (!coveredSessions.has(sid)) {
          inspectIds.add(sid);
          continue;
        }
        if (sid === getFocusedSid() || hotSessions.has(sid)) {
          inspectIds.add(sid);
          continue;
        }
      }
      // 索引里有近期（24h 内）变动的 wire 文件所属会话全部纳入活跃集合
      for (const [key, entry] of Object.entries(nextFiles)) {
        if (Number(entry?.lastModified) < activeCutoff) continue;
        const parsed = parseWirePath(key);
        if (parsed) inspectIds.add(parsed.sessionId);
      }

      if (!quick && coldBatchSize > 0 && sessionDirsCache.size > 0) {
        const allIds = [...sessionDirsCache.keys()].sort();
        let added = 0;
        let steps = 0;
        while (added < coldBatchSize && steps < allIds.length * 2 && steps < 10_000) {
          const sid = allIds[coldCursor % allIds.length];
          coldCursor = (coldCursor + 1) % allIds.length;
          steps += 1;
          if (!inspectIds.has(sid)) {
            inspectIds.add(sid);
            added += 1;
          }
        }
      }

      // 收集候选 wire 路径：活跃/未入索引会话的 agents 目录即时列出，新子代理目录不漏
      const candidates = new Map(); // wirePath -> { key, absPath, isSubagent }
      let agentsBrowseFailures = 0;
      // 仅用成功列出的目录或明确的 404 清理旧桶，临时故障保留原值。
      const listedAgents = new Set();
      const sidList = [...inspectIds];
      await mapLimit(sidList, LIST_CONCURRENCY, async (sid) => {
        const info = sessionDirsCache.get(sid);
        if (!info) return;
        let agents = [];
        try {
          agents = await browseDirs(joinFsPath(info.absPath, 'agents'));
        } catch (error) {
          if (error?.status === 404 || error?.status === 40409) {
            listedAgents.add(sid);
            return;
          }
          agentsBrowseFailures += 1;
          return;
        }
        listedAgents.add(sid);
        for (const agent of agents) {
          const key = wirePathOf(info.wsName, sid, agent.name);
          candidates.set(key, {
            key,
            absPath: joinFsPath(agent.absPath, 'wire.jsonl'),
            isSubagent: isSubagentAgentName(agent.name)
          });
        }
      });

      for (const key of Object.keys(nextFiles)) {
        const parsed = parseWirePath(key);
        if (!parsed || !listedAgents.has(parsed.sessionId)) continue;
        const info = sessionDirsCache.get(parsed.sessionId);
        if (info && key === wirePathOf(info.wsName, parsed.sessionId, parsed.agentName)
            && !candidates.has(key)) delete nextFiles[key];
      }

      const headResults = await mapLimit([...candidates.values()], HEAD_CONCURRENCY, async (cand) => {
        try {
          const meta = await headWire(cand.absPath);
          return { ...cand, ...meta, previous: nextFiles[cand.key] || null, ok: true };
        } catch (error) {
          if (error?.status === 404) return { ...cand, notFound: true, ok: false };
          return { ...cand, previous: nextFiles[cand.key] || null, ok: false };
        }
      });

      let changedFiles = 0;
      let scannedBytes = 0;
      let failures = 0;
      let headFailures = 0;
      let notFoundFiles = 0;
      await mapLimit(headResults, READ_CONCURRENCY, async (item) => {
        if (item.notFound) {
          delete nextFiles[item.key];
          notFoundFiles += 1;
          return;
        }
        // 单文件 HEAD 失败（含 401/403/500/超时）：保留 nextFiles 中已有的 previous 桶与旧 offset，下轮再试
        if (!item.ok) {
          headFailures += 1;
          return;
        }
        const previous = item.previous;
        const unchanged = Boolean(
          previous
          && !previous.failed
          && Number(previous.size) === item.size
          && Number(previous.lastModified) === item.lastModified
          && Number(previous.offset) === item.size
        );
        if (unchanged) return;
        try {
          const fileLike = {
            size: item.size,
            lastModified: item.lastModified,
            slice: (start, end) => ({
              arrayBuffer: () => readRangeBytes(item.absPath, start, end)
            })
          };
          nextFiles[item.key] = await scanFile(fileLike, previous, null, item.isSubagent);
          changedFiles += 1;
          scannedBytes += Math.max(0, item.size - (previous && Number(previous.offset) === previous.size ? Number(previous.offset) : 0));
        } catch {
          // 单文件读取中途失败：不提交部分结果、不推进旧 offset；打 failed 标记确保下轮不被 unchanged 短路
          if (previous) nextFiles[item.key] = { ...previous, failed: true };
          failures += 1;
        }
      });

      const partialDetail = `工作区列表失败${discovery.workspaceFailures}，agents列表失败${agentsBrowseFailures}，HEAD失败${headFailures}，读取失败${failures}`;
      const hasPartialFailure = discovery.workspaceFailures > 0
        || agentsBrowseFailures > 0
        || headFailures > 0
        || failures > 0;
      const nothingIndexed = Object.keys(nextFiles).length === 0;
      if ((discovery.workspaceFailures > 0 && !hasFullBaseline)
        || (nothingIndexed && hasPartialFailure)) {
        onState({
          status: 'degraded',
          detail: partialDetail,
          partial: false,
          workspaceFailures: discovery.workspaceFailures,
          agentsBrowseFailures,
          headFailures,
          failures
        });
        return null;
      }

      const scannedAt = new Date(nowMs).toISOString();
      memoryIndex = { version: INDEX_VERSION, scannedAt, files: nextFiles };
      if (discovery.workspaceFailures === 0) hasFullBaseline = true;
      const daily = combineFileDaily(nextFiles);
      const hourly = combineFileHourly(nextFiles);
      const sessions = summarizeSessions(nextFiles);
      if (!lastConfigAt || nowMs - lastConfigAt >= CONFIG_REFRESH_MS) {
        secondaryModel = await readSecondaryModel(homeDir);
        lastConfigAt = nowMs;
      }

      lastFinishedAt = now();
      const savedSnapshot = { ...memoryIndex, files: nextFiles };
      persistChain = persistChain.then(() => saveIndex(savedSnapshot)).catch(() => {});
      onResult({
        daily,
        hourly,
        sessions,
        secondaryModel,
        scannedAt,
        fileCount: Object.keys(nextFiles).length,
        changedFiles,
        scannedBytes,
        notFoundFiles
      });
      onState(hasPartialFailure
        ? {
            status: 'degraded',
            detail: partialDetail,
            partial: true,
            workspaceFailures: discovery.workspaceFailures,
            agentsBrowseFailures,
            headFailures,
            failures
          }
        : {
            status: 'ok',
            detail: `${changedFiles}/${candidates.size}`,
            partial: false
          });
      return { daily, hourly, sessions, changedFiles };
    } catch (error) {
      onState({
        status: error?.authFailure ? 'auth' : 'error',
        detail: error?.message || String(error || '')
      });
      return null;
    }
  }

  function trigger(runOptions = {}) {
    if (disposed) return Promise.resolve(null);
    if (running) {
      // 心跳自身周期会再来，运行中不排队；轮末/聚焦/手动刷新合并成一次补跑并保留 force/quick 意图
      if (runOptions.reason !== 'heartbeat') {
        rerunQueued = true;
        rerunOptions = rerunOptions
          ? {
              ...rerunOptions,
              ...runOptions,
              quick: Boolean(rerunOptions.quick && runOptions.quick),
              force: Boolean(rerunOptions.force || runOptions.force)
            }
          : { ...runOptions };
      }
      return running;
    }
    running = runScan(runOptions).finally(() => {
      running = null;
      if (rerunQueued && !disposed) {
        const nextOptions = rerunOptions || {};
        rerunQueued = false;
        rerunOptions = null;
        void trigger({ ...nextOptions, queued: true });
      }
    });
    return running;
  }

  return {
    start() {
      void trigger({ reason: 'initial' });
    },
    heartbeat({ force = false } = {}) {
      if (!force && isHidden()) return Promise.resolve(null);
      return trigger({ reason: 'heartbeat', force });
    },
    scheduleAfterTurn() {
      if (disposed) return;
      if (turnTimer) clearTimeout(turnTimer);
      turnTimer = setTimeout(() => {
        turnTimer = null;
        if (isHidden()) return;
        void trigger({ quick: true, reason: 'turn-end' });
      }, turnDelayMs);
      turnTimer.unref?.();
    },
    noteSessionActivity(sid) {
      if (typeof sid !== 'string' || !sid) return;
      hotSessions.set(sid, now());
    },
    requestFocusRefresh(sid) {
      this.noteSessionActivity(sid);
      if (disposed) return;
      if (focusTimer) return;
      focusTimer = setTimeout(() => {
        focusTimer = null;
        if (isHidden()) return;
        void trigger({ quick: true, reason: 'focus' });
      }, Math.min(1_000, turnDelayMs));
      focusTimer.unref?.();
    },
    refreshNow({ quick = true } = {}) {
      return trigger({ quick, force: true, reason: 'manual' });
    },
    dispose() {
      disposed = true;
      if (turnTimer) clearTimeout(turnTimer);
      if (focusTimer) clearTimeout(focusTimer);
      turnTimer = null;
      focusTimer = null;
    }
  };
}

export const USAGE_SCANNER_HEARTBEAT_MS = HEARTBEAT_INTERVAL_MS;
