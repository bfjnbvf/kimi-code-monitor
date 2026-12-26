/* 面板补丁 loader：由桌面端 desktop-dist/index.html 末尾的
   <script src="/kcm/loader.js?v=N"> 引入（N 为载荷内容哈希，
   Electron 子资源缓存不发校验头，只能靠查询参数穿透）。
   职责：kap 源解析 / 资产映射 / 挂载点 / 落盘快照数据桥（usage-daily、wallet）。
   usage-daily.js 里既带按天/按小时统计，也带按会话（代理 × 模型）汇总——
   后者是切会话时本地恢复的底数。
   数据由 panel-app.js 的直连模式（direct.js）连 kap-server。 */
(() => {
  if (window.__kcmInjected) return;
  window.__kcmInjected = true;

  // 自身版本号：改版只改 index.html 里的 ?v=N，子资源全跟着它走
  let V = '0';
  try {
    V = new URL(document.currentScript.src).searchParams.get('v') || '0';
  } catch (e) { /* 保底 */ }

  // kap 源三级获取：
  // ① URL 的 kimi_origin 参数——桌面端主进程每次加载页面时拼入（最权威，
  //    重启换端口自动跟随）；
  // ② 桌面端 SPA 自己的 sessionStorage['kimi-desktop-server-origin']——
  //    Cmd+R 重载后 URL 不再带参数，但 SPA 的会话存储里就是它定位 kap 用的源；
  // ③ localStorage 缓存——跨客户端重启（重启后 ① 会带新值覆盖）。
  // direct.js 另有 performance 资源记录的第四级兜底。
  function loopbackOrigin(value) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol)) return '';
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return '';
      if (!url.port || url.username || url.password) return '';
      return url.origin;
    } catch { return ''; }
  }
  try {
    const urlOrigin = loopbackOrigin(new URLSearchParams(location.search).get('kimi_origin'));
    if (urlOrigin) {
      window.__kcmKapOrigin = urlOrigin;
      try { localStorage.setItem('kcm.kapOrigin', urlOrigin); } catch (e) { /* 忽略 */ }
    }
    window.__kcmKapOrigin = loopbackOrigin(window.__kcmKapOrigin);
    if (!window.__kcmKapOrigin) {
      const spa = loopbackOrigin(sessionStorage.getItem('kimi-desktop-server-origin'));
      if (spa) window.__kcmKapOrigin = spa;
    }
    if (!window.__kcmKapOrigin) {
      const cached = loopbackOrigin(localStorage.getItem('kcm.kapOrigin'));
      if (cached) window.__kcmKapOrigin = cached;
    }
  } catch (e) { /* 忽略，走兜底 */ }

  // 落盘快照：usage-daily.js（安装器 wire.jsonl 全量扫描）/ wallet.js 两个
  // 文件由安装器与技能写入，都用 script 标签加载——与 loader 自身同一通路，
  // 不受页面 CSP 对 fetch 的限制。统计先探测小版本文件，版本变化才加载完整数据。
  // 文件缺席（全新环境未预填）属正常：面板从安装时刻开始积累。
  //
  // 诊断状态写全局：面板的状态文案 ticker（status-copy.js）从这里取
  // fileState / kapKnown 归并等级；六段技术串仍由下方状态行展示
  let usageFileState = '载入中';
  let usageLoadedOnce = false;
  const publishDiag = () => {
    try {
      window.__kcmDebug = {
        ...window.__kcmDebug,
        fileState: usageFileState,
        kapKnown: Boolean(window.__kcmKapOrigin)
      };
    } catch (e) { /* 忽略 */ }
  };

  // 轮询：连续失败按指数退避（上限 5 分钟）。文件长期缺席时不必每 30s
  // 往控制台刷一条 404；一旦加载成功立即回到基础节奏。
  const POLL_BACKOFF_MAX_MS = 5 * 60_000;
  const startPolling = ({ src, versionSrc = '', read, readVersion = () => '', baseMs, onState = () => {}, onPayload, shouldPoll = () => true }) => {
    let lastText = '';
    let lastVersion = '';
    let versioned = Boolean(versionSrc);
    let delay = baseMs;
    let timer = null;

    const arm = (ms) => {
      if (timer) clearTimeout(timer);
      if (document.hidden) return;
      const petOff = src === '/kcm/pet/config.js' && window.__kcmPetConfig?.enabled === false;
      timer = setTimeout(check, petOff ? Math.max(60_000, ms) : ms);
    };
    function load(force = false, version = '') {
      if (timer) { clearTimeout(timer); timer = null; }
      const s = document.createElement('script');
      s.src = src + '?t=' + Date.now();
      s.onload = () => {
        s.remove();
        delay = baseMs;
        const j = read();
        if (!j || typeof j !== 'object') {
          onState('missing');
          arm(baseMs);
          return;
        }
        const forceLoaded = onState('loaded') === true;
        // 桥未就绪时不消费内容：去重标记只在推送真正送达后才更新。
        if (!window.__kcm) { arm(baseMs); return; }
        if (versioned) {
          if (!force && version && version === lastVersion) { arm(baseMs); return; }
          if (version) lastVersion = version;
        } else {
          const text = JSON.stringify(j);
          if (!force && !forceLoaded && text === lastText) { arm(baseMs); return; }
          lastText = text;
        }
        onPayload(j);
        arm(baseMs);
      };
      s.onerror = () => {
        s.remove();
        onState('error');
        arm(delay);
        delay = Math.min(POLL_BACKOFF_MAX_MS, delay * 2);
      };
      document.head.appendChild(s);
    }
    function check() {
      if (document.hidden) return;
      if (!shouldPoll()) { arm(baseMs); return; }
      if (!versioned) { load(); return; }
      const probe = document.createElement('script');
      probe.src = versionSrc + '?t=' + Date.now();
      probe.onload = () => {
        probe.remove();
        const version = String(readVersion() || '');
        if (!version) { versioned = false; load(); return; }
        onState('loaded');
        if (version === lastVersion) { arm(baseMs); return; }
        load(false, version);
      };
      probe.onerror = () => {
        probe.remove();
        versioned = false;
        load();
      };
      document.head.appendChild(probe);
    }
    document.addEventListener?.('visibilitychange', () => {
      if (document.hidden) clearTimeout(timer);
      else check();
    });
    check();
    return { push: () => load(true, versioned ? String(readVersion() || '') : '') };
  };

  const usagePoller = startPolling({
    src: '/kcm/usage-daily.js',
    versionSrc: '/kcm/usage-daily-version.js',
    baseMs: 60_000,
    shouldPoll: () => window.__kcmUsageScannerActive !== true,
    read: () => window.__kcmUsageDaily,
    readVersion: () => window.__kcmUsageDailyVersion,
    onState: (state) => {
      if (state === 'loaded') {
        usageLoadedOnce = true;
        usageFileState = '已载入';
        return;
      }
      if (state === 'missing') {
        usageFileState = '无历史';
        return;
      }
      // 首次加载失败按「无历史」处理：全新环境安装器不落 usage-daily.js 属正常，
      // 而 onerror 分辨不出「文件不存在」与「文件在但读不了」——只能按是否
      // 成功过判断。文件确实读过一次之后再失败，才是真的异常
      // （状态字典：无历史＝文件缺席；加载失败＝文件在但读不了 → 重装）
      usageFileState = usageLoadedOnce ? '加载失败' : '无历史';
    },
    onPayload: (j) => window.__kcm.push({
      v: 1, type: 'usageDaily',
      daily: j.daily, hourly: j.hourly, sessions: j.sessions,
      secondaryModel: j.secondaryModel, connected: true
    })
  });
  // 面板装配完成信号（panel-app bootstrap 派发）：补推一次，消掉首轮时序差
  window.addEventListener('kcm:panel-ready', () => usagePoller.push(), { once: true });

  // 外部账户不走文件：direct.js 每 60 秒直连客户端自己的 provider 配置与厂商
  // 余额接口，结果直接从 push 管道进来（这一层不需要任何落盘快照）。

  // 加油包余额快照（fetch-wallet.mjs 产出）：以 quota 消息的 wallet 字段
  // 送达（handleQuota 里 limit5h/monthTotal 可缺席，只更新余额位）。
  // fetchedAt 一并带上：bridge 据此判断「用户刚跑过刷新余额」——kap 活数据
  // （direct.js 的 extraUsage，本机实测恒 null）未到位时它兜底，到位后只有
  // 更新的快照才生效。手动刷新小图标走 __kcmRefreshWallet：立刻重读一次文件
  // （文件没变就是同值，不算错；变了立刻生效——技能刷过快照就是这条路）
  const walletPoller = startPolling({
    src: '/kcm/wallet.js',
    baseMs: 60_000,
    read: () => window.__kcmWallet,
    onPayload: (j) => window.__kcm.push({ v: 1, type: 'quota', quota: { wallet: j.wallet }, walletFetchedAt: j.fetchedAt })
  });
  window.__kcmRefreshWallet = () => walletPoller.push();

  // 桌面宠物由 Skill 管理：长期素材库在用户目录，这里只轮询 Skill 发布到
  // 载荷目录的当前配置；只有 enabled 后宠物播放器才会加载 active.webp。
  // 曾经成功加载的配置若随后连续读取失败 ≥3 次，推送一次关闭配置避免残留幽灵宠物，
  // 直到下次 loaded 恢复后再重新武装。
  const petPoller = startPolling({
    src: '/kcm/pet/config.js',
    baseMs: 10_000,
    read: () => window.__kcmPetConfig,
    onState: (() => {
      let loadedOnce = false;
      let errorCount = 0;
      let fallbackPushed = false;
      return (state) => {
        if (state === 'loaded') {
          // 兜底关闭后即使原配置内容未变（text 命中 lastText），也必须强制再推一次恢复配置
          const recovered = fallbackPushed;
          loadedOnce = true;
          errorCount = 0;
          fallbackPushed = false;
          return recovered;
        }
        if (state !== 'error' || !loadedOnce) return;
        errorCount += 1;
        if (errorCount >= 3 && !fallbackPushed && window.__kcm) {
          fallbackPushed = true;
          window.__kcm.push({
            v: 1, type: 'petConfig',
            config: { enabled: false, activeId: '', scale: 100, revision: Date.now(), assetExt: 'webp' }
          });
        }
      };
    })(),
    onPayload: (config) => window.__kcm.push({ v: 1, type: 'petConfig', config })
  });
  window.addEventListener('kcm:panel-ready', () => petPoller.push(), { once: true });

  // 面板资源同目录直链（shims.resolveResourcePath 优先命中这个映射）
  window.__kcmAssets = {
    'rive/rive.wasm': '/kcm/rive/rive.wasm?v=' + V,
    'rive/kimi_avatar_web-PnsTWI-X.riv': '/kcm/rive/kimi_avatar_web-PnsTWI-X.riv?v=' + V,
    'rive/kimi_avatar_default-srYjF2HV.riv': '/kcm/rive/kimi_avatar_default-srYjF2HV.riv?v=' + V
  };

  // 挂载点与 kimi-code-monitor 扩展一致：aside.side > .col 里 side-footer 之前
  let panelHost = null;
  window.__kcmMountInto = (host) => {
    panelHost = host;
    const col = document.querySelector('aside.side > .col');
    if (!col) return false;
    const footer = col.querySelector('.side-footer');
    footer ? col.insertBefore(host, footer) : col.appendChild(host);
    return true;
  };

  // 看门狗：SPA 重绘把面板卸载时挂回；顺带刷新锁位上的诊断状态行
  // （只在数据未到位、锁可见时展示；各环节状态来自 loader 与 direct.js 的 __kcmDebug）
  let watchdogStarted = false;
  const startWatchdog = () => {
    if (watchdogStarted) return;
    watchdogStarted = true;
    let lastStatusElement = null;
    let lastStatusText = '';
    setInterval(() => {
      if (document.hidden) return;
      window.__kcmSyncLocale?.();
      const host = panelHost || document.getElementById('ksb-panel-host');
      if (host && !host.isConnected) window.__kcmMountInto(host);
      publishDiag();
      const status = document.getElementById('kcm-data-status');
      if (status) {
        const d = window.__kcmDebug || {};
        const path = location.pathname && location.pathname !== '/'
          ? (location.pathname.length > 22 ? location.pathname.slice(0, 22) + '…' : location.pathname)
          : '/';
        const text = [
          '路径 ' + path,
          'kap ' + (window.__kcmKapOrigin ? '已知' : '未知'),
          '数据 ' + usageFileState,
          'WS ' + (d.wsState || '?'),
          '焦点 ' + (d.focusedSid ? String(d.focusedSid).slice(0, 8) : '无'),
          '桥 ' + (d.dispatchError ? '异常' : (d.usageDailyOk ? 'OK' : '?'))
        ].join(' · ');
        if (status !== lastStatusElement || text !== lastStatusText) {
          status.textContent = text;
          lastStatusElement = status;
          lastStatusText = text;
        }
      }
    }, 10_000);
  };

  const boot = () => {
    if (!document.head || !document.querySelector('aside.side > .col')) return false;
    if (!document.getElementById('kcm-panel-css')) {
      const link = document.createElement('link');
      link.id = 'kcm-panel-css';
      link.rel = 'stylesheet';
      link.href = '/kcm/content.css?v=' + V;
      document.head.appendChild(link);
    }
    // Rive 失败只影响动画，不阻断核心面板
    const rive = document.createElement('script');
    rive.src = '/kcm/rive/rive.js?v=' + V;
    let appLoading = false;
    const loadApp = () => {
      if (appLoading) return;
      appLoading = true;
      const app = document.createElement('script');
      app.src = '/kcm/panel-app.js?v=' + V;
      document.head.appendChild(app);
    };
    rive.onload = loadApp;
    rive.onerror = loadApp;
    document.head.appendChild(rive);
    startWatchdog();
    return true;
  };
  if (!boot()) {
    const t = setInterval(() => { if (boot()) clearInterval(t); }, 500);
  }
})();
