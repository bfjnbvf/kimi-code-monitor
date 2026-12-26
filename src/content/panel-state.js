/**
 * 面板状态容器
 *
 * 职责边界：
 * - 集中维护内容脚本的面板可变状态（metrics、样本、代理统计、子代理集合等）。
 * - 以单个导出对象实现跨模块共享，数组/对象身份在页面生命周期内保持稳定。
 * - 提供纯状态操作助手，不依赖 DOM / chrome API / WebSocket。
 */

import {
  getOwnKey,
  normalizeUsage,
  normalizeWidgetConfig,
  setOwnKey,
  totalInputTokens,
  decodeSpeed,
  SECONDARY_MODEL_PLACEHOLDER,
  toNonNegativeInteger
} from '../metrics.js';
import { t } from '../i18n.js';

// 会话内逐 step 样本与逐轮耗时样本只保留最近 50 条
const SESSION_SAMPLE_LIMIT = 50;

export function emptyAgentMetric() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
}

export const panel = {
  metrics: {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    lastDuration: 0,
    agentStatus: 'idle'
  },
  // 逐 step 样本：{ input, output, cachePct, speed, turnEnd? }，整宽模块的折线图数据源
  sessionSamples: [],
  // 逐轮耗时样本（上轮耗时模块的折线图数据源）
  turnDurations: [],
  // 当前会话按代理的计数器；'main' 为主代理，其余为子代理 id（agent-N）
  agentTotals: { main: emptyAgentMetric() },
  // 按「代理 × 模型」的拆分：agentModels[代理 id][模型名] = 该模型用量。
  // 键是原始模型名（子代理记录里可能是 __secondary__ 占位符），空串表示
  // 「归不到具体模型」（实时事件不带模型且本地汇总里也没有）。合计恒等于
  // agentTotals[代理 id]（见 seedSessionAgent / noteAgentUsage）。
  // 代理 id 与模型名均来自外部日志，模型字典一律用无原型对象。
  agentModels: { main: Object.create(null) },
  // 每个代理的「当前模型」：实时事件不带模型名时用量记到它头上，
  // 否则会凭空多出一行归不到模型的用量
  agentModelHint: Object.create(null),
  // 子代理显示顺序：按本会话首次出现排序；模型名来自 CLI 扫描的按代理汇总
  sessionAgentOrder: ['main'],
  // CLI 配置里的次级模型真名（config.toml [secondary_model]，需授权 .kimi-code 根目录）
  secondaryModelName: '',
  // 本地 CLI 扫描的按会话汇总（usage-daily.js 带来的 sessions 字段）：
  // 切会话时做恢复底数，键 session id
  cliSessionSummary: {},
  // 正在工作中的子代理（subagent.* 生命周期事件维护）
  activeSubagents: new Set(),

  // 模块配置（chrome.storage.local 加载前先用默认值）
  widgetConfig: normalizeWidgetConfig(null),
  // 面板 DOM 引用缓存（cacheElements 重建；渲染层只读）
  els: null,
  // 额度与余额的最近渲染值（结构重建后用于重绘）
  lastQuotaPct: { '5h': null, month: null },
  quotaResetAt: { '5h': null, month: null },
  lastMonthQuota: null,
  lastWallet: null,
  // 余额快照的写入时间（桌面端余额是快照制，悬停提示要标出它有多旧）
  lastWalletFetchedAt: '',
  // 本地 CLI 长期统计缓存与连接状态
  usageDailyCache: {},
  usageHourlyCache: {},
  cliUsageConnected: false,
  // 外部账户最近一次拉取结果
  externalProviders: [],
  // 客户端里配了、但面板查不到用量的供应商（未适配 / 没配 key / 托管账号）。
  // 按方案 B 不进常规列表，只在编辑模式的账户清单里列出来并标注原因。
  externalUnsupported: [],
  // 未授权时状态灯恒红（WS 断开优先显示未连接）
  quotaAuthRequired: false,
  // 本轮回答进行中（pet 域写，渲染层读）
  petTurnActive: false,
  // 缓存提醒（cache-hint.js 写，render/pet-panel 读）：
  // stage 只表达时间阶段；painted 表示宠物四槽当前由提醒接管
  cacheHint: { stage: 'idle', lastTouchAt: 0, painted: false }
};

// 显示名：主代理 / 子代理 1 / 子代理 2…（按本会话首次出现顺序）
export function agentDisplayName(agentId) {
  if (agentId === 'main') return t('主代理');
  const index = panel.sessionAgentOrder.indexOf(agentId);
  return index > 0 ? t('子代理 {index}', { index }) : t('子代理');
}

/** 模型名 → 显示名：占位符（子代理记录只写 `__secondary__`）回落到 CLI 配置的
 *  次级模型名；再去掉 kimi-code/ 与 kimi- 前缀，窄面板里尽量多保留可辨识部分。
 *  空串表示「归不到具体模型」，原样返回空——由渲染层给「主代理/子代理」兜底文案。 */
export function modelDisplayName(model) {
  const name = typeof model === 'string' ? model.trim() : '';
  if (name !== SECONDARY_MODEL_PLACEHOLDER) {
    return name ? String(name).replace(/^kimi-code\//, '').replace(/^kimi-/, '') : '';
  }
  const fallback = panel.secondaryModelName || '';
  return fallback ? String(fallback).replace(/^kimi-code\//, '').replace(/^kimi-/, '') : '';
}

// 展示排序用的量：输入（含缓存读）+ 输出，与代理合计同口径
function metricWeight(metric) {
  return totalInputTokens(metric) + toNonNegativeInteger(metric?.outputTokens);
}

/** 该代理用得最多的模型（编辑模式里给代理行标注用） */
export function agentModelLabel(agentId) {
  const models = getOwnKey(panel.agentModels, agentId) || {};
  const top = Object.entries(models).sort((a, b) => metricWeight(b[1]) - metricWeight(a[1]))[0];
  return modelDisplayName(top ? top[0] : '');
}

/** 该代理的展示行：一个模型一行、用量大的在前，绝不合并——同一个代理中途换过
 *  模型是多行，同一个模型的多个子代理也各占一行（键是代理 id）。
 *  模型信息缺失（只有实时累计、汇总里没有）时给一行兜底，用量取代理合计，
 *  保证「各行之和 == 代理合计」这个不变式在渲染侧也成立。 */
export function agentModelRows(agentId) {
  const rows = Object.entries(getOwnKey(panel.agentModels, agentId) || {})
    .map(([model, totals]) => ({ model, totals }))
    .sort((a, b) => metricWeight(b.totals) - metricWeight(a.totals));
  if (rows.length) return rows;
  return [{ model: '', totals: getOwnKey(panel.agentTotals, agentId) || emptyAgentMetric() }];
}

/** 「子代理」模块的展示行：**同一个模型（按显示名）的多个子代理合并成一行**
 * （用量求和、成员代理 id 按出现序收集），用量大的组在前。隐藏的代理（编辑模式
 * ≡ 菜单里关掉的）整组不计入——用量与计数都从该模型行消失。
 *
 * 分组键用**显示名**（modelDisplayName 的输出）而不是原始模型名：'kimi-k2' 与
 * 'kimi-code/k2' 剥前缀后同形、`__secondary__` 有次级模型真名时也该归到真名组
 * ——用户眼里它们就是同一个模型，分成两行反而看不出来。modelDisplayName 对自身
 * 输出幂等，渲染层直接拿 group.label 用，不再二次转换。
 *
 * 与 agentModelRows 的关系：那份仍是「代理 × 模型」的逐行真相（面板计数、
 * 编辑菜单、本地汇总都读它，一行都不合并）；这里只服务展示——子代理 id 是
 * 会话日志里的代理目录名（agent-1/agent-2…），同一个模型开 200 个实例逐行
 * 渲染就是 200 行，模型维度的汇总被彻底埋掉。合并只发生在这一处。 */
export function subagentModelGroups(hiddenAgents = []) {
  const hidden = new Set(hiddenAgents);
  const groups = new Map();
  for (const agentId of panel.sessionAgentOrder) {
    if (agentId === 'main' || hidden.has(agentId)) continue;
    for (const { model, totals } of agentModelRows(agentId)) {
      const label = modelDisplayName(model);
      let group = groups.get(label);
      if (!group) {
        group = { label, totals: emptyAgentMetric(), agents: [] };
        groups.set(label, group);
      }
      addIntoAgentMetric(group.totals, totals);
      group.agents.push(agentId);
    }
  }
  return [...groups.values()].sort((a, b) => metricWeight(b.totals) - metricWeight(a.totals));
}

/** 本地汇总的桶（{input 含缓存, output, cacheRead}）→ 面板内的代理计数
 *  （{inputTokens 只记非缓存, …}）。换算只在这一处做：换算了两次就是把缓存
 *  算两遍，两边相加必然虚高。 */
function bucketToAgentMetric(bucket) {
  const cacheReadTokens = toNonNegativeInteger(bucket?.cacheRead);
  return {
    inputTokens: Math.max(0, toNonNegativeInteger(bucket?.input) - cacheReadTokens),
    outputTokens: toNonNegativeInteger(bucket?.output),
    cacheReadTokens,
    cacheCreationTokens: 0
  };
}

function addIntoAgentMetric(target, source) {
  target.inputTokens += toNonNegativeInteger(source?.inputTokens);
  target.outputTokens += toNonNegativeInteger(source?.outputTokens);
  target.cacheReadTokens += toNonNegativeInteger(source?.cacheReadTokens);
  target.cacheCreationTokens += toNonNegativeInteger(source?.cacheCreationTokens);
  return target;
}

export function registerSessionAgent(agentId) {
  if (!getOwnKey(panel.agentTotals, agentId)) {
    setOwnKey(panel.agentTotals, agentId, emptyAgentMetric());
  }
  if (!getOwnKey(panel.agentModels, agentId)) {
    setOwnKey(panel.agentModels, agentId, Object.create(null));
  }
  if (!panel.sessionAgentOrder.includes(agentId)) panel.sessionAgentOrder.push(agentId);
  return panel.agentTotals[agentId];
}

/** 用本地汇总（wire.jsonl 扫描）里的某个代理覆盖面板上的该代理：
 *  按模型拆分与代理合计一起装，合计 = Σ 各模型。 */
export function seedSessionAgent(agentId, buckets) {
  const models = Object.create(null);
  const total = emptyAgentMetric();
  for (const [model, bucket] of Object.entries(buckets || {})) {
    const cell = bucketToAgentMetric(bucket);
    setOwnKey(models, model, cell);
    addIntoAgentMetric(total, cell);
  }
  setOwnKey(panel.agentModels, agentId, models);
  setOwnKey(panel.agentTotals, agentId, total);
  registerSessionAgent(agentId);
  // 当前模型 = 用量最大者：实时事件不带模型名时记到它头上
  const top = Object.entries(models).sort((a, b) => metricWeight(b[1]) - metricWeight(a[1]))[0];
  if (top) setOwnKey(panel.agentModelHint, agentId, top[0]);
}

/** 实时用量落桶并累计该代理合计：优先事件自带的模型名，其次该代理的当前模型，
 *  最后用空键（渲染层按「归不到具体模型」兜底显示）。 */
export function noteAgentUsage(agentId, model, usage) {
  registerSessionAgent(agentId);
  const named = typeof model === 'string' && model.trim() ? model.trim() : '';
  if (named) setOwnKey(panel.agentModelHint, agentId, named);
  const key = named || getOwnKey(panel.agentModelHint, agentId) || '';
  const models = panel.agentModels[agentId];
  let cell = getOwnKey(models, key);
  if (!cell) cell = setOwnKey(models, key, emptyAgentMetric());
  addIntoAgentMetric(cell, usage);
  addIntoAgentMetric(panel.agentTotals[agentId], usage);
  return cell;
}

// 两个额度模块全部隐藏且余额也隐藏时暂停拉取（额度预警通知也随之停用），恢复显示即恢复
export function quotaPollingWanted() {
  const modules = panel.widgetConfig.modules;
  const quotaVisible = ['quota5h', 'quotaMonth'].some(
    (id) => modules[id]?.show !== 'hidden'
  );
  // 余额现在是两个数据位的一种口径（stat === 'balance' 才真的显示余额），
  // 与宠物模块的判定同口径
  const balanceVisible = modules.header?.show !== 'hidden' && modules.header?.stat === 'balance';
  const petBalanceVisible =
    modules.pet?.show !== 'hidden' && modules.pet?.stat === 'balance';
  return quotaVisible || balanceVisible || petBalanceVisible;
}

function sampleTimingFields(payload, outputTokens) {
  const timing = payload.llmTiming && typeof payload.llmTiming === 'object' ? payload.llmTiming : payload;
  const streamDuration = payload.llmStreamDurationMs ?? timing.llmStreamDurationMs;
  const speed = decodeSpeed(outputTokens, streamDuration);
  const rawTtft = Number(payload.llmFirstTokenLatencyMs ?? timing.llmFirstTokenLatencyMs);
  const ttft = Number.isFinite(rawTtft) && rawTtft >= 0 && (payload.llmFirstTokenLatencyMs ?? timing.llmFirstTokenLatencyMs) != null ? rawTtft : null;
  const outMs = Number.isFinite(Number(streamDuration)) ? Number(streamDuration) : null;
  return { speed, ttft, outMs };
}

// 记录本步样本（折线图数据源，实时与重放共用）；速度/命中率/TTFT 无法计算时为 null
export function pushStepSample(payload, agentId = 'main') {
  const usage = normalizeUsage(payload.usage || payload.token_usage);
  const { speed, ttft, outMs } = sampleTimingFields(payload, usage.outputTokens);
  const stepInput = totalInputTokens(usage);
  panel.sessionSamples.push({
    agentId,
    stepId: payload.stepId || payload.uuid || '',
    turnId: payload.turnId || '',
    ordinal: Number.isFinite(Number(payload.ordinal)) ? Number(payload.ordinal) : null,
    input: stepInput,
    output: usage.outputTokens,
    cachePct: stepInput > 0 ? (usage.cacheReadTokens / stepInput) * 100 : null,
    speed,
    ttft,
    outMs
  });
  if (panel.sessionSamples.length > SESSION_SAMPLE_LIMIT) panel.sessionSamples.shift();
}

/** 迟到计时只回填已存在样本的速度/TTFT/流式耗时，不新增样本也不改任何 token 计数 */
export function updateStepSampleTiming(payload, agentId = 'main') {
  const stepId = payload?.stepId || payload?.uuid || '';
  if (!stepId) return false;
  let sample = null;
  for (let i = panel.sessionSamples.length - 1; i >= 0; i -= 1) {
    const candidate = panel.sessionSamples[i];
    if (candidate.stepId === stepId && (candidate.agentId || 'main') === agentId) {
      sample = candidate;
      break;
    }
  }
  if (!sample) return false;
  const { speed, ttft, outMs } = sampleTimingFields(payload, sample.output);
  if (speed === null && ttft === null && outMs === null) return false;
  if (speed !== null || outMs !== null) {
    if (outMs !== null) sample.outMs = outMs;
    if (speed !== null) sample.speed = speed;
  }
  if (ttft !== null) sample.ttft = ttft;
  return true;
}

// 重放的轮次结束：只记耗时样本与轮末标记，不播 Stars、不动状态
export function pushReplayedTurnDuration(payload) {
  const duration = Number(payload.durationMs ?? payload.duration_ms ?? payload.duration);
  if (Number.isFinite(duration) && duration > 0) {
    panel.metrics.lastDuration = duration;
    panel.turnDurations.push(duration);
    if (panel.turnDurations.length > SESSION_SAMPLE_LIMIT) panel.turnDurations.shift();
  }
  const lastSample = panel.sessionSamples[panel.sessionSamples.length - 1];
  if (lastSample) lastSample.turnEnd = true;
}

// 标记折线图最后一个 step 为轮次结束节点
export function markLastSampleTurnEnd() {
  const lastSample = panel.sessionSamples[panel.sessionSamples.length - 1];
  if (lastSample) lastSample.turnEnd = true;
}

// 记录本轮耗时样本（实时 turn.ended 用）
export function recordTurnDuration(duration) {
  panel.metrics.lastDuration = duration;
  panel.turnDurations.push(duration);
  if (panel.turnDurations.length > SESSION_SAMPLE_LIMIT) panel.turnDurations.shift();
}

// 清空按「代理 × 模型」的拆分与当前模型标记（两者是同一份状态的两半）。
// 原地清键、不换对象：渲染层持有的是这里的长生命周期对象引用
function clearAgentModels() {
  Object.keys(panel.agentModels).forEach((key) => delete panel.agentModels[key]);
  setOwnKey(panel.agentModels, 'main', Object.create(null));
  Object.keys(panel.agentModelHint).forEach((key) => delete panel.agentModelHint[key]);
}

/** 清空本会话的代理维度（合计、按模型拆分、当前模型、显示顺序），
 *  回到「只有主代理、全零」的初始态。切会话/重置面板/清历史三处共用。 */
export function resetSessionAgents() {
  Object.keys(panel.agentTotals).forEach((key) => delete panel.agentTotals[key]);
  setOwnKey(panel.agentTotals, 'main', emptyAgentMetric());
  panel.sessionAgentOrder.length = 0;
  panel.sessionAgentOrder.push('main');
  clearAgentModels();
}

// 清空会话历史（折线、代理统计），用于快照失败或切会话后的本地恢复
export function clearSessionHistory() {
  panel.metrics.lastDuration = 0;
  panel.sessionSamples.length = 0;
  panel.turnDurations.length = 0;
  resetSessionAgents();
}

// 重置面板数值（保留游标），用于无本地底数的新会话
export function resetMetrics() {
  panel.metrics.inputTokens = 0;
  panel.metrics.outputTokens = 0;
  panel.metrics.cacheReadTokens = 0;
  panel.metrics.cacheCreationTokens = 0;
  panel.metrics.lastDuration = 0;
  panel.metrics.agentStatus = 'idle';
  // 游标不在这里重置：startSession 已统一归零，
  // 空壳快照/快照失败只是数据不可用，不能据此把游标打回 0 触发全量重放
  panel.sessionSamples.length = 0;
  panel.turnDurations.length = 0;
  resetSessionAgents();
}
