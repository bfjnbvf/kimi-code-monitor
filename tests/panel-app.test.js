// Panel-app smoke 测试：用 jsdom 把构建产物 dist/panel-app.js 跑起来，
// 验证「独立面板页挂载出与侧栏一致的 #ksb-widget、push 总线消息驱动渲染」。
// 数据入口是 window.__kcm.push（direct.js / loader.js 的同款协议），不经过 chrome.*。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { usageDayKey } from '../src/metrics.js';
import { panel, subagentModelGroups, resetSessionAgents, seedSessionAgent } from '../src/content/panel-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const PAGE_HTML = '<!DOCTYPE html><html><head></head><body></body></html>';

// 全模块可见的布局配置：默认布局把子代理/耗时/图表收在隐藏区，
// 需要断言这些模块的用例先把它写进 localStorage
const VISIBLE_CONFIG = {
  version: 5,
  modules: {
    header: { show: 'full', span: 2, stat: 'balance', balanceLink: 'subscription' },
    input: { show: 'full', span: 1 }, cache: { show: 'full', span: 1 },
    output: { show: 'full', span: 1 }, speed: { show: 'full', span: 1 },
    duration: { show: 'full', span: 1 },
    quota5h: { show: 'mini', span: 1, pace: true, resetFormat: 'countdown' },
    quotaWeek: { show: 'mini', span: 1, pace: true, resetFormat: 'countdown' },
    quotaMonth: { show: 'mini', span: 1, pace: true, resetFormat: 'countdown' },
    usageChart: { show: 'full', span: 2, chartRange: 'week' },
    pet: { show: 'mini', span: 2, stat: 'daily', sidebarTidy: true, ballLink: 'none' },
    agents: { show: 'full', span: 2, hiddenAgents: [] },
    external: { show: 'full', span: 1, hiddenAccounts: [] }
  },
  orderFull: ['header', 'input', 'cache', 'output', 'speed', 'duration', 'usageChart', 'agents', 'external'],
  orderMini: ['pet', 'quota5h', 'quotaWeek', 'quotaMonth'],
  orderHidden: []
};

function setVisibleConfig(window) {
  window.localStorage.setItem('kimi-statusbar.config', JSON.stringify(VISIBLE_CONFIG));
}

// 同上，但覆盖两个模块各自的右侧数据口径（stat）——验证它们互不影响
function setConfigWithStats(window, headerStat, petStat) {
  const config = JSON.parse(JSON.stringify(VISIBLE_CONFIG));
  config.modules.header.stat = headerStat;
  config.modules.pet.stat = petStat;
  window.localStorage.setItem('kimi-statusbar.config', JSON.stringify(config));
}

/** kap 现在返回的真实形状：字段齐全但全为零 */
function zeroSnapshot(busy = false) {
  return {
    busy,
    usage: {
      input_tokens: 0, output_tokens: 0,
      cache_read_tokens: 0, cache_creation_tokens: 0
    }
  };
}

function injectScript(window, file, { allowSyntheticGestures = false } = {}) {
  const script = window.document.createElement('script');
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
  script.textContent = allowSyntheticGestures
    ? source.replace(/event\w*\?\.isTrusted === true/g, 'true').replace(/event\w*\?\.isTrusted !== true/g, 'false')
    : source;
  window.document.body.appendChild(script);
}

function tick(window, ms = 0) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function createPage() {
  const dom = new JSDOM(PAGE_HTML, {
    url: 'http://localhost:3000/panel/index.html',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  // render.js 模块顶层构造 ResizeObserver（jsdom 无此 API）
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  return { dom, window };
}

test('panel-app：挂载出与侧栏一致的 #ksb-widget，默认布局分区正确', async () => {
  const { dom, window } = createPage();
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);

    const widget = window.document.getElementById('ksb-widget');
    assert.ok(widget, '面板应被挂载');
    assert.ok(widget.closest('#ksb-panel-host'), '面板应挂在宿主容器内');
    // 默认布局：Mini 区宠物（整行）+两条额度；完整区外部账户（整行）+四个数值模块；
    // 标题行/上轮耗时/代理/消耗图表默认收进隐藏区（不渲染）
    for (const id of ['pet', 'quota5h', 'quotaWeek', 'external', 'output', 'cache', 'input', 'speed']) {
      assert.ok(
        widget.querySelector(`.ksb-module[data-module="${id}"]`),
        `模块 ${id} 应渲染`
      );
    }
    for (const id of ['header', 'duration', 'agents', 'usageChart']) {
      assert.ok(
        !widget.querySelector(`.ksb-module[data-module="${id}"]`),
        `模块 ${id} 默认应在隐藏区`
      );
    }
    const monthDefault = widget.querySelector('.ksb-module[data-module="quotaMonth"]');
    assert.ok(!monthDefault.classList.contains('ksb-span-2'), '默认月卡为半宽');
    window.__kcm.push({ v: 1, type: 'quota', quota: { monthTotal: { usedRatio: 0.5 } } });
    const miniVisibleOrder = [...widget.querySelectorAll('.ksb-region-mini .ksb-module')]
      .filter((el) => el.style.display !== 'none')
      .map((el) => el.dataset.module);
    assert.deepEqual(miniVisibleOrder, ['pet', 'quota5h', 'quotaMonth'], '无周卡时 5h 与本月紧相邻');
    assert.ok(window.document.getElementById('ksb-pet-canvas'), '宠物 canvas 应存在');
  } finally {
    window.close();
  }
});

test('panel-app：跟随客户端语言设置自动在中英文之间重绘', async () => {
  const { window } = createPage();
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);

    const label = () => window.document.getElementById('ksb-pet-label');
    const petModule = () => window.document.querySelector('.ksb-module[data-module="pet"]');
    assert.equal(label().textContent, '今日消耗', '没有语言设置时保持中文');

    const originalModule = petModule();
    window.__kcmSyncLocale();
    assert.equal(petModule(), originalModule, '语言未变化时不重复重绘');

    window.localStorage.setItem('kimi-locale', 'en');
    window.__kcmSyncLocale();
    assert.equal(label().textContent, "Today's usage");
    assert.notEqual(petModule(), originalModule, '语言变化时应重建面板结构');

    window.localStorage.setItem('kimi-locale', 'zh');
    window.__kcmSyncLocale();
    assert.equal(label().textContent, '今日消耗', '切回中文无需刷新页面');
  } finally {
    window.close();
  }
});

test('panel-app：桥接消息驱动额度 / 统计 / 会话事件渲染', async () => {
  const { dom, window } = createPage();
  try {
    // 本用例要断言子代理/外部账户模块：预置一份全可见配置（默认布局已把两者收进隐藏区）
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    // 等初始 idle 状态的最短显示时长（1.5s）过去，后续状态切换才不被节流
    await tick(window, 1600);

    const push = (msg) => window.__kcm.push(msg);

    push({ v: 1, type: 'quota', quota: {
      limit5h: { usedRatio: 0.073, resetAt: new Date(Date.now() + 2.5 * 3600e3).toISOString() },
      limit7d: { usedRatio: 0.392, resetAt: new Date(Date.now() + 4 * 86400e3).toISOString() }
    }});
    assert.equal(
      window.document.getElementById('ksb-5h-pct').textContent,
      '7%',
      '5h 额度应按 usedRatio×100 渲染'
    );
    assert.equal(
      window.document.getElementById('ksb-week-pct').textContent,
      '39%',
      '本周额度应渲染'
    );
    assert.ok(
      window.document.querySelector('#ksb-5h-reset .ksb-reset-full').textContent.length > 0,
      '5h 重置倒计时应渲染'
    );

    const todayKey = usageDayKey(new Date());
    push({ v: 1, type: 'usageDaily',
      daily: { [todayKey]: { input: 42000, output: 3800, cacheRead: 21800, sub: { input: 8200, output: 900, cacheRead: 2500 } } },
      hourly: {},
      secondaryModel: 'kimi-k2-thinking-turbo'
    });
    assert.equal(
      window.document.getElementById('ksb-cli-lock').hidden,
      true,
      'CLI 统计推送后锁提示应隐藏'
    );
    assert.equal(
      window.document.getElementById('ksb-chart-total').textContent,
      '45.8k',
      '消耗量应显示汇总数字'
    );

    push({ v: 1, type: 'status', status: 'working' });
    assert.equal(
      window.document.getElementById('ksb-agent-status').textContent,
      '思考中',
      'working 状态应点亮状态灯'
    );

    push({ v: 1, type: 'event', sessionId: 'test-session', event: { type: 'turn.started', payload: {} } });
    push({ v: 1, type: 'event', event: {
      type: 'turn.step.completed',
      payload: { usage: { inputOther: 12000, inputCacheRead: 32000, inputCacheCreation: 0, output: 800 }, llmStreamDurationMs: 4000, llmFirstTokenLatencyMs: 1600 }
    }});
    assert.equal(
      window.document.getElementById('ksb-input-tokens').textContent,
      '44k',
      'step 完成应累计输入 tokens'
    );
    assert.equal(
      window.document.getElementById('ksb-output-tokens').textContent,
      '800',
      'step 完成应累计输出 tokens'
    );

    push({ v: 1, type: 'event', event: { type: 'subagent.spawned', payload: { subagentId: 'agent-1' } } });
    push({ v: 1, type: 'event', event: {
      agent_id: 'agent-1',
      type: 'turn.step.completed',
      payload: { usage: { inputOther: 8000, inputCacheRead: 20000, inputCacheCreation: 0, output: 600 }, llmStreamDurationMs: 3000 }
    }});
    assert.ok(
      window.document.querySelector('#ksb-agents-list .ksb-agent-badge.sub'),
      '子代理应出现在代理模块'
    );

    push({ v: 1, type: 'event', event: { type: 'turn.ended', payload: { durationMs: 12800 } } });
    // 状态最短显示 1.5s：等节流放行后再断言回到空闲
    await tick(window, 1600);
    assert.equal(
      window.document.getElementById('ksb-agent-status').textContent,
      '空闲',
      '轮次结束后应回到空闲'
    );
    assert.equal(
      window.document.getElementById('ksb-duration-value').textContent,
      '1.6s',
      '默认口径下上轮耗时模块应显示上轮 TTFT'
    );
    assert.equal(window.document.getElementById('ksb-duration-word').textContent, 'TTFT');
    assert.equal(window.document.getElementById('ksb-duration-val').textContent, '1.6s');
    assert.equal(window.document.getElementById('ksb-duration-sub').hidden, false);
  } finally {
    window.close();
  }
});

test('panel-app：真实形状长期统计解锁图表（多天 + sub 子桶 + 历史久远日期）', async () => {
  const { window } = createPage();
  try {
    // 消耗图表默认在隐藏区：本用例断言锁与图表，预置全可见配置
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);

    // 数据未到：独立面板锁位显示状态句（人话）而非「连接本地 CLI」（无目录授权动作）
    const lock = window.document.getElementById('ksb-cli-lock');
    assert.ok(lock, '锁元素应存在');
    assert.equal(lock.disabled, true, '独立面板的锁不可点击');
    assert.ok(lock.textContent.includes('正在加载数据统计'), '锁文案应为初始状态句');
    assert.ok(window.document.getElementById('kcm-data-status'), '诊断状态位应存在');
    assert.ok(window.document.getElementById('ksb-status-sentence'), '状态句元素应存在');

    const push = (msg) => window.__kcm.push(msg);
    const todayKey = usageDayKey(new Date());
    const old = new Date();
    old.setDate(old.getDate() - 40);
    push({ v: 1, type: 'usageDaily',
      daily: {
        [usageDayKey(old)]: { input: 9000000, output: 900000, cacheRead: 8000000 },
        [todayKey]: {
          input: 420000, output: 38000, cacheRead: 218000,
          sub: { input: 82000, output: 9000, cacheRead: 25000 }
        }
      },
      hourly: { [`${todayKey}T09`]: { input: 120000, output: 9000, cacheRead: 60000, sub: { input: 0, output: 0, cacheRead: 0 } } },
      secondaryModel: 'StepFun Step Plan/step-5-preview'
    });
    assert.equal(lock.hidden, true, '推送后锁应隐藏');
    // week 口径只含最近 7 天：40 天前的大数不进汇总
    assert.equal(
      window.document.getElementById('ksb-chart-total').textContent,
      '458k',
      '消耗量应只汇总近 7 天'
    );
  } finally {
    window.close();
  }
});

test('panel-app：单条异常消息不锁死桥接（后续消息照常渲染）', async () => {
  const { window } = createPage();
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 1600);

    // 属性读取即抛的消息（模拟未知数据形状）：不应把异常抛给 push 调用方
    const evil = { v: 1, type: 'quota', get quota() { throw new Error('boom'); } };
    assert.doesNotThrow(() => window.__kcm.push(evil), '异常消息应被吞掉并记录');
    assert.ok(
      String(window.__kcmDebug?.dispatchError || '').includes('quota'),
      '异常应记入诊断标记'
    );

    window.__kcm.push({ v: 1, type: 'quota', quota: {
      limit5h: { usedRatio: 0.5, resetAt: new Date(Date.now() + 3600e3).toISOString() }
    }});
    assert.equal(
      window.document.getElementById('ksb-5h-pct').textContent,
      '50%',
      '异常之后的正常消息应照常渲染'
    );
  } finally {
    window.close();
  }
});


test('panel-app：切走再切回，同页缓存把数值与耗时接回来（不等服务器）', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const text = (id) => window.document.getElementById(id).textContent;

    // 会话 A 干了活：一个 step（12k 非缓存 + 32k 缓存读，TTFT 1.5s）+ 一轮结束（12.8s）
    push({ v: 1, type: 'event', sessionId: 'session_a', event: { type: 'turn.started', payload: {} } });
    push({ v: 1, type: 'event', event: {
      type: 'turn.step.completed',
      payload: { usage: { inputOther: 12000, inputCacheRead: 32000, inputCacheCreation: 0, output: 800 }, llmStreamDurationMs: 4000, llmFirstTokenLatencyMs: 1500 }
    }});
    push({ v: 1, type: 'event', event: { type: 'turn.ended', payload: { durationMs: 12800 } } });
    assert.equal(text('ksb-input-tokens'), '44k');
    assert.equal(text('ksb-duration-value'), '1.5s');

    // 切到会话 B：B 没在客户端里打开过，快照又是 kap 现在的全零形状 → 归零
    push({ v: 1, type: 'session', sid: 'session_b', snapshot: zeroSnapshot() });
    assert.equal(text('ksb-input-tokens'), '0', '切到空会话应清零');
    assert.equal(text('ksb-duration-value'), '--');

    // 切回会话 A：数值、折线样本、上轮 TTFT 立刻回来——全零快照不许覆盖缓存
    push({ v: 1, type: 'session', sid: 'session_a', snapshot: zeroSnapshot() });
    assert.equal(text('ksb-input-tokens'), '44k', '切回应由同页缓存恢复');
    assert.equal(text('ksb-duration-value'), '1.5s', '上轮 TTFT 应一起回来');
  } finally {
    window.close();
  }
});

test('panel-app：全零快照不当底数，非零快照才写进面板', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const inputText = () => window.document.getElementById('ksb-input-tokens').textContent;

    // 全零快照（kap 现状）：不写入，也不报错
    push({ v: 1, type: 'session', sid: 'session_zero', snapshot: zeroSnapshot() });
    assert.equal(inputText(), '0');

    // 非零快照：作为底数写入（input 显示含缓存的全部输入）
    push({ v: 1, type: 'session', sid: 'session_seed', snapshot: {
      busy: false,
      usage: { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 200, cache_creation_tokens: 0 }
    }});
    assert.equal(inputText(), '1.2k', '快照非零时应作为底数');
    assert.equal(window.document.getElementById('ksb-output-tokens').textContent, '100');
  } finally {
    window.close();
  }
});

test('panel-app：离开会话页清空焦点，回到同一会话重新取快照', async () => {
  // focusedSid 不清零时，从主页回到同一会话会被 sid === focusedSid 跳过，
  // 诊断行也会一直停在离开前的会话上
  const dom = new JSDOM(PAGE_HTML, {
    url: 'http://localhost:3000/sessions/session_focus',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 100);
    assert.equal(window.__kcmDebug.focusedSid, 'session_focus', '首屏应锁定会话');

    window.history.pushState({}, '', '/');
    await tick(window, 1_200);
    assert.equal(window.__kcmDebug.focusedSid, '', '离开会话页应清空焦点');

    window.history.pushState({}, '', '/sessions/session_focus');
    await tick(window, 1_200);
    assert.equal(window.__kcmDebug.focusedSid, 'session_focus', '回到同一会话应重新锁定');
  } finally {
    window.close();
  }
});

test('panel-app：会话路由下直连模式启动不抛错（TDZ 回归）', async () => {
  // 曾因 pollFocus 在 ws 声明前调用 wsSubscribe 同步抛错，
  // 炸掉 startDirectMode 后半段与 panel-ready 事件派发；
  // 该 bug 只在 URL 含 /sessions/<id> 时触发（现有测试的 URL 恰好绕开）
  const dom = new JSDOM(PAGE_HTML, {
    url: 'http://localhost:3000/sessions/session_tdz-regress',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 100);
    assert.ok(window.__kcmDebug, '直连模式应写入调试状态');
    assert.ok(
      window.__kcmDebug.wsState,
      'WS 状态应被记录而非在启动时抛错'
    );
  } finally {
    window.close();
  }
});

test('panel-app：重启后的历史重放不把空闲会话抬成「思考中」（活跃度只看实时事件）', async () => {
  // 回归：客户端重启 → 页面重载 → client_hello 游标 0 → 服务端重放整段历史。
  // 重放事件不得触发活跃度模型，否则空闲会话被抬成「思考中」并从 0 计时
  const dom = new JSDOM(PAGE_HTML, {
    url: 'http://localhost:3000/sessions/session_replay-idle',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  // 状态灯在标题行模块里，默认收在隐藏区：预置全可见配置才能断言
  setVisibleConfig(window);
  // kap 源：直连模式 WS 必须等源解析，测试里经 SPA 同款 sessionStorage 提供
  window.sessionStorage.setItem('kimi-desktop-server-origin', 'http://127.0.0.1:56189');
  // 假 WebSocket：拦截直连模式的事件流，由用例扮演服务端
  const sockets = [];
  window.WebSocket = class {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  };
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 100);

    const ws = sockets[0];
    assert.ok(ws, '直连模式应在 kap 源已知时发起 WS 连接');
    ws.onopen();
    // 服务端握手 → 面板订阅当前会话（游标 0 = 换取整段历史重放）
    ws.onmessage({ data: JSON.stringify({ type: 'server_hello' }) });
    await tick(window, 50);
    const hello = ws.sent.find((f) => f.type === 'client_hello');
    assert.deepEqual(hello?.payload?.subscriptions, ['session_replay-idle']);

    // 应答之前重放整段历史：轮次开始 / 推理流 / 工具调用 / 步骤完成 / 轮次结束
    const replay = [
      { type: 'turn.started', seq: 1, session_id: 'session_replay-idle', payload: {} },
      { type: 'thinking.delta', seq: 2, session_id: 'session_replay-idle', payload: {} },
      { type: 'tool.call.started', seq: 3, session_id: 'session_replay-idle', payload: {} },
      { type: 'turn.step.completed', seq: 4, session_id: 'session_replay-idle', payload: { usage: { inputOther: 5000, output: 500, inputCacheRead: 0, inputCacheCreation: 0 } } },
      { type: 'turn.ended', seq: 5, session_id: 'session_replay-idle', payload: { durationMs: 8000 } }
    ];
    for (const m of replay) ws.onmessage({ data: JSON.stringify(m) });
    ws.onmessage({ data: JSON.stringify({ type: 'ack', payload: {} }) });
    assert.equal(window.document.getElementById('ksb-input-tokens').textContent, '0', '首次历史重放不重复累计输入');
    assert.equal(window.document.getElementById('ksb-output-tokens').textContent, '0', '首次历史重放不重复累计输出');
    // 状态灯有 1.5s 最短显示：等节流窗口过去再断言
    await tick(window, 1_700);
    assert.equal(
      window.document.getElementById('ksb-agent-status').textContent,
      '空闲',
      '历史重放不得把空闲会话抬成「思考中」'
    );

    // 应答之后的实时事件照常点亮（活跃度模型未被误伤）
    ws.onmessage({ data: JSON.stringify({ type: 'turn.started', seq: 6, session_id: 'session_replay-idle', payload: {} }) });
    await tick(window, 1_700);
    assert.equal(
      window.document.getElementById('ksb-agent-status').textContent,
      '思考中',
      '实时 turn.started 应点亮状态灯'
    );
  } finally {
    window.close();
  }
});

test('panel-app：新会话快照延迟时不丢失先到实时事件', async () => {
  const dom = new JSDOM(PAGE_HTML, {
    url: 'http://localhost:3000/sessions/old-session',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  setVisibleConfig(window);
  window.sessionStorage.setItem('kimi-desktop-server-origin', 'http://127.0.0.1:56189');
  let releaseSnapshot;
  const response = () => ({
    ok: true,
    json: async () => ({ data: { busy: false, usage: { input_tokens: 0, output_tokens: 0 } } })
  });
  window.fetch = (url) => {
    const value = String(url);
    if (value.includes('/api/v1/sessions/new-session')) {
      return new Promise((resolve) => { releaseSnapshot = resolve; });
    }
    if (value.includes('/api/v1/sessions/old-session')) return Promise.resolve(response());
    return Promise.reject(new Error('offline-test'));
  };
  const sockets = [];
  window.WebSocket = class {
    constructor() {
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  };
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 100);
    const ws = sockets[0];
    ws.onopen();
    ws.onmessage({ data: JSON.stringify({ type: 'server_hello' }) });
    ws.onmessage({ data: JSON.stringify({ type: 'ack', payload: {} }) });
    ws.onmessage({ data: JSON.stringify({
      type: 'turn.step.completed', seq: 1, session_id: 'old-session',
      payload: { usage: { inputOther: 100, output: 100, inputCacheRead: 0, inputCacheCreation: 0 } }
    }) });
    assert.equal(window.document.getElementById('ksb-input-tokens').textContent, '100');

    window.history.pushState({}, '', '/sessions/new-session');
    await tick(window, 1_100);
    assert.equal(typeof releaseSnapshot, 'function');
    ws.onmessage({ data: JSON.stringify({ type: 'ack', payload: {} }) });
    ws.onmessage({ data: JSON.stringify({
      type: 'turn.step.completed', seq: 2, session_id: 'new-session',
      payload: { usage: { inputOther: 5000, output: 500, inputCacheRead: 0, inputCacheCreation: 0 } }
    }) });
    releaseSnapshot(response());
    await tick(window, 20);
    assert.equal(window.document.getElementById('ksb-input-tokens').textContent, '5k');
    assert.equal(window.document.getElementById('ksb-output-tokens').textContent, '500');
  } finally {
    window.close();
  }
});

test('panel-app：图表按变化重绘，隐藏时暂停并在恢复可见时补齐', async () => {
  const { window } = createPage();
  const dailyTicks = [];
  let hidden = false;
  window.setInterval = (callback, delay) => {
    if (delay === 60_000) dailyTicks.push(callback);
    return 1;
  };
  Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => hidden });
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    assert.ok(dailyTicks.length > 0, '60s 主心跳定时器已注册');
    const dailyTick = () => dailyTicks.forEach((cb) => cb());
    const bars = window.document.getElementById('ksb-chart-bars');
    let renders = 0;
    const replaceChildren = bars.replaceChildren.bind(bars);
    bars.replaceChildren = (...args) => { renders += 1; return replaceChildren(...args); };
    const daily = {};
    const today = usageDayKey(new Date());
    daily[today] = { input: 100, output: 20, cacheRead: 0 };
    window.__kcm.push({ v: 1, type: 'usageDaily', daily, hourly: {}, sessions: {}, connected: true });
    const afterFile = renders;
    assert.ok(afterFile > 0);
    dailyTick();
    assert.equal(renders, afterFile, '文件、积累和小时均未变化时不重绘');

    hidden = true;
    window.__kcm.push({
      v: 1, type: 'event',
      event: { type: 'turn.step.completed', payload: { usage: { inputOther: 200, output: 30 } } }
    });
    const afterEvent = renders;
    dailyTick();
    assert.equal(renders, afterEvent, '隐藏页面不执行周期合并重绘');
    hidden = false;
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    assert.ok(renders > afterEvent, '恢复可见时补齐隐藏期间的积累');
  } finally {
    window.close();
  }
});

test('panel-app：相同状态文案不重复写 DOM', async () => {
  const { window } = createPage();
  const ticks = [];
  window.setInterval = (callback, delay) => {
    if (delay === 1_000) ticks.push(callback);
    return 1;
  };
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const sentence = window.document.getElementById('ksb-status-sentence');
    let value = sentence.textContent;
    let writes = 0;
    Object.defineProperty(sentence, 'textContent', {
      get: () => value,
      set: (next) => { value = String(next); writes += 1; }
    });
    window.__kcmDebug = { ...window.__kcmDebug, fileState: '加载失败' };
    for (const callback of ticks) callback();
    assert.ok(writes > 0);
    const afterFirst = writes;
    for (const callback of ticks) callback();
    assert.equal(writes, afterFirst, '相同状态文案不重复写入');
  } finally {
    window.close();
  }
});

test('panel-app：余额跟随 kap 的 extraUsage 活数据，无钱包字段的额度消息不清空', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const balance = () => window.document.getElementById('ksb-header-stat-text').textContent;
    // kap 真实形状：extraUsage 单位是分；balanceCents 1358 → ¥13.58
    const kapQuota = (extraUsage) => ({
      v: 1, type: 'quota',
      quota: {
        limit5h: { usedRatio: 0.06, resetAt: '2026-10-18T09:45:42Z' },
        limit7d: { usedRatio: 0.47, resetAt: '2026-10-22T09:45:42Z' }
      },
      ...(extraUsage === undefined ? {} : { extraUsage })
    });

    // 活数据到达：余额按分→元显示
    push(kapQuota({ balanceCents: 1358, totalCents: 5000, currency: 'CNY' }));
    assert.equal(balance(), '¥13.58');

    // 曾经的 bug：只带 usages 的额度消息（每 60s 一条）把余额清成「余额 --」，
    // 再被 wallet.js 快照轮询短暂恢复——用户看到的就是闪烁/不管用。现在沿用旧值
    push(kapQuota());
    assert.equal(balance(), '¥13.58', '无钱包字段的额度消息不得清空余额');

    // wallet.js 快照（web API 形状）在活数据未到位前兜底；活数据已到位、
    // 快照时间戳更旧时被忽略（不会把活数据覆盖回陈旧快照）
    push({ v: 1, type: 'quota', quota: { wallet: { status: 'STATUS_ACTIVE', balance: { amountLeft: '99900000000' } } }, walletFetchedAt: '2026-10-14T23:13:00.000Z' });
    assert.equal(balance(), '¥13.58');

    // extraUsage 为 null（本机实测恒为 null）：语义是「kap 不提供」而非「账户没有
    // 钱包」——不能据此清空，沿用上次成功值（活数据路径下由 wallet.js 快照接管）
    push(kapQuota(null));
    assert.equal(balance(), '¥13.58', 'extraUsage 为 null 是「kap 不提供」，不是「没有钱包」');
  } finally {
    window.close();
  }
});

test('panel-app：活数据未到位时 wallet.js 快照兜底（web API 形状）', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const balance = () => window.document.getElementById('ksb-header-stat-text').textContent;

    // 首屏：kap 还没响应，loader 的 wallet.js 快照（安装时写入）先兜底
    push({
      v: 1, type: 'quota',
      quota: { wallet: { status: 'STATUS_ACTIVE', balance: { amountLeft: '9990000000' } } },
      walletFetchedAt: '2026-10-14T23:13:00.000Z'
    });
    assert.equal(balance(), '¥99.90');
    // 快照的数据时间进悬停提示（桌面端余额是快照制，不能让人以为是实时数）
    // （提示挂在药丸上：字段名 + 跳转说明 + 数据时间；药丸里只显示数额）
    const slot = window.document.getElementById('ksb-header-stat');
    const at = new Date('2026-10-14T23:13:00.000Z');
    const pad = (n) => String(n).padStart(2, '0');
    const local = `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
    assert.ok(slot.title.includes(local), `提示应含本地数据时间 ${local}，实际：${slot.title}`);

    // 活数据随后到达：以活数据为准（kap extraUse 单位分）
    push({ v: 1, type: 'quota', quota: { limit5h: { usedRatio: 0.06 } }, extraUsage: { balanceCents: 1358, currency: 'CNY' } });
    assert.equal(balance(), '¥13.58');

    // 用户跑过技能「刷新余额」：fetchedAt 比上次活数据新，快照重新生效
    push({
      v: 1, type: 'quota',
      quota: { wallet: { status: 'STATUS_ACTIVE', balance: { amountLeft: '8880000000' } } },
      walletFetchedAt: new Date(Date.now() + 60_000).toISOString()
    });
    assert.equal(balance(), '¥88.80');
  } finally {
    window.close();
  }
});

test('panel-app：长期统计到达后标题行数据位跟着刷（曾经停在首帧「统计中」）', async () => {
  // 回归：数据到达路径只调了 renderPetStats，标题行停在首帧的状态文案，
  // 要进编辑模式（重建结构）才「碰巧」正确
  const { window } = createPage();
  try {
    setConfigWithStats(window, 'daily', 'balance');
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const doc = window.document;
    // 首帧还没有今天的数：显示占位（不是数字）
    assert.notEqual(doc.getElementById('ksb-header-stat-text').textContent, '');
    // 长期统计到达 → 标题行与宠物都刷成数字
    const todayKey = usageDayKey(new Date());
    window.__kcm.push({
      v: 1,
      type: 'usageDaily',
      daily: { [todayKey]: { input: 420000, output: 38000, cacheRead: 218000 } },
      hourly: {}
    });
    await tick(window);
    // 标题行（今日消耗口径）跟着刷成数字；宠物是余额口径，没有钱包时是占位
    assert.match(doc.getElementById('ksb-header-stat-text').textContent, /\d/);
    assert.equal(doc.getElementById('ksb-pet-total-text').textContent, '余额 --');
  } finally {
    window.close();
  }
});

test('panel-app：标题行右侧数据位与宠物共用口径，余额口径带可点刷新', async () => {
  // 余额口径：标签 + 数字 + 无边框刷新图标；点图标走 refreshBalance 钩子
  const first = createPage();
  try {
    setVisibleConfig(first.window);
    let refreshed = 0;
    first.window.__kcmRefreshWallet = () => { refreshed += 1; };
    const ready = new Promise((resolve) => first.window.addEventListener('kcm:panel-ready', resolve));
    injectScript(first.window, 'dist/panel-app.js');
    await ready;
    await tick(first.window);
    const doc = first.window.document;
    // 药丸里是「字段名 + 数额」：字段名用面板里的简称（窄了由 CSS 隐藏），数额在悬停提示里也有
    assert.equal(doc.getElementById('ksb-header-stat-label').textContent, '余额');
    assert.equal(doc.getElementById('ksb-header-stat-text').textContent, '余额 --');
    assert.match(doc.getElementById('ksb-header-stat').title, /加油包余额/);
    const refreshBtn = doc.getElementById('ksb-header-stat-refresh');
    assert.ok(refreshBtn, '余额口径应挂刷新图标');
    assert.equal(refreshBtn.hidden, false);
    // 刷新图标只触发取数，不做手势校验，jsdom 的合成点击可以直接驱动
    refreshBtn.dispatchEvent(new first.window.MouseEvent('click', { bubbles: true }));
    assert.equal(refreshed, 1, '点图标应触发一次手动刷新');
    // 宠物模块选的是「今日消耗」，不挂刷新图标（非余额口径本来就会自动更新）
    assert.equal(doc.getElementById('ksb-pet-stat-refresh').hidden, true);
  } finally {
    first.window.close();
  }

  // 两个模块各选各的：标题行「缓存命中」时宠物仍是「余额」，互不联动
  const second = createPage();
  try {
    setConfigWithStats(second.window, 'cache', 'balance');
    const ready = new Promise((resolve) => second.window.addEventListener('kcm:panel-ready', resolve));
    injectScript(second.window, 'dist/panel-app.js');
    await ready;
    await tick(second.window);
    const doc = second.window.document;
    // 面板里显示简称「余额」，完整名「加油包余额」只在菜单/悬停里
    assert.equal(doc.getElementById('ksb-pet-label').textContent, '余额');
    assert.match(doc.getElementById('ksb-header-stat').title, /缓存命中/);
    // 非余额口径不挂刷新图标；宠物是余额口径 → 只在宠物那边出现，且贴在字段名旁
    assert.equal(doc.getElementById('ksb-header-stat-refresh').hidden, true);
    const petRefresh = doc.getElementById('ksb-pet-stat-refresh');
    assert.equal(petRefresh.hidden, false);
    assert.equal(petRefresh.parentElement.className, 'ksb-pet-label-row');
    // 图标是内联 SVG（字形在不同字号下会飘）
    assert.ok(petRefresh.querySelector('svg.ksb-stat-refresh-icon'));
    // 余额口径的药丸可点（dataLink 配了目标就整颗可点，与宠物小球同一套语义）
    assert.equal(doc.getElementById('ksb-header-stat').dataset.link, '1');
  } finally {
    second.window.close();
  }
});

test('panel-app：切到没打开过的会话，用本地汇总做底（代理 × 模型分行）', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const text = (id) => window.document.getElementById(id).textContent;
    const agentRows = () => [...window.document.querySelectorAll('#ksb-agents-list .ksb-agent-row')]
      .map((row) => [...row.children].map((cell) => cell.textContent.trim()));

    // 装补丁时预填的 usage-daily.js：daily/hourly 为空，只有按会话汇总
    push({
      v: 1, type: 'usageDaily', daily: {}, hourly: {}, secondaryModel: 'step-5-preview',
      sessions: {
        session_c: {
          input: 30000, output: 500, cacheRead: 20000,
          agents: {
            main: {
              models: { 'kimi-code/k3': { input: 21000, output: 300, cacheRead: 17000, records: 9 } },
              firstAt: 1, lastAt: 2
            },
            'agent-1': {
              models: { 'kimi-code/kimi-for-coding': { input: 9000, output: 200, cacheRead: 3000, records: 4 } },
              firstAt: 1, lastAt: 2
            }
          }
        }
      }
    });

    // 切到该会话：快照是 kap 现在的全零形状 → 落到本地汇总做底（原先只会全零）
    push({ v: 1, type: 'session', sid: 'session_c', snapshot: zeroSnapshot() });
    assert.equal(text('ksb-input-tokens'), '30k', '没用过的会话应由本地汇总做底');
    assert.equal(text('ksb-output-tokens'), '500');

    // 代理明细：主代理一行一个模型；子代理按模型合并（单实例无计数后缀），模型名前缀已剥
    assert.deepEqual(agentRows(), [
      ['主', 'k3', '21k', '300', '80.9%'],
      // 模型名去掉 kimi-code/ 与 kimi- 前缀（窄面板里保留可辨识部分）
      ['子', 'for-coding', '9k', '200', '33.3%']
    ]);
  } finally {
    window.close();
  }
});

test('panel-app：同模型的多个子代理合并为一行（名称标共 N 个），主代理仍按模型分行', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const agentRows = () => [...window.document.querySelectorAll('#ksb-agents-list .ksb-agent-row')]
      .map((row) => [...row.children].map((cell) => cell.textContent.trim()));

    push({
      v: 1, type: 'usageDaily', daily: {}, hourly: {}, sessions: {
        session_d: {
          input: 6000, output: 60, cacheRead: 0,
          agents: {
            // 主代理中途换过模型：两个模型两行（主代理不参与合并）
            main: {
              models: {
                'kimi-code/k3-256k': { input: 2000, output: 20, cacheRead: 0, records: 2 },
                'kimi-code/k3': { input: 1000, output: 10, cacheRead: 0, records: 1 }
              },
              firstAt: 1, lastAt: 3
            },
            // 同一个模型的三个子代理：合并成一行，名称标（共 3 个），用量求和
            'agent-1': { models: { 'kimi-code/small': { input: 1000, output: 10, cacheRead: 0, records: 1 } }, firstAt: 1, lastAt: 1 },
            'agent-2': { models: { 'kimi-code/small': { input: 1000, output: 10, cacheRead: 0, records: 1 } }, firstAt: 2, lastAt: 2 },
            'agent-3': { models: { 'kimi-code/small': { input: 1000, output: 10, cacheRead: 0, records: 1 } }, firstAt: 3, lastAt: 3 },
            // 另一个模型的单实例：单独一行，无计数后缀
            'agent-4': { models: { 'kimi-code/other': { input: 1000, output: 10, cacheRead: 0, records: 1 } }, firstAt: 4, lastAt: 4 }
          }
        }
      }
    });

    push({ v: 1, type: 'session', sid: 'session_d', snapshot: zeroSnapshot() });
    // 主代理两行（各自一个模型）；子代理两行：small 三实例合并（3k/30）、other 单实例
    assert.deepEqual(agentRows(), [
      ['主', 'k3-256k', '2k', '20', '0.0%'],
      ['主', 'k3', '1k', '10', '0.0%'],
      ['子', 'small×3', '3k', '30', '0.0%'],
      ['子', 'other', '1k', '10', '0.0%']
    ]);
    // 合并行的悬停列成员代理（上限 8 个）
    const mergedTitle = window.document.querySelector('#ksb-agents-list .ksb-agent-row:nth-child(3)').title;
    assert.match(mergedTitle, /子代理 1 · small/);
    assert.match(mergedTitle, /子代理 3 · small/);
    assert.doesNotMatch(mergedTitle, /子代理 4/);
  } finally {
    window.close();
  }
});

test('子代理按模型合并：同模型多实例一组（用量求和、成员按出现序），隐藏的代理整组扣除', () => {
  resetSessionAgents();
  seedSessionAgent('main', { 'kimi-code/k3': { input: 1000, output: 10, cacheRead: 0, records: 1 } });
  seedSessionAgent('agent-1', { 'kimi-code/small': { input: 1000, output: 10, cacheRead: 0, records: 1 } });
  seedSessionAgent('agent-2', { 'kimi-code/small': { input: 2000, output: 20, cacheRead: 0, records: 2 } });
  seedSessionAgent('agent-3', { 'kimi-code/other': { input: 500, output: 5, cacheRead: 0, records: 1 } });

  const groups = subagentModelGroups([]);
  // main 不进组；两组子代理（分组键是显示名），用量大的在前
  assert.deepEqual(groups.map((g) => g.label), ['small', 'other']);
  const small = groups[0];
  assert.deepEqual(small.agents, ['agent-1', 'agent-2']);
  // 合并行用量 = 成员用量之和（输入含缓存读口径）
  assert.equal(small.totals.inputTokens + small.totals.cacheReadTokens, 3000);
  assert.equal(small.totals.outputTokens, 30);

  // 隐藏 agent-1：该组只剩 agent-2，用量与计数同步扣除（不是把整组藏掉）
  const filtered = subagentModelGroups(['agent-1']);
  assert.deepEqual(filtered[0].agents, ['agent-2']);
  assert.equal(filtered[0].totals.inputTokens + filtered[0].totals.cacheReadTokens, 2000);
  assert.equal(filtered[0].totals.outputTokens, 20);

  // 整组都被隐藏时该组消失（other 组只剩 agent-3，隐藏后不出现）
  assert.deepEqual(subagentModelGroups(['agent-3']).map((g) => g.label), ['small']);

  resetSessionAgents();
});

test('子代理按模型合并：分组键是显示名——剥前缀后同形的模型不分成两行', () => {
  resetSessionAgents();
  seedSessionAgent('main', { 'kimi-code/k3': { input: 1000, output: 10, cacheRead: 0, records: 1 } });
  // 同一模型的两种写法（实时事件带全名、扫描汇总带短名）：显示名都是 k2
  seedSessionAgent('agent-1', { 'kimi-for-coding': { input: 1000, output: 10, cacheRead: 0, records: 1 } });
  seedSessionAgent('agent-2', { 'kimi-code/kimi-for-coding': { input: 2000, output: 20, cacheRead: 0, records: 2 } });
  // __secondary__ 占位符：有次级模型真名时归到真名组
  panel.secondaryModelName = 'kimi-code/step-5';
  seedSessionAgent('agent-3', { __secondary__: { input: 500, output: 5, cacheRead: 0, records: 1 } });

  const groups = subagentModelGroups([]);
  assert.deepEqual(groups.map((g) => g.label), ['for-coding', 'step-5']);
  assert.deepEqual(groups[0].agents, ['agent-1', 'agent-2']);
  assert.equal(groups[0].totals.inputTokens + groups[0].totals.cacheReadTokens, 3000);
  assert.deepEqual(groups[1].agents, ['agent-3']);
  panel.secondaryModelName = '';
  resetSessionAgents();
});

test('panel-app：重放的历史事件不进计数器，断线补发按序号去重', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const text = (id) => window.document.getElementById(id).textContent;
    const step = (extra) => push({
      v: 1,
      type: 'event',
      event: {
        type: 'turn.step.completed',
        payload: { usage: { inputOther: 5000, inputCacheRead: 0, output: 100 } },
        ...extra
      }
    });

    // 订阅应答之前到达的是整段历史：面板数字已由本地汇总做底，重放不许再累加
    step({ kcmReplay: true, kcmReplayHistory: true, seq: 10 });
    assert.equal(text('ksb-input-tokens'), '0', '历史重放不进计数器');
    assert.equal(text('ksb-output-tokens'), '0');

    // 游标非 0 的重放是断线期间漏掉的那段：计入
    step({ kcmReplay: true, kcmReplayHistory: false, seq: 12 });
    assert.equal(text('ksb-input-tokens'), '5k', '断线补发的水位之后要计入');

    // 同一条重放再来一次（同一序号）：不再累加
    step({ kcmReplay: true, kcmReplayHistory: false, seq: 12 });
    assert.equal(text('ksb-input-tokens'), '5k', '重复序号不得双算');

    // 实时事件（非重放）照常计
    step({ seq: 13 });
    assert.equal(text('ksb-input-tokens'), '10k');
  } finally {
    window.close();
  }
});

test('panel-app：外部账户结果直接生效（唯一来源是直连抓取，没有第二路）', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    // 前缀与数字各自成 span（过窄时前缀先让位、数字永不动），分别断言
    const rows = () => [...window.document.querySelectorAll('#ksb-external-list .ksb-external-row')]
      .map((row) => [
        row.querySelector('.ksb-external-name').textContent.trim(),
        row.querySelector('.ksb-external-kind')?.textContent.trim() || '',
        // 有数字 span 就读数字；没有（整段是「获取失败」这类提示语）就回退读整段
        row.querySelector('.ksb-external-amount')?.textContent.trim()
          || row.querySelector('.ksb-external-value').textContent.trim()
      ]);
    const balance = (total) => ({
      id: 'ext-deepseek-0b71', provider: 'deepseek', name: 'deepseek', keyTail: '0b71',
      kind: 'balance', currency: '¥', total, granted: 0, paid: 0, windows: [], error: ''
    });

    // 一轮抓取（每 60 秒一次）：进列表
    push({
      v: 1, type: 'external', providers: [balance(6.7)],
      unsupported: [{ id: 'StepFun Step Plan', host: 'api.stepfun.com', reason: '暂无该供应商的余额查询适配' }]
    });
    assert.deepEqual(rows(), [['deepseek', 'API余额', '¥6.70']]);

    // 下一轮拿到新值：直接覆盖，不需要任何来源优先级判定
    push({ v: 1, type: 'external', providers: [balance(5.2)] });
    assert.deepEqual(rows(), [['deepseek', 'API余额', '¥5.20']]);
  } finally {
    window.close();
  }
});

test('panel-app：外部账户整宽形态显示各额度窗口的重置时间', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    window.__kcm.push({
      v: 1, type: 'external',
      providers: [{
        id: 'ext-kimicoding-abcd', provider: 'kimicoding', name: 'Kimi For Coding', keyTail: 'abcd',
        kind: 'plan', plan: 'Kimi Code 订阅', error: '', fetchedAt: Date.now(),
        windows: [
          { label: '5h', pct: 12.3, resetAt: Date.now() + 3600_000 },
          { label: '7d', pct: 45.6, resetAt: Date.now() + 7 * 86400_000 }
        ]
      }]
    });
    const reset = window.document.querySelector('#ksb-external-list .ksb-external-reset');
    assert.ok(reset, '整宽形态应有重置时间行');
    assert.match(reset.textContent, /5h 重置 (\d{2}-\d{2} )?\d{2}:\d{2}/);
    assert.match(reset.textContent, /7d 重置/);
  } finally {
    window.close();
  }
});

test('panel-app：接口失败沿用上次成功的数字，年龄写在类型前缀位置；从未成功过才显示「获取失败」', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    // 前缀与数字各自成 span（过窄时前缀先让位、数字永不动），分别断言
    const rows = () => [...window.document.querySelectorAll('#ksb-external-list .ksb-external-row')]
      .map((row) => [
        row.querySelector('.ksb-external-name').textContent.trim(),
        row.querySelector('.ksb-external-kind')?.textContent.trim() || '',
        // 有数字 span 就读数字；没有（整段是「获取失败」这类提示语）就回退读整段
        row.querySelector('.ksb-external-amount')?.textContent.trim()
          || row.querySelector('.ksb-external-value').textContent.trim()
      ]);
    const titles = () => [...window.document.querySelectorAll('#ksb-external-list .ksb-external-row')]
      .map((row) => row.getAttribute('title') || '');
    const threeMinAgo = Date.now() - 3 * 60_000;
    const good = (id, name, total) => ({
      id, provider: 'deepseek', name, keyTail: '0b71', kind: 'balance',
      currency: '¥', total, granted: 0, paid: 0, windows: [], error: '', fetchedAt: threeMinAgo
    });

    // ① 有上次成功值：显示旧数字，前缀位置是数字年龄，悬停带失败原因
    push({
      v: 1, type: 'external',
      providers: [
        { ...good('ext-a', 'deepseek', 6.7), error: 'HTTP 503' },
        // ② 从未成功过（没有 fetchedAt）：显示「获取失败」
        { id: 'ext-b', provider: 'deepseek', name: 'moonshot', keyTail: 'ff02', kind: 'balance', error: 'Key 无效或已过期（401）' }
      ]
    });
    assert.deepEqual(rows(), [
      ['deepseek', '3 分钟前', '¥6.70'], // 失败时前缀位置是数字年龄
      ['moonshot', '', '获取失败'] // 从未成功过：整段是提示语，没有前缀/数字分层
    ]);
    assert.match(titles()[0], /3 分钟前 · HTTP 503/);
    assert.match(titles()[1], /Key 无效或已过期（401）/);
  } finally {
    window.close();
  }
});

test('panel-app：未适配的供应商不进外部账户列表，只在模块设置与提示里', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    window.__kcm.push({
      v: 1, type: 'external', live: true, fetchedAt: new Date().toISOString(),
      providers: [],
      unsupported: [
        { id: 'StepFun Step Plan', host: 'api.stepfun.com', reason: '暂无该供应商的余额查询适配' },
        { id: '本地模型', host: '127.0.0.1', reason: '未配置 API key' }
      ]
    });
    // 方案 B：未适配的默认不显示（列表空），空态里点明"看到了但查不到"
    assert.equal(
      window.document.querySelectorAll('#ksb-external-list .ksb-external-row').length,
      0,
      '未适配的供应商不应进常规列表'
    );
    assert.match(window.document.getElementById('ksb-external-list').textContent,
      /已配置 2 个供应商，暂不支持余额查询/);
  } finally {
    window.close();
  }
});

test('panel-app：缓存提醒只显示一分钟黄色提示，随后恢复常规外观', async () => {
  const { dom, window } = createPage();
  try {
    window.localStorage.setItem('kimi-statusbar.config', JSON.stringify({
      modules: { pet: { cacheHint: true } }
    }));
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const doc = window.document;
    const label = () => doc.getElementById('ksb-pet-label').textContent;
    const total = () => doc.getElementById('ksb-pet-total-text').textContent;
    const status = () => doc.getElementById('ksb-pet-status-text').textContent;
    const clock = () => doc.getElementById('ksb-pet-clock-num').textContent;

    assert.equal(window.__kcmCacheHint.preview, undefined);
    const timestamp = new Date(Date.now() - 29 * 60_000).toISOString();
    window.__kcm.push({ v: 1, type: 'event', event: { type: 'turn.started', timestamp, payload: {} } });
    window.__kcm.push({ v: 1, type: 'event', event: { type: 'turn.ended', timestamp, payload: {} } });
    await new Promise((resolve) => window.setTimeout(resolve, 1_100));
    assert.equal(label(), '对话缓存');
    assert.equal(total(), '即将过期');
    assert.equal(status(), '预估剩余');
    assert.match(clock(), /^\d:\d{2}$/);
    assert.ok(doc.getElementById('ksb-pet-canvas').classList.contains('ksb-cache-hot'));
    assert.ok(doc.getElementById('ksb-pet-total').classList.contains('ksb-cache-warn'));

    const idleRow = doc.createElement('div');
    idleRow.dataset.sessionId = 'cache-sidebar';
    const idleTime = doc.createElement('span');
    idleTime.textContent = '28m';
    idleRow.appendChild(idleTime);
    doc.body.appendChild(idleRow);
    window.__kcmCacheHint.seed(Date.now() - 29 * 60_000);
    await tick(window);
    assert.ok(idleTime.classList.contains('ksb-cache-idle-warn'), '28m 应标黄');

    idleTime.textContent = '31m';
    window.__kcmCacheHint.seed(Date.now() - 31 * 60_000);
    await tick(window);
    assert.ok(!idleTime.classList.contains('ksb-cache-idle-warn'), '31m 不应标黄');
    idleRow.remove();
    assert.equal(label(), '今日消耗');
    assert.ok(!doc.getElementById('ksb-pet-total').classList.contains('ksb-cache-state'));
    assert.ok(!doc.getElementById('ksb-pet-canvas').classList.contains('ksb-cache-hot'));
  } finally {
    dom.window.close();
  }
});


test('panel-app：协议 2 转录帧恢复速度与历史样本，实时步骤按代理和 stepId 去重', async () => {
  const dom = new JSDOM(PAGE_HTML, {
    url: 'http://localhost:3000/sessions/session_v2-speed',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  setVisibleConfig(window);
  window.sessionStorage.setItem('kimi-desktop-server-origin', 'http://127.0.0.1:56189');
  const sockets = [];
  window.WebSocket = class {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {}
  };
  const usage = { inputOther: 120, inputCacheRead: 80, inputCacheCreation: 0, output: 200 };
  const step = (stepId, extra = {}) => ({
    kind: 'step', stepId, turnId: 't1', ordinal: 1, state: 'completed',
    usage, llmTiming: { llmStreamDurationMs: 2_000 }, ...extra
  });
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 100);
    const ws = sockets[0];
    assert.ok(ws);
    ws.onopen();
    ws.onmessage({ data: JSON.stringify({ type: 'server_hello', payload: { protocol_version: 2 } }) });
    await tick(window, 50);

    const hello = ws.sent.find((frame) => frame.type === 'client_hello');
    const subscription = ws.sent.find((frame) => frame.type === 'subscribe_v2');
    assert.deepEqual(hello.payload, { client_id: 'kcm-injected' });
    assert.deepEqual(subscription.payload, {
      session_id: 'session_v2-speed', transcript: { '*': 'block' }
    });
    assert.equal(window.document.getElementById('ksb-speed-val').title, '等待有效耗时样本');

    ws.onmessage({ data: JSON.stringify({
      type: 'transcript.reset', session_id: 'session_v2-speed',
      payload: {
        agent_id: 'main', seq: 20,
        snapshot: { items: [{ kind: 'turn', turnId: 't1', steps: [step('t1.1'), step('t1.2')] }] }
      }
    }) });
    const text = (id) => window.document.getElementById(id).textContent;
    assert.equal(text('ksb-input-tokens'), '0', '历史快照不重复累计输入');
    assert.equal(text('ksb-output-tokens'), '0', '历史快照不重复累计输出');
    assert.equal(text('ksb-speed-val'), '100tok/s', '历史样本能恢复速度');
    assert.ok(window.document.getElementById('ksb-speed-spark').innerHTML.includes('<polyline'));

    ws.onmessage({ data: JSON.stringify({ type: 'ack', id: subscription.id, code: 0, msg: 'success', payload: { accepted: ['session_v2-speed'] } }) });
    const liveOps = (agentId, stepValue) => ({
      type: 'transcript.ops', session_id: 'session_v2-speed',
      payload: { agent_id: agentId, seq: 21, ops: [{ op: 'step.upsert', turnId: 't1', step: stepValue }] }
    });
    ws.onmessage({ data: JSON.stringify(liveOps('main', step('t1.2'))) });
    assert.equal(text('ksb-output-tokens'), '0', '快照后的重复步骤不累计');

    const liveStep = step('t1.3', {
      usage: { inputOther: 500, inputCacheRead: 100, inputCacheCreation: 0, output: 300 },
      llmTiming: { llmStreamDurationMs: 3_000 }
    });
    ws.onmessage({ data: JSON.stringify(liveOps('main', liveStep)) });
    ws.onmessage({ data: JSON.stringify(liveOps('main', liveStep)) });
    assert.equal(text('ksb-input-tokens'), '600');
    assert.equal(text('ksb-output-tokens'), '300', '同一实时步骤只累计一次');

    ws.onmessage({ data: JSON.stringify(liveOps('agent-1', step('t1.3', {
      usage: { inputOther: 10, inputCacheRead: 0, inputCacheCreation: 0, output: 50 },
      llmTiming: { llmStreamDurationMs: 1_000 }
    }))) });
    assert.equal(text('ksb-input-tokens'), '610', '不同代理的相同 stepId 不互相去重');
    assert.equal(text('ksb-output-tokens'), '350');
    assert.equal(window.__kcmDebug.wsProtocol, 2);
    assert.equal(window.__kcmDebug.wsSubscription, 'ok');
  } finally {
    window.close();
  }
});


test('panel-app：无旧握手时接入新协议，历史不双算且实时步骤、速度与子代理正常', async () => {
  const dom = new JSDOM(PAGE_HTML, {
    url: 'http://localhost:3000/sessions/session_v3-live',
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  setVisibleConfig(window);
  window.sessionStorage.setItem('kimi-desktop-server-origin', 'http://127.0.0.1:56189');
  const sockets = [];
  window.WebSocket = class {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    message(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
    close() {
      this.readyState = 3;
      this.onclose?.({});
    }
  };
  const usage = { input_other: 120, output: 200, input_cache_read: 80, input_cache_creation: 0 };
  const step = (index, extra = {}) => ({ index, outcome: 'completed', usage, ...extra });
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 100);
    const ws = sockets[0];
    assert.ok(ws);
    ws.open();
    await tick(window, 600);

    const subscription = ws.sent.find((frame) => frame.type === 'subscribe');
    assert.ok(subscription, '旧握手缺席后应主动发送新版订阅');
    assert.equal(subscription.session_id, 'session_v3-live');
    assert.ok(subscription.request_id);
    assert.deepEqual(subscription.agent_ids, ['main']);
    assert.equal(subscription.debug_context, true, '协议 3 订阅应开启 debug_context 以获取实测计时');
    assert.equal(ws.sent.some((frame) => frame.type === 'client_hello'), false);
    ws.message({ type: 'response', request_id: subscription.request_id, code: 0 });
    ws.message({ type: 'agent', session_id: 'session_v3-live', agent_id: 'main', status: 'idle', model: 'k3' });

    ws.message({
      type: 'turns', session_id: 'session_v3-live', agent_id: 'main',
      turns: [{
        turn_id: 't1', status: 'ended', outcome: 'completed', duration_ms: 8_000,
        steps: [step(1)],
        items: [{
          item_id: 'assistant-1', type: 'assistant_message', step_index: 1, status: 'ended',
          text: '历史正文不进入面板事件', debug: { timing: { stream_ms: 2_000, first_token_ms: 1_200 } }
        }]
      }]
    });
    const text = (id) => window.document.getElementById(id).textContent;
    assert.equal(text('ksb-input-tokens'), '0', '历史快照不重复累计输入');
    assert.equal(text('ksb-output-tokens'), '0', '历史快照不重复累计输出');
    assert.equal(text('ksb-speed-val'), '100tok/s', '历史计时恢复速度');
    assert.equal(text('ksb-duration-value'), '1.2s', '历史轮次默认恢复 TTFT');

    ws.message({
      type: 'item.ended', session_id: 'session_v3-live', agent_id: 'main', turn_id: 't1',
      item: {
        item_id: 'assistant-2', type: 'assistant_message', step_index: 2, status: 'ended',
        created_at: '2026-01-01T00:00:00.000Z'
      }
    });
    const liveStep = step(2, {
      usage: { input_other: 500, output: 300, input_cache_read: 100, input_cache_creation: 0 },
      ended_at: '2026-01-01T00:00:03.000Z'
    });
    ws.message({ type: 'turn.updated', session_id: 'session_v3-live', agent_id: 'main', turn_id: 't1', step: liveStep });
    ws.message({ type: 'turn.updated', session_id: 'session_v3-live', agent_id: 'main', turn_id: 't1', step: liveStep });
    assert.equal(text('ksb-input-tokens'), '600');
    assert.equal(text('ksb-output-tokens'), '300', '同一步骤只累计一次');
    assert.equal(text('ksb-speed-val'), '--', '缺 stream_ms 时不按时间戳估算速度');

    ws.message({
      type: 'task', session_id: 'session_v3-live', agent_id: 'main', task_id: 'task-1',
      child_agent_id: 'agent-1', status: 'running'
    });
    const childSubscription = ws.sent.filter((frame) => frame.type === 'subscribe').at(-1);
    assert.deepEqual(childSubscription.agent_ids, ['main', 'agent-1'], '发现子代理后应追加订阅');
    ws.message({ type: 'response', request_id: childSubscription.request_id, code: 0 });
    ws.message({ type: 'agent', session_id: 'session_v3-live', agent_id: 'agent-1', status: 'running', model: 'small' });
    ws.message({
      type: 'item.ended', session_id: 'session_v3-live', agent_id: 'agent-1', turn_id: 't1',
      item: {
        item_id: 'assistant-3', type: 'assistant_message', step_index: 2, status: 'ended',
        debug: { timing: { server_decode_ms: 1_000 } }
      }
    });
    ws.message({
      type: 'turn.updated', session_id: 'session_v3-live', agent_id: 'agent-1', turn_id: 't1',
      step: step(2, { usage: { input_other: 10, output: 50, input_cache_read: 0, input_cache_creation: 0 } })
    });
    assert.equal(text('ksb-input-tokens'), '610', '不同代理的同序号步骤独立计数');
    assert.equal(text('ksb-output-tokens'), '350');
    assert.equal(text('ksb-speed-val'), '--', '子代理步骤不改变主代理的单步速度');

    ws.message({
      type: 'item.ended', session_id: 'session_v3-live', agent_id: 'main', turn_id: 't1',
      item: {
        item_id: 'assistant-4', type: 'assistant_message', step_index: 3, status: 'ended',
        debug: { timing: { stream_ms: 3_000, first_token_ms: 1_100 } }
      }
    });
    ws.message({
      type: 'turn.updated', session_id: 'session_v3-live', agent_id: 'main', turn_id: 't1',
      step: step(3, { usage: { input_other: 10, output: 600, input_cache_read: 0, input_cache_creation: 0 } })
    });
    assert.equal(text('ksb-speed-val'), '200tok/s', '真实 stream_ms 恢复单步速度');
    assert.equal(text('ksb-duration-val'), '1.1s', '右上角 TTFT 与速度取同一步');

    ws.message({
      type: 'turn.ended', session_id: 'session_v3-live', agent_id: 'main',
      turn: { turn_id: 't1', status: 'ended', outcome: 'completed', duration_ms: 9_000, steps: [liveStep], items: [] }
    });
    assert.equal(text('ksb-output-tokens'), '950', '轮次结束携带的重复步骤不双算');
    assert.equal(text('ksb-speed-val'), '200tok/s');
    assert.equal(text('ksb-duration-value'), '1.1s');
    ws.message({ type: 'ping' });
    assert.deepEqual(ws.sent.at(-1), { type: 'pong' });
    assert.equal(window.__kcmDebug.wsProtocol, 3);
    assert.equal(window.__kcmDebug.wsSubscription, 'ok');
  } finally {
    window.close();
  }
});


test('panel-app：协议 2 / 3 订阅失败会关闭连接以触发重连', async () => {
  async function check(protocol) {
    const dom = new JSDOM(PAGE_HTML, {
      url: `http://localhost:3000/sessions/subscription-error-${protocol}`,
      runScripts: 'dangerously',
      pretendToBeVisual: true
    });
    const { window } = dom;
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    window.sessionStorage.setItem('kimi-desktop-server-origin', 'http://127.0.0.1:56189');
    const sockets = [];
    window.WebSocket = class {
      constructor() {
        this.readyState = 1;
        this.sent = [];
        this.closed = false;
        sockets.push(this);
      }
      send(data) { this.sent.push(JSON.parse(data)); }
      close() { this.closed = true; this.readyState = 3; }
    };
    try {
      const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
      injectScript(window, 'dist/panel-app.js');
      await ready;
      await tick(window, 100);
      const ws = sockets[0];
      ws.onopen();
      if (protocol === 2) {
        ws.onmessage({ data: JSON.stringify({ type: 'server_hello', payload: { protocol_version: 2 } }) });
        await tick(window, 50);
        const subscription = ws.sent.find((frame) => frame.type === 'subscribe_v2');
        ws.onmessage({ data: JSON.stringify({ type: 'ack', id: subscription.id, code: 503 }) });
      } else {
        await tick(window, 600);
        const subscription = ws.sent.find((frame) => frame.type === 'subscribe');
        ws.onmessage({ data: JSON.stringify({ type: 'response', request_id: subscription.request_id, code: 503 }) });
      }
      assert.equal(ws.closed, true, `协议 ${protocol} 订阅失败应关闭连接`);
      assert.equal(window.__kcmDebug.wsSubscription, 'error(503)');
    } finally {
      window.close();
    }
  }
  await check(2);
  await check(3);
});

test('panel-app：新套餐自动隐藏周卡并显示月卡，老套餐恢复周卡并存，缺月额度时显示默认空缺', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const resetAt = new Date(Date.now() + 20 * 86400e3).toISOString();
    const weekModule = () => window.document.querySelector('.ksb-module[data-module="quotaWeek"]');

    push({ v: 1, type: 'quota', quota: {
      limit5h: { usedRatio: 0.128, resetAt },
      monthTotal: { usedRatio: 0.4988, resetAt },
      monthCode: { usedRatio: 0.4046, resetAt }
    } });
    assert.equal(weekModule().style.display, 'none');
    assert.equal(window.document.getElementById('ksb-week-label').textContent, '本周');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '49%');
    assert.ok(window.document.getElementById('ksb-month-reset').textContent.length > 0);
    assert.equal(window.localStorage.getItem('kimi-statusbar.has-week-quota'), '0');

    push({ v: 1, type: 'quota', quota: {
      limit5h: { usedRatio: 0.128, resetAt },
      limit7d: { usedRatio: 0.392, resetAt },
      monthTotal: { usedRatio: 0.6164, resetAt },
      monthCode: { usedRatio: 0.5088, resetAt }
    } });
    assert.equal(weekModule().style.display, '');
    assert.equal(window.document.getElementById('ksb-week-label').textContent, '本周');
    assert.equal(window.document.getElementById('ksb-week-pct').textContent, '39%');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '61%');
    assert.equal(window.localStorage.getItem('kimi-statusbar.has-week-quota'), '1');

    push({ v: 1, type: 'quota', quota: {
      limit5h: { usedRatio: 0.128, resetAt },
      limit7d: { usedRatio: 0.392, resetAt }
    } });
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '--');
    assert.equal(window.document.getElementById('ksb-month-fill').style.width, '0%');
    assert.equal(window.document.getElementById('ksb-month-reset').textContent, '');
  } finally {
    window.close();
  }
});

test('panel-app：周月并存时本周卡与本月卡同时显示，兼容 camelCase 与 snake_case 字段', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const resetAt = new Date(Date.now() + 20 * 86400e3).toISOString();

    push({ v: 1, type: 'quota', quota: {
      limit5h: { usedRatio: 0.06, resetAt },
      limit7d: { usedRatio: 0.0357, resetAt },
      monthTotal: { usedRatio: 0.6164, resetAt },
      monthCode: { usedRatio: 0.5088, resetAt }
    } });
    assert.equal(window.document.getElementById('ksb-week-label').textContent, '本周');
    assert.equal(window.document.getElementById('ksb-week-pct').textContent, '3%');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '61%');
    assert.ok(Math.abs(parseFloat(window.document.getElementById('ksb-month-fill').style.width) - 61.64) < 1e-6);

    push({ v: 1, type: 'quota', quota: {
      limit_5h: { used_ratio: 0.06, reset_time: resetAt },
      limit_7d: { used_ratio: 0.0357, reset_time: resetAt },
      limit_month_total: { used_ratio: 0.75, reset_time: resetAt }
    } });
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '75%');
    assert.equal(window.document.getElementById('ksb-month-fill').style.width, '75%');
  } finally {
    window.close();
  }
});

test('panel-app：钱包快照推送只更新余额，不清月卡也不误刷周卡显隐', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window);
    const push = (msg) => window.__kcm.push(msg);
    const resetAt = new Date(Date.now() + 20 * 86400e3).toISOString();
    const weekModule = () => window.document.querySelector('.ksb-module[data-module="quotaWeek"]');
    const walletMsg = (amount) => ({
      v: 1, type: 'quota', quota: { wallet: { status: 'STATUS_ACTIVE', balance: { amountLeft: amount } } },
      walletFetchedAt: new Date(Date.now() + 60_000).toISOString()
    });

    push({ v: 1, type: 'quota', quota: {
      limit5h: { usedRatio: 0.01, resetAt },
      monthTotal: { usedRatio: 0.4988, resetAt }
    } });
    assert.equal(weekModule().style.display, 'none');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '49%');

    push(walletMsg('99900000000'));
    assert.equal(weekModule().style.display, 'none');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '49%');
    assert.equal(window.localStorage.getItem('kimi-statusbar.has-week-quota'), '0');

    push({ v: 1, type: 'quota', quota: {
      limit5h: { usedRatio: 0.06, resetAt },
      limit7d: { usedRatio: 0.392, resetAt },
      monthTotal: { usedRatio: 0.6164, resetAt }
    } });
    assert.equal(weekModule().style.display, '');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '61%');

    push(walletMsg('88800000000'));
    assert.equal(weekModule().style.display, '');
    assert.equal(window.document.getElementById('ksb-week-pct').textContent, '39%');
    assert.equal(window.document.getElementById('ksb-month-pct').textContent, '61%');
    assert.equal(window.localStorage.getItem('kimi-statusbar.has-week-quota'), '1');
  } finally {
    window.close();
  }
});

test('panel-app：v4 默认底部全宽月卡加载时迁半宽并落盘 version 5，自定义槽位不动', async () => {
  const runWithConfig = async (storedConfig) => {
    const { window } = createPage();
    window.localStorage.setItem('kimi-statusbar.config', JSON.stringify(storedConfig));
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 10);
    window.__kcm.push({ v: 1, type: 'quota', quota: { monthTotal: { usedRatio: 0.5 } } });
    const widget = window.document.getElementById('ksb-widget');
    const monthModule = widget.querySelector('.ksb-module[data-module="quotaMonth"]');
    const result = {
      monthSpan2: monthModule.classList.contains('ksb-span-2'),
      stored: JSON.parse(window.localStorage.getItem('kimi-statusbar.config')),
      visibleMini: [...widget.querySelectorAll('.ksb-region-mini .ksb-module')]
        .filter((el) => el.style.display !== 'none')
        .map((el) => el.dataset.module)
    };
    window.close();
    return result;
  };

  // 默认底部全宽槽位 → 迁半宽、落到 5h 后并立即持久化 version: 5
  const migrated = await runWithConfig({
    version: 4,
    modules: {
      quotaMonth: { show: 'mini', span: 2, pace: false, resetFormat: 'absolute' }
    },
    orderMini: ['pet', 'quota5h', 'quotaWeek', 'quotaMonth']
  });
  assert.equal(migrated.monthSpan2, false);
  assert.deepEqual(migrated.visibleMini, ['pet', 'quota5h', 'quotaMonth']);
  assert.equal(migrated.stored.version, 5);
  assert.equal(migrated.stored.modules.quotaMonth.span, 1);
  assert.equal(migrated.stored.modules.quotaMonth.pace, false, '用户原有匀速开关偏好保留');
  assert.equal(migrated.stored.modules.quotaMonth.resetFormat, 'absolute');

  // 已把全宽月卡拖到非末尾槽位 → 宽度与顺序不动，但仍标记为 version: 5
  const custom = await runWithConfig({
    version: 4,
    modules: { quotaMonth: { show: 'mini', span: 2 } },
    orderMini: ['pet', 'quotaMonth', 'quota5h', 'quotaWeek']
  });
  assert.equal(custom.monthSpan2, true);
  assert.deepEqual(custom.stored.orderMini, ['pet', 'quotaMonth', 'quota5h', 'quotaWeek']);
  assert.equal(custom.stored.version, 5);
  assert.equal(custom.stored.modules.quotaMonth.span, 2);

  // v5 下用户手动改回的全宽 → 不被回改
  const manualFull = await runWithConfig({
    ...migrated.stored,
    modules: { ...migrated.stored.modules, quotaMonth: { ...migrated.stored.modules.quotaMonth, span: 2 } }
  });
  assert.equal(manualFull.monthSpan2, true);
  assert.equal(manualFull.stored.modules.quotaMonth.span, 2);
});

test('panel-app：预置 v3 老配置升级后原布局不动，底部补半宽月卡且忽略历史隐藏残留', async () => {
  const { window } = createPage();
  try {
    window.localStorage.setItem('kimi-statusbar.config', JSON.stringify({
      version: 3,
      modules: {
        quotaMonth: { show: 'hidden', span: 1 },
        input: { show: 'mini', span: 1 },
        cache: { show: 'hidden', span: 1 },
        usageChart: { show: 'hidden', span: 2 },
        quota5h: { show: 'hidden' }
      },
      orderFull: ['speed', 'output'],
      orderMini: ['pet', 'input', 'quotaWeek'],
      orderHidden: ['quotaMonth', 'quota5h']
    }));
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 10);

    const widget = window.document.getElementById('ksb-widget');
    const idsIn = (selector) => [...widget.querySelectorAll(selector)].map((el) => el.dataset.module);
    assert.deepEqual(idsIn('.ksb-region-full .ksb-module'), ['speed', 'output']);
    assert.deepEqual(idsIn('.ksb-region-mini .ksb-module'), ['pet', 'input', 'quotaWeek', 'quotaMonth']);
    assert.equal(widget.querySelector('.ksb-module[data-module="quota5h"]'), null);
    const monthModule = widget.querySelector('.ksb-module[data-module="quotaMonth"]');
    assert.ok(!monthModule.classList.contains('ksb-span-2'));

    window.__kcm.push({ v: 1, type: 'quota', quota: {
      monthTotal: { usedRatio: 0.5, resetAt: new Date(Date.now() + 86400e3).toISOString() }
    } });
    assert.equal(widget.querySelector('.ksb-module[data-module="quotaWeek"]').style.display, 'none');
    assert.equal(idsIn('.ksb-region-mini .ksb-module').at(-1), 'quotaMonth');
  } finally {
    window.close();
  }
});

test('panel-app：桌面宠物默认关闭，petConfig 控制启停与缩放', async () => {
  const { window } = createPage();
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.Image = class {
    set src(_value) {
      this.width = 1536;
      this.height = 1872;
      window.setTimeout(() => this.onload?.(), 0);
    }
  };
  try {
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    assert.ok(!window.document.querySelector('.codex-roam-pet'), '默认不启动桌面宠物');

    window.__kcm.push({ v: 1, type: 'petConfig', config: { enabled: true, activeId: 'pet-demo', scale: 100, revision: 1 } });
    await tick(window, 20);
    const pet = window.document.querySelector('.codex-roam-pet');
    assert.ok(pet, '开启后应创建宠物');
    assert.equal(pet.style.width, '138px');
    assert.equal(pet.style.height, '150px');
    assert.match(pet.style.backgroundImage, /active\.webp\?v=1/);

    window.__kcm.push({ v: 1, type: 'petConfig', config: { enabled: true, activeId: 'pet-demo', scale: 100, revision: 2, assetExt: 'png' } });
    await tick(window, 20);
    assert.match(window.document.querySelector('.codex-roam-pet').style.backgroundImage, /active\.png\?v=2/, 'PNG 配置应加载 PNG 运行素材');

    window.__kcm.push({ v: 1, type: 'petConfig', config: { enabled: true, activeId: 'pet-demo', scale: 150, revision: 1 } });
    await tick(window, 20);
    assert.equal(window.document.querySelectorAll('.codex-roam-pet').length, 1, '缩放应重建而非叠加宠物');
    assert.equal(window.document.querySelector('.codex-roam-pet').style.width, '207px');

    window.__kcm.push({ v: 1, type: 'petConfig', config: { enabled: false, activeId: 'pet-demo', scale: 150, revision: 2 } });
    assert.ok(!window.document.querySelector('.codex-roam-pet'), '关闭应立即移除宠物并保留素材');
  } finally {
    window.close();
  }
});

test('panel-app：速度与右上角 TTFT 同一步（对齐官方调试），≡ 菜单可切上轮总耗时并持久化', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js', { allowSyntheticGestures: true });
    await ready;
    await tick(window, 20);
    const push = (msg) => window.__kcm.push(msg);
    const text = (id) => window.document.getElementById(id).textContent;
    const usage = { inputOther: 100, inputCacheRead: 0, inputCacheCreation: 0, output: 200 };

    push({ v: 1, type: 'event', sessionId: 'ttft-menu-session', event: { type: 'turn.started', payload: { turnId: 't1' } } });
    push({ v: 1, type: 'event', event: {
      type: 'turn.step.completed',
      payload: { turnId: 't1', stepId: 't1.1', usage, llmStreamDurationMs: 2000, llmFirstTokenLatencyMs: 2500 }
    } });
    push({ v: 1, type: 'event', event: {
      type: 'turn.step.completed',
      payload: { turnId: 't1', stepId: 't1.2', usage: { ...usage, output: 400 }, llmStreamDurationMs: 2000, llmFirstTokenLatencyMs: 900 }
    } });
    push({ v: 1, type: 'event', event: { type: 'turn.ended', payload: { turnId: 't1', durationMs: 20000 } } });
    await tick(window, 1600);

    assert.equal(text('ksb-speed-val'), '200tok/s', '速度取最近一个主代理步骤的单步 TPS');
    assert.equal(text('ksb-duration-word'), 'TTFT', '速度右上角默认标签为 TTFT');
    assert.equal(text('ksb-duration-val'), '900ms', 'TTFT 与速度取自同一个 step');
    assert.ok(window.document.getElementById('ksb-speed-val').title.includes('400 tokens in 2.0s'));
    assert.equal(window.document.getElementById('ksb-duration-sub').hidden, false);
    assert.equal(text('ksb-duration-label'), '最近 TTFT');
    assert.equal(text('ksb-duration-value'), '900ms');

    const widget = window.document.getElementById('ksb-widget');
    widget.querySelector('.ksb-module[data-module="speed"]')
      .dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
    await tick(window, 560);
    widget.querySelector('.ksb-module[data-module="speed"] .ksb-module-badge')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    const menu = window.document.getElementById('ksb-edit-menu');
    assert.equal(menu.hidden, false, '速度模块 ≡ 菜单应打开');
    assert.ok(menu.querySelector('[data-kind="durationFormat"][data-value="ttft"].ksb-on'), '默认选中 TTFT');
    assert.ok(menu.querySelector('[data-kind="durationFormat"][data-value="total"]'), '菜单含上轮总耗时选项');

    menu.querySelector('[data-kind="durationFormat"][data-value="total"]')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(text('ksb-duration-word'), '上轮');
    assert.equal(text('ksb-duration-val'), '20.0s');
    assert.equal(text('ksb-duration-label'), '上轮耗时');
    assert.equal(text('ksb-duration-value'), '20.0s');
    const stored = JSON.parse(window.localStorage.getItem('kimi-statusbar.config'));
    assert.equal(stored.modules.speed.durationFormat, 'total');
    assert.equal(stored.modules.duration.durationFormat, 'total');

    push({ v: 1, type: 'event', event: { agent_id: 'agent-1', type: 'turn.ended', payload: { turnId: 'sub-turn', durationMs: 99000 } } });
    assert.equal(text('ksb-duration-val'), '20.0s', '子代理 turn.ended 不覆盖上轮总耗时');
    assert.equal(text('ksb-duration-value'), '20.0s');

    widget.querySelector('.ksb-module[data-module="duration"] .ksb-module-badge')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.ok(menu.querySelector('[data-kind="durationFormat"][data-value="total"].ksb-on'), '耗时模块菜单与速度菜单同步');
    menu.querySelector('[data-kind="durationFormat"][data-value="ttft"]')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(text('ksb-duration-val'), '900ms');
    assert.equal(text('ksb-duration-value'), '900ms');

    push({ v: 1, type: 'event', event: {
      type: 'turn.step.completed',
      payload: { turnId: 't2', stepId: 't2.1', usage, llmStreamDurationMs: 2000 }
    } });
    push({ v: 1, type: 'event', event: { type: 'turn.ended', payload: { turnId: 't2', durationMs: 5000 } } });
    assert.equal(text('ksb-speed-val'), '100tok/s', '新主代理步骤完成后速度实时刷新');
    assert.equal(text('ksb-duration-value'), '--', '该步无 TTFT 数据时显示空缺');
    assert.equal(window.document.getElementById('ksb-duration-sub').hidden, true, '无 TTFT 样本时右上角不拿总耗时冒充');
  } finally {
    window.close();
  }
});

test('panel-app（bridge）：重放与重复的 turn.ended 去重不重复累加耗时折线，重放样本带轮末标记', async () => {
  const { window } = createPage();
  try {
    setVisibleConfig(window);
    const ready = new Promise((resolve) => window.addEventListener('kcm:panel-ready', resolve));
    injectScript(window, 'dist/panel-app.js');
    await ready;
    await tick(window, 20);
    const push = (msg) => window.__kcm.push(msg);
    const durationPoints = () => window.document.querySelectorAll('#ksb-duration-spark .ksb-spark-pt').length;
    const usage = { inputOther: 100, inputCacheRead: 0, inputCacheCreation: 0, output: 200 };

    push({ v: 1, type: 'event', event: {
      type: 'turn.step.completed', kcmReplay: true, kcmReplayHistory: true,
      payload: { turnId: 't1', stepId: 't1.1', usage, llmStreamDurationMs: 2000, llmFirstTokenLatencyMs: 800 }
    } });
    const replayEnd = {
      v: 1, type: 'event',
      event: { type: 'turn.ended', kcmReplay: true, kcmReplayHistory: true, payload: { turnId: 't1', durationMs: 5000 } }
    };
    push(replayEnd);
    push(replayEnd); // 模拟 WS 重连后同一段历史快照再次重放

    assert.equal(durationPoints(), 1, '重放两轮次结束事件只记一条 turnDurations 样本');
    assert.ok(window.document.getElementById('ksb-speed-spark').innerHTML.includes('本轮结束'), '重放 turn.ended 给样本打上 turnEnd 轮末标记');

    // 实时同轮重复 turn.ended 也不重复累计
    push({ v: 1, type: 'event', event: { type: 'turn.ended', payload: { turnId: 't1', durationMs: 5000 } } });
    assert.equal(durationPoints(), 1, '实时重复 turn.ended 被轮次去重');

    // 新轮正常累计为 2 条
    push({ v: 1, type: 'event', event: { type: 'turn.ended', payload: { turnId: 't2', durationMs: 8000 } } });
    assert.equal(durationPoints(), 2, '新轮次 turn.ended 正常计入');
  } finally {
    window.close();
  }
});
