import { REFRESH, visibleInterval } from '../refresh.js';
/**
 * 注入模式的直连数据源（桌面补丁 loader 注入桌面端页面时启用）
 *
 * 页面直接走 kap-server 的 REST/WS，会话焦点直接读 location.pathname。
 * 全部数据翻译成 { v: 1, type, ... } 消息经 __kcm.push 进入渲染层
 * （队列与分发见 bridge.js）。
 *
 * 桌面端 1.0.2 起页面从 app://renderer 加载（早期版本直接加载 kap-server 源），
 * 所以 kap 源不能写死相对路径：loader 注入时写入 window.__kcmKapOrigin
 * （http://127.0.0.1:<port>，kap 端口每次启动随机，注入器探测后动态下发），
 * 读不到时回退相对路径（同源旧版）。跨源 fetch/WS 已实测不受 CORS 限制。
 *
 * 落盘快照只有 usageDaily（wire.jsonl 扫描在安装器侧预填成文件），由 loader
 * 加载后推进 push 管道（与本文件无冲突：都只进 push）。
 */

import { createKapContext } from './kap.js';
import { refreshDailyChart } from './bridge.js';
import { createIncrementalUsageScanner } from './incremental-usage.js';
import { createProtocol3Transcript, serverProtocolVersion, transcriptEvents } from '../transcript.js';

export { normalizeKapOrigin } from './kap.js';
import { panel, quotaPollingWanted } from '../content/panel-state.js';
import { classifyClientProvider } from '../providers.js';

// 活跃度模型：与 KapClient 同口径——证据事件 20s 无更新判空闲
const ACTIVITY_TTL_MS = 20_000;
const QUOTA_INTERVAL_MS = REFRESH.slow;
const FOCUS_POLL_MS = REFRESH.fallback;
const PROTOCOL_PROBE_MS = 500;
const PROTOCOL_WATCHDOG_MS = 10_000;

const EVIDENCE_TYPES = new Set([
  'turn.started', 'turn.step.started', 'turn.step.completed',
  'thinking.delta', 'assistant.delta', 'tool.progress',
  'tool.call.started', 'tool.result'
]);

// 路由里的会话 ID 只允许安全字符集（字母数字、_、- 及内部点号），拒绝斜杠、
// 问号、反斜杠、百分号与 . / .. 点段，防止拼入 REST 路径时路径穿越或查询串注入
const ROUTE_SESSION_ID_RE = /^(?!\.+$)[A-Za-z0-9._-]+$/;

export function parseRouteSessionId(pathname) {
  const raw = String(pathname || '').match(/\/sessions\/([^/?#]+)/)?.[1] || '';
  if (!raw) return '';
  let sid;
  try {
    sid = decodeURIComponent(raw);
  } catch {
    return '';
  }
  return ROUTE_SESSION_ID_RE.test(sid) ? sid : '';
}

export function startDirectMode() {
  const { kapOrigin, fetchJson } = createKapContext();
  const push = (msg) => {
    try {
      globalThis.__kcm?.push(msg);
    } catch (error) {
      // 面板装配前丢弃，bridge 就绪后由下一轮周期数据补上
    }
  };

  // 诊断状态（loader 的状态行展示）：改一次记一次，只在数据未到位时可见
  function debug(state) {
    try {
      globalThis.__kcmDebug = { ...globalThis.__kcmDebug, ...state };
    } catch (error) {
      // 忽略
    }
  }
  debug({ kapOrigin: kapOrigin() || '未知', focusedSid: '', wsState: 'init' });

  /* ---------- 额度：60s 轮询 REST ---------- */

  // kap 源未知时走相对路径：桌面端 app:// 处理器会把 /api/* 代理到 kap-server
  // （实测额度轮询相对路径可用）；WS 不行（ws://renderer 不是有效主机），
  // 所以事件流必须等源解析出来才连。
  let quotaPending = false;
  async function pollQuota() {
    if (quotaPending || document.hidden || !quotaPollingWanted()) return;
    quotaPending = true;
    try {
      const body = await fetchJson('/api/v1/oauth/usage');
      const quota = body?.data?.quota;
      const usages = quota?.usages;
      if (usages) {
        const msg = { v: 1, type: 'quota', quota: usages };
        if (quota.extraUsage !== undefined) msg.extraUsage = quota.extraUsage;
        push(msg);
      }
    } catch (error) {
      // 实例暂不可达或超时：下轮重试
    } finally {
      quotaPending = false;
    }
  }
  pollQuota();

  /* ---------- 外部账户：直连客户端自己配的 provider ---------- */
  // 账户来源就是客户端自己的 provider 配置（~/.kimi-code/config.toml），
  // 面板不再维护账户清单、也不落任何 key：
  //   GET /api/v1/providers         列出 provider（只给 has_api_key，不给 key）
  //   GET /api/v1/providers/<id>    单读会带上 api_key（客户端为本地编辑表单预填）
  // 拿到 key 后直接打厂商的余额端点，key 只在本函数内用一次：不进日志、
  // 不进诊断状态（__kcmDebug）、不写任何存储。抓不到的供应商（厂商没开放
  // 余额接口 / 我们还没适配 / 没配 key）按「未适配」上报，由面板放进编辑清单。
  const EXTERNAL_INTERVAL_MS = 60_000;
  const EXTERNAL_BACKOFF_MAX_MS = 5 * 60_000;

  async function fetchClientProviders() {
    const body = await fetchJson('/api/v1/providers');
    const items = body?.data?.items;
    return Array.isArray(items) ? items : [];
  }

  async function fetchProviderKey(id) {
    const body = await fetchJson(`/api/v1/providers/${encodeURIComponent(id)}`);
    const key = body?.data?.api_key;
    return typeof key === 'string' ? key : '';
  }

  let externalDelay = EXTERNAL_INTERVAL_MS;

  // 每家最近一次成功抓到的数值：接口失败时沿用旧数字而不是显示「获取失败」——
  // 余额变化慢，旧的真数字比空白有用；失败原因进悬停，下一轮成功自动回到新值。
  // 渲染层靠 fetchedAt 区分「沿用旧值」与「从未成功」。
  const lastGood = new Map();

  async function pollExternal() {
    // 模块被收起时不抓（与额度轮询同策略：看不见就不打扰）
    if (document.hidden || panel.widgetConfig.modules.external?.show === 'hidden') {
      setTimeout(pollExternal, EXTERNAL_INTERVAL_MS);
      return;
    }
    const providers = [];
    const unsupported = [];
    try {
      for (const item of await fetchClientProviders()) {
        const id = typeof item?.id === 'string' ? item.id : '';
        const info = classifyClientProvider(item);
        // 托管账号的额度在面板顶部（5h/本月）显示，外部账户里不重复列
        if (info.kind === 'managed') continue;
        if (info.kind === 'unsupported') {
          unsupported.push({ id, host: info.host, reason: info.reason });
          continue;
        }
        if (item.has_api_key === false) {
          unsupported.push({ id, host: info.host, reason: '未配置 API key' });
          continue;
        }
        const key = await fetchProviderKey(id);
        if (!key) {
          unsupported.push({ id, host: info.host, reason: '读不到 API key' });
          continue;
        }
        const keyTail = key.slice(-4);
        const base = { id: `ext-${info.adapterId}-${keyTail}`, provider: info.adapterId, name: id, keyTail };
        try {
          const entry = { ...base, ...(await info.adapter.fetch(key)), error: '', fetchedAt: Date.now() };
          lastGood.set(base.id, entry);
          providers.push(entry);
        } catch (error) {
          const message = error?.message || String(error);
          const prev = lastGood.get(base.id);
          providers.push(prev ? { ...prev, error: message } : { ...base, error: message });
        }
      }
      push({
        v: 1, type: 'external', providers, unsupported,
        fetchedAt: new Date().toISOString()
      });
      externalDelay = EXTERNAL_INTERVAL_MS;
    } catch (error) {
      // 读不到客户端 provider 列表：退避重试（旧数据继续显示，不清空）
      debug({ externalState: `读取失败(${error?.message || error})` });
      externalDelay = Math.min(EXTERNAL_BACKOFF_MAX_MS, externalDelay * 2);
    }
    setTimeout(pollExternal, externalDelay);
  }

  setTimeout(pollExternal, 5_000);

  /* ---------- 会话焦点：读 SPA 路由（注入版独有，精确跟随） ---------- */

  let focusedSid = '';
  let usageScanner = null;
  let lastStatus = '';

  // 订阅游标：本页对每个会话已消费到的事件序号。重连/切回同一会话时带上它，
  // 服务端只补发漏掉的那段；游标为 0（本页还没订阅过该会话）时服务端会把整段
  // 历史重放一遍——那批事件全部标记为「历史重放」，由 bridge 丢弃不进计数器
  // （数字已由本地汇总/同页缓存做底）。与扩展侧 websocket-session.js 同策略。
  let focusedSeq = 0;
  let awaitingAck = false;
  let initialHistoryReplay = false;
  const cursorBySid = new Map();

  // WS 连接状态：声明必须先于 pollFocus 的首次调用——曾经因 TDZ（pollFocus
  // 同步执行时读到尚未初始化的 ws）抛错，把 startDirectMode 后半段全部炸死
  let ws = null;
  let retry = 0;
  let protocolVersion = 0;
  let subscriptionId = '';
  let protocol3Transcript = createProtocol3Transcript();
  const protocol3Pending = new Map();
  let protocol3RequestSeq = 0;
  let protocolProbeTimer = null;
  let protocolWatchdog = null;

  function currentSidFromLocation() {
    return parseRouteSessionId(location.pathname);
  }

  let focusGeneration = 0;
  async function applyFocus(sid) {
    const generation = ++focusGeneration;
    focusedSid = sid;
    usageScanner?.requestFocusRefresh(sid);
    protocol3Transcript = createProtocol3Transcript();
    debug({ focusedSid: sid, kapOrigin: kapOrigin() || '未知' });
    push({ v: 1, type: 'session', sid });
    let snapshot;
    try {
      const body = await fetchJson(`/api/v1/sessions/${encodeURIComponent(sid)}`);
      const data = body?.data;
      if (data && typeof data === 'object') {
        snapshot = {
          usage: data.usage,
          busy: Boolean(data.busy || data.main_turn_active),
          updatedAt: data.updated_at
        };
      }
    } catch (error) {
      // 快照失败不阻塞切换：面板从同页缓存与 WS 事件重建
    }
    if (generation !== focusGeneration || focusedSid !== sid) return;
    push({ v: 1, type: 'session', sid, snapshot });
  }

  function pollFocus() {
    const sid = currentSidFromLocation();
    // 离开会话页（主页/设置等）：清掉焦点，回到同一个会话时会重新取一次快照。
    // 不清的话 sid === focusedSid 会让那次切换被跳过（面板停在离开前的状态）
    if (!sid) {
      focusGeneration += 1;
      if (focusedSid) {
        cursorBySid.set(focusedSid, focusedSeq);
        focusedSid = '';
        focusedSeq = 0;
        debug({ focusedSid: '' });
      }
      return;
    }
    if (sid === focusedSid) return;
    // 换会话：存下旧会话的水位，新会话按已记录的水位续订（没有就是 0 → 会重放历史）
    if (focusedSid) cursorBySid.set(focusedSid, focusedSeq);
    focusedSeq = cursorBySid.get(sid) || 0;
    applyFocus(sid);
    wsSubscribe([sid]);
  }
  // 长期统计：页内直接经 kap fs 接口增量扫 wire.jsonl（daily 与 hourly 同源）。
  // 刷新节奏与额度统一为同一个 60s 主心跳；一轮主代理结束后 2s 去抖补扫一次；
  // 静态 usage-daily.js 在增量首次出结果前兜底，扫描全局 auth 或连续无产出异常回退时重新接管（bridge 内切换）。
  usageScanner = createIncrementalUsageScanner({
    kapOrigin,
    getFocusedSid: () => focusedSid,
    onResult: (result) => {
      push({
        v: 1,
        type: 'usageDaily',
        source: 'incremental',
        daily: result.daily,
        hourly: result.hourly,
        sessions: result.sessions,
        secondaryModel: result.secondaryModel,
        connected: true
      });
    },
    onState: (state) => {
      const label = state.status === 'ok'
        ? `增量正常(${state.detail})`
        : state.status === 'scanning'
          ? '增量扫描中'
          : state.status === 'auth'
            ? '增量待授权'
            : `增量重试(${String(state.detail || '').slice(0, 24)})`;
      debug({ usageScan: label });
      push({
        v: 1,
        type: 'usageScannerState',
        status: state.status,
        detail: state.detail || '',
        partial: state.partial === true
      });
    }
  });
  usageScanner.start();

  // 统一的 60s 慢数据心跳：额度与本地增量统计同一拍触发，顺带在整点后滚动 24h 窗口
  visibleInterval(() => {
    pollQuota();
    void usageScanner.heartbeat();
    if (!document.hidden) refreshDailyChart();
  }, QUOTA_INTERVAL_MS);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshDailyChart();
      pollFocus();
      usageScanner.requestFocusRefresh(focusedSid);
    }
  });

  pollFocus();
  visibleInterval(pollFocus, globalThis.navigation ? FOCUS_POLL_MS : REFRESH.clock);
  globalThis.addEventListener?.('popstate', pollFocus);
  globalThis.navigation?.addEventListener('currententrychange', pollFocus);

  /* ---------- 整体状态：活跃度模型（详见 KapClient 同口径注释） ---------- */

  let idleTimer;
  function noteActivity() {
    setStatus('working');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (lastStatus === 'working') setStatus('idle');
    }, ACTIVITY_TTL_MS);
  }

  function setStatus(status) {
    if (status === lastStatus) return;
    lastStatus = status;
    push({ v: 1, type: 'status', status });
  }



  /* ---------- WS：事件流（协议与 KapClient/参考项目一致） ---------- */
  // （ws/retry/protocolVersion 已在焦点段声明，先于 pollFocus 首次调用——TDZ 防回归见上）
  function clearProtocolTimers() {
    if (protocolProbeTimer) clearTimeout(protocolProbeTimer);
    if (protocolWatchdog) clearTimeout(protocolWatchdog);
    protocolProbeTimer = null;
    protocolWatchdog = null;
  }

  function subscribeProtocol3() {
    if ((protocolVersion !== 0 && protocolVersion !== 3) || !focusedSid || ws?.readyState !== 1) return;
    const requestId = `kcm-v3-${Date.now()}-${++protocol3RequestSeq}`;
    protocol3Pending.set(requestId, focusedSid);
    awaitingAck = true;
    ws.send(JSON.stringify({
      type: 'subscribe',
      request_id: requestId,
      session_id: focusedSid,
      agent_ids: protocol3Transcript.subscribedAgentIds(),
      debug_context: true
    }));
  }

  function scheduleProtocol3Probe() {
    if (protocolVersion !== 0 || protocolProbeTimer || !focusedSid || ws?.readyState !== 1) return;
    protocolProbeTimer = setTimeout(() => {
      protocolProbeTimer = null;
      subscribeProtocol3();
    }, PROTOCOL_PROBE_MS);
  }

  function wsSubscribe(ids) {
    if (protocolVersion === 3) {
      subscribeProtocol3();
      return;
    }
    if (!protocolVersion) {
      scheduleProtocol3Probe();
      return;
    }
    if (!ids.length || !ws || ws.readyState !== 1) return;
    awaitingAck = true;
    initialHistoryReplay = false;
    const id = `s${Date.now()}`;
    if (protocolVersion >= 2) {
      subscriptionId = id;
      ws.send(JSON.stringify({
        type: 'subscribe_v2',
        id,
        payload: { session_id: ids[0], transcript: { '*': 'block' } }
      }));
      return;
    }
    subscriptionId = '';
    initialHistoryReplay = focusedSeq === 0;
    ws.send(JSON.stringify({ type: 'subscribe', id, payload: { session_ids: ids } }));
  }

  function connect() {
    // WS 无法走相对路径（ws://renderer 不是有效主机），必须等 kap 源解析出来。
    // 源未知时短周期重查（loader 各级来源可能在页面加载后才就绪），不走指数退避。
    const base = kapOrigin();
    if (!base) {
      debug({ wsState: '等kap源', kapOrigin: '未知' });
      setTimeout(connect, 5_000);
      return;
    }
    const url = `${base.replace(/^http/, 'ws')}/api/v1/ws?client_id=kcm-injected`;
    clearProtocolTimers();
    protocol3Pending.clear();
    protocolVersion = 0;
    subscriptionId = '';
    awaitingAck = false;
    initialHistoryReplay = false;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      scheduleReconnect();
      return;
    }
    debug({ wsState: 'connecting', wsUrl: base });
    ws.onopen = () => {
      debug({ wsState: 'open' });
      protocolWatchdog = setTimeout(() => {
        if (protocolVersion === 0) {
          debug({ wsState: 'handshake-timeout' });
          try { ws?.close(); } catch (error) { /* 忽略 */ }
        }
      }, PROTOCOL_WATCHDOG_MS);
      scheduleProtocol3Probe();
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (error) { return; }
      handleServer(m);
    };
    ws.onclose = () => {
      clearProtocolTimers();
      protocol3Pending.clear();
      protocolVersion = 0;
      subscriptionId = '';
      awaitingAck = false;
      ws = null;
      debug({ wsState: `closed(r${retry})` });
      scheduleReconnect();
    };
    ws.onerror = () => { try { ws?.close(); } catch (error) { /* 忽略 */ } };
  }

  function scheduleReconnect() {
    const delay = Math.min(30_000, 1_000 * 2 ** retry);
    retry += 1;
    setTimeout(connect, delay);
  }

  function forwardEvent(m, replayingHistory = false) {
    if ((protocolVersion === 3 || !awaitingAck) && !replayingHistory
      && (EVIDENCE_TYPES.has(m.type)
        || (m.type === 'agent.status.updated' && m.payload?.phase))) {
      noteActivity();
    }
    const replayHistory = replayingHistory || (protocolVersion !== 3 && initialHistoryReplay);
    const seq = Number(m.seq);
    if (Number.isFinite(seq) && m.volatile !== true) {
      focusedSeq = Math.max(focusedSeq, seq);
    }
    const replay = replayingHistory || (protocolVersion !== 3 && awaitingAck);
    const turnAgent = m.agent_id || m.payload?.agent_id || 'main';
    if (!replay && (m.type === 'turn.ended' || m.type === 'turn.completed') && turnAgent === 'main') {
      usageScanner?.scheduleAfterTurn();
    }
    push({
      v: 1,
      type: 'event',
      event: replay
        ? { ...m, kcmReplay: true, kcmReplayHistory: replayHistory }
        : m
    });
  }

  function handleServer(m) {
    const eventSid = m.session_id || m.payload?.session_id;
    if (eventSid) usageScanner?.noteSessionActivity(eventSid);
    if (eventSid && eventSid !== focusedSid) return;
    if (m.type === 'server_hello') {
      clearProtocolTimers();
      protocol3Pending.clear();
      retry = 0;
      protocolVersion = serverProtocolVersion(m);
      debug({ wsProtocol: protocolVersion });
      if (protocolVersion >= 2) {
        awaitingAck = false;
        ws?.send(JSON.stringify({
          type: 'client_hello',
          id: 'h1',
          payload: { client_id: 'kcm-injected' }
        }));
        if (focusedSid) wsSubscribe([focusedSid]);
        return;
      }
      awaitingAck = true;
      initialHistoryReplay = focusedSeq === 0;
      ws?.send(JSON.stringify({
        type: 'client_hello',
        id: 'h1',
        payload: {
          client_id: 'kcm-injected',
          subscriptions: focusedSid ? [focusedSid] : [],
          cursors: focusedSid ? { [focusedSid]: { seq: focusedSeq } } : {}
        }
      }));
      return;
    }
    if (m.type === 'response' && protocol3Pending.has(m.request_id)) {
      const subscribedSid = protocol3Pending.get(m.request_id);
      clearProtocolTimers();
      protocol3Pending.delete(m.request_id);
      if (m.code !== 0) {
        awaitingAck = false;
        initialHistoryReplay = false;
        debug({ wsSubscription: `error(${m.code})` });
        try { ws?.close(); } catch (error) { /* onclose 负责重连 */ }
        return;
      }
      protocolVersion = 3;
      retry = 0;
      awaitingAck = false;
      debug({ wsProtocol: 3, wsSubscription: 'ok' });
      if (subscribedSid !== focusedSid) subscribeProtocol3();
      return;
    }
    if (m.type === 'ping') {
      ws?.send(JSON.stringify(protocolVersion === 3
        ? { type: 'pong' }
        : { type: 'pong', payload: { nonce: m.payload?.nonce } }));
      return;
    }
    if (protocolVersion >= 2 && m.type === 'ack' && m.id === 'h1') return;
    if (protocolVersion >= 2 && m.type === 'ack' && subscriptionId && m.id !== subscriptionId) return;
    if (m.type === 'ack' || m.type === 'resync_required') {
      awaitingAck = false;
      initialHistoryReplay = false;
      if (protocolVersion >= 2) {
        debug({ wsSubscription: m.code === 0 ? 'ok' : `error(${m.code})` });
        if (m.code !== 0) {
          try { ws?.close(); } catch (error) { /* onclose 负责重连 */ }
        }
        return;
      }
      cursorBySid.set(focusedSid, focusedSeq);
      const resync = m.payload?.resync_required || m.payload?.session_ids || [];
      if (resync.length) wsSubscribe(resync);
      return;
    }
    if (protocolVersion === 3) {
      const previousAgentCount = protocol3Transcript.subscribedAgentIds().length;
      const events = protocol3Transcript.events(m);
      if (protocol3Transcript.subscribedAgentIds().length !== previousAgentCount) {
        subscribeProtocol3();
      }
      if (events.length) debug({ lastEventType: m.type, lastEventCount: events.length });
      for (const event of events) forwardEvent(event, m.type === 'turns');
      return;
    }
    if (protocolVersion >= 2) {
      const events = transcriptEvents(m);
      if (events.length) debug({ lastEventType: m.type, lastEventCount: events.length });
      for (const event of events) forwardEvent(event, m.type === 'transcript.reset');
      return;
    }
    forwardEvent(m);
  }

  connect();
}
