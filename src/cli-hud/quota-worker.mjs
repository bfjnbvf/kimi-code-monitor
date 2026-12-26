/**
 * 独立额度采集：本机服务优先，官方接口兜底；复用仓库鉴权和统计函数。
 * Separate quota worker: prefer local Kimi, fall back to the official API, reuse repository helpers.
 * 令牌只进请求头，缓存只有额度与时间。 / Tokens stay in headers; cache only quota and timestamps.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { kapToken } from '../kap-auth.mjs';
import { quotaPercentage } from '../metrics.js';
import { isMonthlyPlan, monthlyQuota } from '../quota-plans.js';

export const INSTANCE_HEARTBEAT_MAX_AGE_MS = 90_000;
const MAX_CLOCK_SKEW_MS = 30_000;

export function isFreshHeartbeat(heartbeatAt, now = Date.now()) {
  const ts = Number(heartbeatAt);
  return Number.isFinite(ts) && ts > 0 && now - ts <= INSTANCE_HEARTBEAT_MAX_AGE_MS && ts - now <= MAX_CLOCK_SKEW_MS;
}

function matchesServerId(body, expectedServerId) {
  if (typeof expectedServerId !== 'string' || !expectedServerId) return false;
  return body?.data?.server_id === expectedServerId;
}

function isKimiProcessCommand(command) {
  return /kimi/i.test(String(command || '').replace(/\\x20/g, ' '));
}

function posixProcessCommand(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 }).trim();
  } catch {
    return '';
  }
}

/** 校验端口当前监听进程：必须提供注册实例的有效 pid 并精确匹配，且进程命令行属于 Kimi。 */
export function inspectKapListener(port, expectedPid) {
  if (!Number.isInteger(expectedPid) || expectedPid <= 0) return { ok: false };
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      const pids = new Set();
      for (const line of out.split('\n')) {
        const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line.trim());
        if (m && Number(m[1]) === port) pids.add(Number(m[2]));
      }
      if (!pids.has(expectedPid)) return { ok: false };
      const task = execFileSync('tasklist', ['/FI', `PID eq ${expectedPid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      return { ok: isKimiProcessCommand(task), pid: expectedPid };
    }
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pcn'], { encoding: 'utf8', timeout: 3000 });
    const listeners = [];
    let current = null;
    for (const line of out.split('\n')) {
      const tag = line[0];
      const value = line.slice(1);
      if (tag === 'p') {
        current = { pid: Number(value), command: '', addresses: [] };
        listeners.push(current);
      } else if (current && tag === 'c') current.command = value;
      else if (current && tag === 'n') current.addresses.push(value);
    }
    for (const listener of listeners) {
      if (listener.pid !== expectedPid) continue;
      if (!listener.addresses.some((addr) => addr.endsWith(`:${port}`))) continue;
      if (isKimiProcessCommand(listener.command) || isKimiProcessCommand(posixProcessCommand(listener.pid))) {
        return { ok: true, pid: listener.pid };
      }
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function isKimiSpaShell(text) {
  const html = String(text || '');
  return /<title>\s*Kimi Code\s*<\/title>/i.test(html) && /src=["']\/boot\.js(?:[?#][^"']*)?["']/i.test(html);
}

export async function probeLocalKap(port, expectedServerId, home, fetchFn = fetch, timeoutMs = 1200, options = {}) {
  if (!Number.isInteger(options.expectedPid) || options.expectedPid <= 0) return null;
  if (typeof expectedServerId !== 'string' || !expectedServerId) return null;
  const inspectListener = options.inspectListener || inspectKapListener;
  const ownership = await inspectListener(port, options.expectedPid);
  if (!ownership?.ok) return null;
  const base = `http://127.0.0.1:${port}`;
  const metaUrl = `${base}/api/v1/meta`;
  const probe = await fetchFn(metaUrl, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (probe.status === 200) {
    const body = await probe.json().catch(() => null);
    return matchesServerId(body, expectedServerId) ? { headers: {}, serverId: body.data.server_id } : null;
  }
  if (probe.status !== 401) return null;
  const challenge = await probe.json().catch(() => null);
  if (challenge?.code !== 40101) return null;
  // 40101 可被同端口其他服务模仿；发送令牌前必须再核对未授权的 Kimi SPA 外壳与端口属主。
  const shell = await fetchFn(`${base}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!shell.ok || !isKimiSpaShell(await shell.text().catch(() => ''))) return null;
  const token = kapToken(home);
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token}` };
  const verified = await fetchFn(metaUrl, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  if (!verified.ok) return null;
  const body = await verified.json().catch(() => null);
  return matchesServerId(body, expectedServerId) ? { headers, serverId: body.data.server_id } : null;
}

export function normalizeQuota(body) {
  // 兼容三种接口结构；空值不算 0%。 / Accept three response shapes; missing data is not zero usage.
  const managed = body?.data?.quota?.usages;
  const modern = body?.usages;
  const entry = (raw, ratioKey, resetKey) => {
    if (!raw || raw[ratioKey] == null || raw[ratioKey] === '') return null;
    const ratio = Number(raw[ratioKey]);
    return Number.isFinite(ratio) && ratio >= 0
      ? { percent: Math.min(100, ratio * 100), resetAt: typeof raw[resetKey] === 'string' ? raw[resetKey] : null } : null;
  };
  const legacy = detail => {
    const percent = quotaPercentage(detail);
    return percent == null ? null : { percent: Math.max(0, Math.min(100, percent)), resetAt: typeof detail.resetTime === 'string' ? detail.resetTime : null };
  };
  const fiveHour = entry(managed?.limit5h, 'usedRatio', 'resetAt')
    || entry(modern?.limit_5h, 'used_ratio', 'reset_time')
    || legacy(body?.limits?.find?.(item => Number(item?.window?.duration) === 300)?.detail);
  const rawMonth = monthlyQuota(managed) || monthlyQuota(modern);
  const month = rawMonth ? {
    percent: Math.min(100, rawMonth.usedRatio * 100), resetAt: rawMonth.resetAt
  } : null;
  // 月套餐远端响应仍带顶层 usage 占位（limit=100, remaining=100），不当周额度回退。
  const week = entry(managed?.limit7d, 'usedRatio', 'resetAt')
    || entry(modern?.limit_7d, 'used_ratio', 'reset_time')
    || (month ? null : legacy(body?.usage));
  const period = isMonthlyPlan(managed) || isMonthlyPlan(modern) ? 'month' : 'week';
  return fiveHour || week || month ? { fiveHour, week, month, period } : null;
}

export async function fetchQuota(home, fetchFn = fetch, options = {}) {
  // 注入 fetch 以离线测试。 / Inject fetch for offline tests.
  const overallBudgetMs = Number.isFinite(options.overallBudgetMs) ? options.overallBudgetMs : 15_000;
  const deadline = Date.now() + overallBudgetMs;
  let names = [];
  const instances = path.join(home, 'server', 'instances');
  try { names = fs.readdirSync(instances).filter(name => name.endsWith('.json')); } catch { /* CLI-only install */ }
  for (const name of names.slice(0, 8)) {
    if (Date.now() >= deadline) break;
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(instances, name), 'utf8'));
      const { port } = instance;
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (!isFreshHeartbeat(instance.heartbeat_at)) continue;
      if (!Number.isInteger(instance.pid) || instance.pid <= 0) continue;
      if (typeof instance.server_id !== 'string' || !instance.server_id) continue;
      const expectedPid = instance.pid;
      const session = await probeLocalKap(port, instance.server_id, home, fetchFn, 1200, {
        expectedPid,
        inspectListener: options.inspectListener
      });
      if (!session) continue;
      const response = await fetchFn(`http://127.0.0.1:${port}/api/v1/oauth/usage`, {
        headers: session.headers, signal: AbortSignal.timeout(1200), redirect: 'error',
      });
      if (!response.ok) continue;
      const quota = normalizeQuota(await response.json());
      if (quota) return { status: 'ok', source: 'local-kimi', quota };
    } catch { /* proceed to the official authenticated endpoint */ }
  }
  let token;
  try { token = JSON.parse(fs.readFileSync(path.join(home, 'credentials', 'kimi-code.json'), 'utf8')).access_token; } catch { /* no login */ }
  if (typeof token !== 'string' || !token) return { status: 'auth_required', quota: null };
  let region = '';
  try { region = fs.readFileSync(path.join(home, 'region'), 'utf8').trim(); } catch { /* mainland default */ }
  const base = (process.env.KIMI_CODE_BASE_URL || (region === 'global' ? 'https://api.kimi.ai/coding/v1' : 'https://api.kimi.com/coding/v1')).replace(/\/+$/, '');
  // 令牌只发授权的官方地址。 / Send tokens only to authorized official origins, without redirects.
  if (!['https://api.kimi.com/coding/v1', 'https://api.kimi.ai/coding/v1'].includes(base)) return { status: 'unsupported_endpoint', quota: null };
  try {
    const remainingMs = Math.max(500, Math.min(8000, deadline - Date.now()));
    const response = await fetchFn(`${base}/usages`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(remainingMs), redirect: 'error',
    });
    if (response.status === 401 || response.status === 403) return { status: 'auth_required', quota: null };
    if (!response.ok) return { status: 'unavailable', quota: null };
    const quota = normalizeQuota(await response.json());
    return { status: quota ? 'ok' : 'no_quota', source: 'official-kimi', quota };
  } catch { return { status: 'offline', quota: null }; }
}

function releaseOwnedLock(directory, token) {
  if (!token) return;
  const lockFile = path.join(directory, 'quota-refresh.lock');
  try {
    const raw = fs.readFileSync(lockFile, 'utf8');
    let currentToken = raw;
    try { currentToken = JSON.parse(raw)?.token; } catch { /* legacy plain-text lock */ }
    if (currentToken === token) fs.unlinkSync(lockFile);
  } catch { /* already released or replaced */ }
}

export async function refreshQuota(home, options = {}) {
  const lockToken = typeof options === 'string' ? options : options?.lockToken || '';
  const directory = path.join(home, 'hud', 'kimi-code-monitor');
  const file = path.join(directory, 'quota.json');
  fs.mkdirSync(directory, { recursive: true });
  let previous;
  try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first refresh */ }
  try {
    const result = await fetchQuota(home);
    const now = Date.now();
    const canKeep = ['offline', 'unavailable'].includes(result.status) && previous?.quota && now - previous.fetchedAt < 300000;
    // 断网可用 5 分钟旧值；认证失败清空。 / Retain offline values for 5 minutes; clear on auth failure.
    const state = { schema: 1, ...result, updatedAt: now,
      fetchedAt: result.quota || result.status === 'no_quota' ? now : canKeep ? previous.fetchedAt : null,
      quota: result.quota || (canKeep ? previous.quota : null) };
    const temp = `${file}.${process.pid}.tmp`;
    // 原子替换，避免半份 JSON。 / Replace atomically to avoid partial JSON reads.
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temp, file);
    return state;
  } finally {
    // 只释放与本次 token 匹配的锁：他人接管的新锁或手动调用时绝不误删。
    releaseOwnedLock(directory, lockToken);
  }
}

export async function quotaMain() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--home');
  const tokenAt = args.indexOf('--lock-token');
  const home = at >= 0 ? args[at + 1] : process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
  const lockToken = tokenAt >= 0 ? args[tokenAt + 1] || '' : '';
  process.env.KIMI_CODE_HOME = home;
  try { console.log(JSON.stringify(await refreshQuota(home, { lockToken }))); }
  catch { console.error('Quota cache could not be refreshed.'); process.exitCode = 1; }
}
