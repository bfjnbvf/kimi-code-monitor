import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const SELFHEAL_LABEL = 'com.kimi.kcm.selfheal';
export const SELFHEAL_INTERVAL_SECONDS = 30;
export const SELFHEAL_LOCK_STALE_MS = 10 * 60 * 1000;
export const SELFHEAL_RELOAD_MODES = ['auto', 'never'];

function defaultRun(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
    ...options,
  });
}

export function assertReloadMode(mode) {
  const value = mode || 'auto';
  if (!SELFHEAL_RELOAD_MODES.includes(value)) {
    throw new Error(`无效的自动重载模式：${String(mode)}（可选：${SELFHEAL_RELOAD_MODES.join(' / ')}）`);
  }
  return value;
}

function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

export function selfhealPaths({
  userHome = os.homedir(),
  kimiHome = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code'),
} = {}) {
  const dir = path.join(kimiHome, 'kcm', 'selfheal');
  return {
    dir,
    plist: path.join(userHome, 'Library', 'LaunchAgents', `${SELFHEAL_LABEL}.plist`),
    log: path.join(dir, 'selfheal.log'),
    state: path.join(dir, 'last-tick.json'),
    lock: path.join(dir, 'tick.lock'),
  };
}

function xmlEscape(value) {
  return String(value).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
}

export function buildSelfhealPlist({
  programArguments,
  logPath,
  startInterval = SELFHEAL_INTERVAL_SECONDS,
  reload = 'auto',
  label = SELFHEAL_LABEL,
}) {
  const mode = assertReloadMode(reload);
  if (!Array.isArray(programArguments) || !programArguments.length) {
    throw new Error('自愈守护缺少启动命令');
  }
  const argsXml = programArguments.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>\n  <string>${xmlEscape(label)}</string>`,
    `  <key>ProgramArguments</key>\n  <array>\n${argsXml}\n  </array>`,
    `  <key>StartInterval</key>\n  <integer>${Number(startInterval)}</integer>`,
    '  <key>RunAtLoad</key>\n  <true/>',
    '  <key>ProcessType</key>\n  <string>Background</string>',
    '  <key>EnvironmentVariables</key>\n  <dict>\n    <key>KCM_SELFHEAL_RELOAD</key>\n    <string>' + xmlEscape(mode) + '</string>\n  </dict>',
    `  <key>StandardOutPath</key>\n  <string>${xmlEscape(logPath)}</string>`,
    `  <key>StandardErrorPath</key>\n  <string>${xmlEscape(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function readPlistReload(plistText) {
  const m = String(plistText || '').match(/<key>KCM_SELFHEAL_RELOAD<\/key>\s*<string>([^<]+)<\/string>/);
  return m ? m[1] : 'auto';
}

function readLastTick(fsi, statePath) {
  try {
    return JSON.parse(fsi.readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeAtomic(fsi, file, content, mode) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fsi.writeFileSync(tmp, content, mode ? { mode } : undefined);
  try {
    fsi.renameSync(tmp, file);
  } catch (error) {
    fsi.rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeLastTick(fsi, statePath, record) {
  writeAtomic(fsi, statePath, `${JSON.stringify(record, null, 2)}\n`, 0o600);
}

export function collectWipedComponentIds(statusResult) {
  const ids = [];
  for (const [id, item] of Object.entries(statusResult?.components || {})) {
    if (id === 'skill') continue;
    if (!item?.registered || !item.actual) continue;
    if (item.actual.status === 'wiped' || item.actual.wiped === true) ids.push(id);
  }
  ids.sort((a, b) => (a === 'panel' ? -1 : b === 'panel' ? 1 : (a < b ? -1 : a > b ? 1 : 0)));
  return ids;
}

export function isAgentLoaded({ run = defaultRun, uid = currentUid() } = {}) {
  try {
    run('launchctl', ['print', `gui/${uid}/${SELFHEAL_LABEL}`]);
    return true;
  } catch {
    return false;
  }
}

export function getSelfhealStatus({ run = defaultRun, fsi = fs, userHome, kimiHome, uid = currentUid(), platform = process.platform } = {}) {
  const paths = selfhealPaths({ userHome, kimiHome });
  const plistExists = fsi.existsSync(paths.plist);
  let reload = 'auto';
  if (plistExists) {
    try {
      reload = readPlistReload(fsi.readFileSync(paths.plist, 'utf8'));
    } catch { /* 保留默认 */ }
  }
  return {
    supported: platform === 'darwin',
    label: SELFHEAL_LABEL,
    enabled: plistExists,
    loaded: platform === 'darwin' ? isAgentLoaded({ run, uid }) : false,
    reload,
    lastTick: readLastTick(fsi, paths.state),
  };
}

export function enableSelfhealAgent({
  run = defaultRun,
  fsi = fs,
  userHome,
  kimiHome,
  runShPath,
  kcmctlPath,
  reload = 'auto',
  uid = currentUid(),
  platform = process.platform,
}) {
  if (platform !== 'darwin') throw new Error('客户端更新后自动补回守护当前仅支持 macOS（launchd）');
  if (!runShPath || !fsi.existsSync(runShPath)) throw new Error(`找不到技能运行壳 run.sh：${runShPath || ''}`);
  if (!kcmctlPath || !fsi.existsSync(kcmctlPath)) throw new Error(`找不到 kcmctl.mjs：${kcmctlPath || ''}`);
  const mode = assertReloadMode(reload);
  const paths = selfhealPaths({ userHome, kimiHome });
  fsi.mkdirSync(path.dirname(paths.plist), { recursive: true });
  fsi.mkdirSync(paths.dir, { recursive: true });
  const programArguments = ['/bin/bash', runShPath, kcmctlPath, 'selfheal', 'tick', '--reload', mode];
  writeAtomic(fsi, paths.plist, buildSelfhealPlist({ programArguments, logPath: paths.log, reload: mode }), 0o644);
  try {
    run('launchctl', ['bootout', `gui/${uid}/${SELFHEAL_LABEL}`]);
  } catch { /* 原先未加载 */ }
  try {
    run('launchctl', ['bootstrap', `gui/${uid}`, paths.plist]);
  } catch (bootstrapError) {
    try {
      run('launchctl', ['load', '-w', paths.plist]);
    } catch {
      throw bootstrapError;
    }
  }
  if (!isAgentLoaded({ run, uid })) {
    throw new Error('自愈守护后台任务加载失败（launchctl 中未找到任务）');
  }
  return { label: SELFHEAL_LABEL, enabled: true, loaded: true, reload: mode, plist: paths.plist };
}

export function disableSelfhealAgent({ run = defaultRun, fsi = fs, userHome, kimiHome, uid = currentUid(), platform = process.platform }) {
  const paths = selfhealPaths({ userHome, kimiHome });
  if (platform === 'darwin') {
    try {
      run('launchctl', ['bootout', `gui/${uid}/${SELFHEAL_LABEL}`]);
    } catch { /* 原本未加载 */ }
    if (fsi.existsSync(paths.plist)) {
      try {
        run('launchctl', ['unload', paths.plist]);
      } catch { /* bootout 已卸载 */ }
    }
  }
  fsi.rmSync(paths.plist, { force: true });
  return { label: SELFHEAL_LABEL, enabled: false, loaded: false, plist: paths.plist };
}

export function acquireTickLock(fsi = fs, lockPath, { now = Date.now(), staleMs = SELFHEAL_LOCK_STALE_MS } = {}) {
  try {
    fsi.mkdirSync(lockPath);
    return true;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  let mtime = 0;
  try {
    mtime = fsi.statSync(lockPath).mtimeMs;
  } catch {
    return false;
  }
  if (now - mtime <= staleMs) return false;
  fsi.rmSync(lockPath, { recursive: true, force: true });
  try {
    fsi.mkdirSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

export function releaseTickLock(fsi = fs, lockPath) {
  try {
    fsi.rmSync(lockPath, { recursive: true, force: true });
  } catch { /* 目录已不存在 */ }
}

export function getFrontmostApp(run = defaultRun, platform = process.platform) {
  if (platform !== 'darwin') return '';
  try {
    return String(run('osascript', ['-e', 'tell application "System Events" to get name of first process whose frontmost is true'])).trim();
  } catch {
    return '';
  }
}

export function planSelfhealReload({ reload = 'auto', repairedCount = 0, platform = process.platform, frontmost = '', appName = 'Kimi Code' }) {
  if (!repairedCount) return { action: 'none', reason: 'nothing-repaired' };
  const mode = assertReloadMode(reload);
  if (mode === 'never') return { action: 'none', reason: 'reload-off' };
  if (platform !== 'darwin') return { action: 'none', reason: 'unsupported-platform' };
  return frontmost === appName ? { action: 'key' } : { action: 'notify' };
}

function notifyUser(run, message) {
  run('osascript', ['-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify('Kimi Code 面板')}`]);
}

export function executeSelfhealReload(plan, { run = defaultRun, appName = 'Kimi Code' } = {}) {
  if (!plan || plan.action === 'none') return 'not-needed';
  if (plan.action === 'key') {
    try {
      run('osascript', ['-e', 'tell application "System Events" to keystroke "R" using {command down, shift down}']);
      return 'reload-inplace';
    } catch { /* 无辅助功能权限时退化为系统通知 */ }
  }
  try {
    notifyUser(run, `面板组件已自动补回，回到${appName}按一次 Cmd+Shift+R 即可刷新`);
    return 'notified';
  } catch {
    return 'failed';
  }
}
