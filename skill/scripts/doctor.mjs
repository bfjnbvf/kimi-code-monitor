#!/usr/bin/env node
/**
 * KCM 面板外部级自检（跨平台：macOS / Windows，Node ≥16）。
 * 只读检查，不改任何文件。输出 PASS/FAIL/WARN 逐项结论 + 建议动作，
 * 供 Agent（技能 doctor.md）解读。应用发现由共享模块负责，其余平台差异集中在客户端版本读取。
 *
 * 用法：node doctor.mjs [--app <客户端目录>]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { kapToken } from '../../src/kap-auth.mjs';
import { appRootCandidates, distDirOf } from '../../src/client-app.mjs';

const BACKUP_SUFFIX = '.bak-kcm';
const LOADER_SRC = '/kcm/loader.js';
const DEFAULT_STATUS_TIMEOUT_MS = 60_000;
const EXCLUDED_FROM_HASH = new Set(['usage-daily.js', 'usage-daily-version.js', 'wallet.js', 'fetch-wallet.mjs']);

/* ---------- 平台差异 ---------- */

function readClientVersion(appRoot) {
  try {
    if (process.platform === 'darwin') {
      const plist = fs.readFileSync(path.join(appRoot, 'Contents', 'Info.plist'), 'utf8');
      const m = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
      return m ? m[1] : '?';
    }
    if (process.platform === 'win32') {
      const exe = fs.readdirSync(appRoot).find((f) => f.toLowerCase().endsWith('.exe'));
      if (!exe) return '?';
      const exePath = path.join(appRoot, exe).replace(/'/g, "''");
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `(Get-Item '${exePath}').VersionInfo.ProductVersion`],
        { timeout: 8000, windowsHide: true }
      );
      return String(out).trim() || '?';
    }
  } catch (error) {
    // 取不到不阻断自检
  }
  return '?';
}

/* ---------- 公共检查 ---------- */

export function payloadHash(root) {
  const files = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relPath);
      else if (!EXCLUDED_FROM_HASH.has(entry.name) && relPath !== 'pet' && !relPath.startsWith('pet/')) files.push(relPath);
    }
  };
  walk(root, '');
  const lines = files
    .map((rel) => `${crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex')}  ./${rel}`)
    .sort((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
  return crypto.createHash('sha256').update(lines.map((l) => `${l}\n`).join('')).digest('hex').slice(0, 8);
}

export const INSTANCE_HEARTBEAT_MAX_AGE_MS = 90_000;
const MAX_CLOCK_SKEW_MS = 30_000;
const MAX_PROBE_BODY_BYTES = 64 * 1024;

export function isFreshHeartbeat(heartbeatAt, now = Date.now()) {
  const ts = Number(heartbeatAt);
  return Number.isFinite(ts) && ts > 0 && now - ts <= INSTANCE_HEARTBEAT_MAX_AGE_MS && ts - now <= MAX_CLOCK_SKEW_MS;
}

function httpRequest(port, urlPath, { headers = {}, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs, headers }, (res) => {
      const status = res.statusCode || 0;
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        if (total >= MAX_PROBE_BODY_BYTES) return;
        total += chunk.length;
        chunks.push(chunk.subarray(0, Math.max(0, MAX_PROBE_BODY_BYTES - (total - chunk.length))));
      });
      res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => resolve({ status, body: '' }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '' }); });
    req.on('error', () => resolve({ status: 0, body: '' }));
  });
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function statusTimeoutMs(env = process.env) {
  const explicit = Number(env.KCM_DOCTOR_STATUS_TIMEOUT_MS);
  if (Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  const adapter = Number(env.KCM_ADAPTER_TIMEOUT_MS);
  if (Number.isFinite(adapter) && adapter > 0) return Math.min(Math.floor(adapter), DEFAULT_STATUS_TIMEOUT_MS);
  return DEFAULT_STATUS_TIMEOUT_MS;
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

/** 端口属主、未授权 /api/v1/meta 与 / SPA 外壳全部确认是 kap-server 后，才读取并发送 server.token 复核。 */
export async function probeKap(port, expectedServerId, home, requestFn = httpRequest, options = {}) {
  if (!Number.isInteger(options.expectedPid) || options.expectedPid <= 0) return null;
  if (typeof expectedServerId !== 'string' || !expectedServerId) return null;
  const inspectListener = options.inspectListener || inspectKapListener;
  const ownership = await inspectListener(port, options.expectedPid);
  if (!ownership?.ok) return null;
  const probe = await requestFn(port, '/api/v1/meta');
  if (probe.status === 200) {
    const body = parseJson(probe.body);
    return matchesServerId(body, expectedServerId) ? { headers: {}, serverId: body.data.server_id } : null;
  }
  if (probe.status !== 401) return null;
  if (parseJson(probe.body)?.code !== 40101) return null;
  const shell = await requestFn(port, '/');
  if (shell.status !== 200 || !isKimiSpaShell(shell.body)) return null;
  const token = kapToken(home);
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token}` };
  const verified = await requestFn(port, '/api/v1/meta', { headers });
  if (verified.status !== 200) return null;
  const body = parseJson(verified.body);
  return matchesServerId(body, expectedServerId) ? { headers, serverId: body.data.server_id } : null;
}

/* ---------- 主流程 ---------- */

async function main() {
  let pass = 0;
  let fail = 0;
  let warn = 0;
  const ok = (msg) => { console.log(`PASS  ${msg}`); pass += 1; };
  const bad = (msg) => { console.log(`FAIL  ${msg}`); fail += 1; };
  const warnFn = (msg) => { console.log(`WARN  ${msg}`); warn += 1; };

  // --app 覆盖（可选）
  let appArg = '';
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--app') appArg = args[(i += 1)] || '';
    else if (args[i].startsWith('--app=')) appArg = args[i].slice(6);
    else if (!args[i].startsWith('-')) appArg = args[i];
  }

  // 1. 客户端与补丁目录
  let app = appArg || '';
  if (!app || !fs.existsSync(path.join(distDirOf(app), 'index.html'))) {
    app = appRootCandidates().find((c) => fs.existsSync(path.join(distDirOf(c), 'index.html'))) || '';
  }
  if (!app) {
    bad('未找到 Kimi Code 桌面客户端（含 desktop-dist 的应用包）');
    console.log('建议：确认客户端已安装；若装在其他位置，用 --app 参数指定');
    process.exitCode = 1;
    return;
  }
  ok(`客户端：${app}`);
  const dist = distDirOf(app);
  const vib = path.join(dist, 'kcm');
  const home = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
  console.log(`INFO  客户端版本：${readClientVersion(app)}`);

  let componentEntries = null;
  let componentStatusError = null;
  const componentStatusTimeout = statusTimeoutMs();
  try {
    const output = execFileSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'kcmctl.mjs'), 'status', '--json', '--offline', '--app', app], {
      encoding: 'utf8',
      env: { ...process.env, KCM_NO_MIGRATE: '1' },
      maxBuffer: 4 * 1024 * 1024,
      timeout: componentStatusTimeout,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    componentEntries = JSON.parse(output).components || {};
  } catch (error) {
    const timedOut = error?.code === 'ETIMEDOUT' || error?.signal === 'SIGKILL';
    componentStatusError = timedOut
      ? new Error(`kcmctl status 超时（上限 ${componentStatusTimeout}ms）或被终止：${error.message}`)
      : error;
  }
  let installedPanelStatus = '';
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(home, 'kcm', 'installed.json'), 'utf8'));
    installedPanelStatus = ledger?.components?.panel?.status || '';
  } catch (error) { /* installed.json 不存在或不可读时按实际状态判断 */ }
  const panelClosedExpected = installedPanelStatus === 'disabled'
    || (!installedPanelStatus && componentEntries?.panel?.actual?.status === 'disabled');

  // 2. 补丁文件完整性
  if (!fs.existsSync(vib)) {
    bad(`补丁目录不存在（${vib}）——面板未安装，或客户端更新后补丁被清除`);
    console.log('建议：重跑安装流程（install.md）');
  }
  for (const f of ['loader.js', 'panel-app.js', 'content.css', 'rive/rive.js', 'rive/rive.wasm']) {
    if (fs.existsSync(vib) && fs.statSync(path.join(vib, f)).size > 0) ok(`文件存在：${f}`);
    else bad(`文件缺失或为空：${f}（建议重装）`);
  }
  if (fs.existsSync(path.join(vib, 'VERSION'))) ok(`补丁版本：${fs.readFileSync(path.join(vib, 'VERSION'), 'utf8').trim()}`);
  else warnFn('补丁无版本标记（较老版本，建议重装升级）');

  // 3. index.html 注入标签与缓存参数一致性
  const html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
  const tag = html.match(/kcm\/loader\.js\?v=[a-f0-9]*/)?.[0] || '';
  if (!tag) {
    if (panelClosedExpected) ok('面板已关闭，index.html 无 loader 注入标签符合关闭预期');
    else {
      bad('index.html 无 loader 注入标签——补丁未生效');
      console.log('建议：重跑安装流程');
    }
  } else if (fs.existsSync(path.join(dist, `index.html${BACKUP_SUFFIX}`))) {
    ok(`注入标签存在（${tag}），原始备份在场`);
  } else {
    warnFn('注入标签存在，但原始备份缺失（卸载时只能删标签无法整体还原）');
  }
  if (tag && fs.existsSync(vib)) {
    const expect = payloadHash(vib);
    const actual = tag.split('v=')[1];
    if (expect === actual) ok(`缓存参数与载荷哈希一致（${actual}）`);
    else {
      bad(`缓存参数过期（页面 v=${actual}，实际载荷 v=${expect}）——客户端可能加载旧缓存`);
      console.log('建议：重跑安装流程刷新标签');
    }
  }

  // 4. 数据文件
  const daily = path.join(vib, 'usage-daily.js');
  if (fs.existsSync(daily) && fs.statSync(daily).size > 0) {
    if (fs.readFileSync(daily, 'utf8').slice(0, 40).includes('__kcmUsageDaily')) ok('历史统计数据文件在位');
    else bad('usage-daily.js 内容异常（应以 window.__kcmUsageDaily 开头）');
  } else {
    warnFn('无历史统计数据文件（全新环境正常；否则重跑安装预填）');
  }
  // 旧版快照文件：外部账户已改为面板直连客户端配置，不再落盘；残留就提示重装清掉
  if (fs.existsSync(path.join(vib, 'external.js'))) {
    warnFn('发现旧版外部账户快照 external.js（新版不再使用，重跑安装即可清掉）');
  }

  // 5. kap 本地服务（发现 + 探测）
  let kapPort = '';
  const instancesDir = path.join(home, 'server', 'instances');
  let entries = [];
  try { entries = fs.readdirSync(instancesDir); } catch (error) { /* 目录不存在 */ }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    let instance;
    try { instance = JSON.parse(fs.readFileSync(path.join(instancesDir, name), 'utf8')); } catch (error) { continue; }
    const port = Number(instance?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!isFreshHeartbeat(instance.heartbeat_at)) continue;
    if (!Number.isInteger(instance.pid) || instance.pid <= 0) continue;
    if (typeof instance.server_id !== 'string' || !instance.server_id) continue;
    const expectedPid = instance.pid;
    const session = await probeKap(port, instance.server_id, home, httpRequest, { expectedPid });
    if (!session) continue;
    const usage = await httpRequest(port, '/api/v1/oauth/usage', { headers: session.headers });
    if (usage.status === 200) { kapPort = String(port); break; }
  }
  if (kapPort) {
    ok(`本地服务在线（端口 ${kapPort}，额度接口 200）`);
    const { status: code } = await httpRequest(Number(kapPort), '/kcm/loader.js');
    if (code === 200) ok('本地服务能伺服补丁文件（/kcm/loader.js 200）');
    else warnFn(`本地服务未伺服补丁文件（HTTP ${code}）——面板可能依赖注入标签本地路径`);
  } else {
    bad('本地服务不可达（无实例注册或额度接口非 200）——客户端可能未运行');
    console.log('建议：确认 Kimi Code 客户端正在运行后重试');
  }

  if (componentStatusError) {
    bad(`组件状态检查失败：${componentStatusError.message}`);
  } else {
    for (const [id, component] of Object.entries(componentEntries || {})) {
      if (component.status === 'not-installed') {
        console.log(`INFO  组件 ${id}：未安装`);
      } else if (component.ok === false) {
        bad(`组件 ${id} 实际状态异常：${component.actual?.error || '需要修复'}`);
      } else if (component.cacheMissing) {
        console.log(`INFO  组件 ${id}：${component.local || '已安装'}（${component.enabled ? '开启' : '关闭'}；缺少匹配缓存适配器，未做适配器深检）`);
      } else if (component.local) {
        ok(`组件 ${id}：${component.local}（${component.enabled ? '开启' : '关闭'}）`);
      }
    }
  }

  console.log('-----');
  console.log(`结论：PASS=${pass} FAIL=${fail} WARN=${warn}`);
  if (fail === 0) console.log('外部检查全部通过。页面内状态请按 doctor.md 的页面级通道继续。');
  process.exitCode = fail > 0 ? 1 : 0;
}

// 直接执行时跑 CLI（被 import 时不跑）。realpath 理由同 install.mjs：
// macOS 的 /tmp 是 /private/tmp 的符号链接，不对齐会静默不执行。
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main();
}
