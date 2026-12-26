#!/usr/bin/env node
/**
 * Kimi Code 桌面端监控面板补丁 · 安装器（跨平台：macOS / Windows，Node ≥16）
 *
 * 用法：
 *   node install.mjs               安装/更新补丁（幂等，可反复执行）
 *   node install.mjs --uninstall   完整卸载（还原 index.html、删除补丁目录）
 *   node install.mjs --app <路径>  指定客户端位置（也接受裸路径参数）
 *
 * 平台关系：应用发现与目录推导复用共享 client-app 模块；客户端版本读取
 * 留在本文件的平台差异区，公共安装流程零分支。
 * 旧版 bash 安装器（install.sh）过渡期内随包保留，行为与本文件一致。
 *
 * 行为：
 *   1. 备份 desktop-dist/index.html 为 index.html.bak-kcm（仅在备份
 *      不存在时创建，重装永远保留最早的原始版本）
 *   2. 把补丁包里的 kcm/ 目录整体同步进 desktop-dist/，并把包内的工具脚本
 *      （fetch-wallet.mjs 抓余额、scan.mjs 扫历史）一并进驻载荷——技能后续
 *      「刷新余额 / 刷新本地统计」直接运行它们
 *   3. 有 sessions 目录时全量扫描 ~/.kimi-code/sessions 生成 usage-daily.js
 *      （历史统计预填；KIMI_CODE_HOME 可改根目录）；没有则跳过
 *   4. 有本机凭据时抓加油包余额快照 wallet.js（尽力而为，失败只降级余额显示）
 *   5. 在 index.html 的 </head> 前注入 <script src="/kcm/loader.js?v=哈希">
 *      （哈希取自载荷内容，客户端更新缓存自动失效）
 *
 * 客户端自动更新会整体替换 desktop-dist（补丁随之消失，属预期）：
 * 重新执行本脚本即可重装，历史统计会重新扫描补齐，页内积累的数据
 * 存在客户端用户数据里，不受更新影响。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { stripLoaderTagLines, injectLoaderTag, replaceIndex } from './html.js';
import { syncPayload } from './payload.js';
import { appRootCandidates as sharedAppRootCandidates, distDirOf as sharedDistDirOf } from './client-app.mjs';

export { stripLoaderTagLines, injectLoaderTag } from './html.js';
export { syncPayload } from './payload.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOADER_SRC = '/kcm/loader.js';
const PAYLOAD_DIR = 'kcm';
const BACKUP_SUFFIX = '.bak-kcm';
// 机器数据 / 工具文件不进载荷哈希（与 install.sh 的排除项保持一致）：
// usage-daily 及版本文件是扫描产物，wallet 是余额快照，fetch-wallet 是工具本体；
// pet/ 由 Skill 发布后持续变化，也不属于只读补丁载荷
const EXCLUDED_FROM_HASH = new Set(['usage-daily.js', 'usage-daily-version.js', 'wallet.js', 'fetch-wallet.mjs']);

/* ---------- 平台差异区（仅此区读 process.platform / env） ---------- */

// 保留安装器既有参数顺序，平台规则只在共享模块维护。
export function appRootCandidates(env = process.env, home = os.homedir(), platform = process.platform) {
  return sharedAppRootCandidates({ env, home, platform });
}

export function distDirOf(appRoot, platform = process.platform) {
  return sharedDistDirOf(appRoot, platform);
}

/** 客户端版本（仅信息展示，取不到返回 '?'，不阻断安装）。 */
export function readClientVersion(appRoot, platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const plist = fs.readFileSync(path.join(appRoot, 'Contents', 'Info.plist'), 'utf8');
      const m = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
      return m ? m[1] : '?';
    }
    if (platform === 'win32') {
      // electron-builder：exe 在安装根目录，与 resources/ 并列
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
    // 版本读取失败不影响安装
  }
  return '?';
}

function reloadKey(platform = process.platform) {
  return platform === 'win32' ? 'Ctrl+R' : 'Cmd+R';
}

/* ---------- 公共流程（零平台分支） ---------- */

/** 载荷内容哈希：与旧 bash 管线（find|shasum|sort|shasum）逐字节兼容，
 *  排除机器数据文件（usage-daily 及其版本文件、wallet）。 */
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
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const text = lines.map((line) => `${line}\n`).join('');
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);
}

function kimiHome() {
  return process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
}

function sessionsDir() {
  return path.join(kimiHome(), 'sessions');
}

/** 历史统计预填：跑 scan.mjs 生成 usage-daily.js。失败不阻断安装。 */
function prescanHistory(dist) {
  const scanMjs = path.join(HERE, 'scan.mjs');
  const sessions = sessionsDir();
  if (!fs.existsSync(scanMjs)) {
    console.error('[install] 跳过历史预填（补丁包缺 scan.mjs），面板从安装时刻开始积累');
    return;
  }
  if (!fs.existsSync(sessions)) {
    console.error('[install] 跳过历史预填（无 sessions 目录），面板从安装时刻开始积累');
    return;
  }
  const out = path.join(dist, PAYLOAD_DIR, 'usage-daily.js');
  const hadSnapshot = fs.existsSync(out);
  try {
    execFileSync(process.execPath, [scanMjs, '--sessions', sessions, '--out', out], { stdio: 'inherit' });
    if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error('输出为空');
    console.error('[install] 历史统计已预填');
  } catch (error) {
    if (!hadSnapshot) fs.rmSync(out, { force: true });
    console.error(hadSnapshot
      ? '[install] 历史预填未生效，沿用已有统计快照'
      : '[install] 历史预填未生效（不影响安装，面板从安装时刻开始积累）');
  }
}

/** 加油包余额快照：跑 fetch-wallet.mjs 生成 wallet.js。尽力而为，失败只降级余额显示。 */
function fetchWalletSnapshot(dist) {
  const tool = path.join(HERE, 'fetch-wallet.mjs');
  const credentials = path.join(kimiHome(), 'credentials', 'kimi-code.json');
  if (!fs.existsSync(tool) || !fs.existsSync(credentials)) return;
  const out = path.join(dist, PAYLOAD_DIR, 'wallet.js');
  const hadSnapshot = fs.existsSync(out);
  try {
    execFileSync(process.execPath, [tool, '--out', out], { stdio: 'inherit' });
    if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error('输出为空');
    console.error('[install] 余额快照已获取');
  } catch (error) {
    if (!hadSnapshot) fs.rmSync(out, { force: true });
    console.error(hadSnapshot
      ? '[install] 余额快照未生效，沿用已有快照'
      : '[install] 余额快照未生效（不影响安装，可稍后用技能刷新）');
  }
}

function install(appRoot, dist) {
  if (!fs.existsSync(path.join(HERE, PAYLOAD_DIR, 'loader.js'))) {
    console.error(`[install] 补丁载荷不完整：缺 ${PAYLOAD_DIR}/loader.js（请确认解压了完整补丁包）`);
    process.exit(1);
  }
  const index = path.join(dist, 'index.html');
  if (!fs.existsSync(index)) {
    console.error(`[install] 未找到 ${index}——请确认 --app 指向的是客户端安装目录`);
    process.exit(1);
  }

  // 可写性预检：在动手之前实测目标目录能不能写。不能直接用
  // fs.accessSync(dir, W_OK)——Windows 上它对目录的判断不可靠（只看只读属性），
  // 写一个探针文件再删掉才是真实答案。失败时给人话指引，不抛裸堆栈
  // （真实案例：客户端装在 C:\Program Files 且未提权，备份一步直接 EPERM）。
  try {
    const probe = path.join(dist, `.kcm-probe-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
  } catch (error) {
    console.error(`[install] 客户端目录不可写：${dist}（${error?.code || error?.message || error}）`);
    console.error('[install] 常见原因与处置：');
    console.error('[install]  Windows：客户端装在系统目录（如 C:\\Program Files）→ 请以管理员身份打开 cmd 后重跑安装入口');
    console.error('[install]  macOS：目录受「App 管理」保护 → 系统设置 → 隐私与安全性 → App 管理，允许你的终端后重试');
    process.exit(1);
  }

  const backup = index + BACKUP_SUFFIX;
  const html = fs.readFileSync(index, 'utf8');
  try {
    if (!fs.existsSync(backup) || !html.includes(LOADER_SRC)) {
      const original = stripLoaderTagLines(html);
      if (!fs.existsSync(backup) || fs.readFileSync(backup, 'utf8') !== original) {
        replaceIndex(backup, original);
        console.error('[install] 已备份当前原始 index.html');
      } else {
        console.error('[install] 备份已存在且与当前原始页面一致');
      }
    } else if (fs.readFileSync(backup, 'utf8').includes(LOADER_SRC)) {
      replaceIndex(backup, stripLoaderTagLines(fs.readFileSync(backup, 'utf8')));
      console.error('[install] 已清理备份中的旧注入标签');
    } else {
      console.error('[install] 备份已存在，保留原始版本');
    }
  } catch (error) {
    console.error(`[install] 备份失败：${error?.message || error}`);
    console.error('[install] 已中止：index.html 未改动，请按上方权限指引处理后重试');
    process.exit(1);
  }

  let payloadSync;
  try {
    payloadSync = syncPayload(dist, fs.renameSync, HERE);
  } catch (error) {
    console.error(`[install] 载荷写入失败：${error?.message || error}`);
    console.error('[install] 已中止：原有载荷与 index.html 都未改动');
    process.exit(1);
  }
  console.error('[install] 载荷已同步');

  let hash;
  try {
    prescanHistory(dist);
    fetchWalletSnapshot(dist);
    hash = payloadHash(path.join(dist, PAYLOAD_DIR));
    const injected = injectLoaderTag(stripLoaderTagLines(html), hash);
    if (injected === null) throw new Error('index.html 结构与预期不符（可能客户端大版本更新）');
    replaceIndex(index, injected);
    if (!fs.readFileSync(index, 'utf8').includes(`${LOADER_SRC}?v=${hash}`)) {
      throw new Error('注入后的 index.html 校验失败');
    }
    try { payloadSync.commit(); } catch (error) {
      console.error(`[install] 旧载荷清理未完成（不影响本次安装）：${error?.message || error}`);
    }
  } catch (error) {
    let rollbackMessage = '';
    try { replaceIndex(index, html); } catch (rollbackError) { rollbackMessage += `；页面恢复失败：${rollbackError.message}`; }
    try { payloadSync.rollback(); } catch (rollbackError) { rollbackMessage += `；旧载荷恢复失败：${rollbackError.message}`; }
    console.error(`[install] 安装失败：${error?.message || error}${rollbackMessage}`);
    process.exit(1);
  }

  console.error(`[install] 完成（载荷 v=${hash}）`);
  console.error(`[install] 请重载 Kimi Code 客户端（${reloadKey()}）或重启客户端，面板将出现在会话侧栏底部`);
  console.error('[install] 注：客户端大版本更新会清除面板文件（属预期）；届时重新执行本安装即可恢复，历史统计自动重新扫描补齐，已积累数据不受影响');
}

function injectedHash(html, src) {
  const escaped = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<script\\b[^>]*\\bsrc=(["'])${escaped}\\?v=([^"']*)\\1[^>]*><\\/script>`));
  return match ? match[2] : '';
}

function uninstall(dist) {
  const index = path.join(dist, 'index.html');
  const backup = index + BACKUP_SUFFIX;
  if (fs.existsSync(backup)) {
    try {
      if (fs.existsSync(index)) {
        const current = fs.readFileSync(index, 'utf8');
        const stripped = stripLoaderTagLines(current);
        const backupHtml = fs.readFileSync(backup, 'utf8');
        const hash = injectedHash(current, LOADER_SRC);
        const reconstructed = hash ? injectLoaderTag(backupHtml, hash) : null;
        const next = reconstructed === current || stripped === backupHtml ? backupHtml : stripped;
        if (next !== current) replaceIndex(index, next);
      } else {
        replaceIndex(index, stripLoaderTagLines(fs.readFileSync(backup, 'utf8')));
      }
    } catch (error) {
      console.error(`[install] 还原 index.html 失败：${error?.message || error}`);
      console.error('[install] 备份仍在（index.html.bak-kcm），处理后重跑 --uninstall 即可');
      process.exit(1);
    }
    fs.rmSync(backup);
    console.error('[install] 已还原原始 index.html');
  } else if (fs.existsSync(index)) {
    try {
      replaceIndex(index, stripLoaderTagLines(fs.readFileSync(index, 'utf8')));
    } catch (error) {
      console.error(`[install] 清除注入行失败：${error?.message || error}`);
      console.error('[install] 已中止：index.html 未改动，请处理后重跑 --uninstall');
      process.exit(1);
    }
    console.error('[install] 未找到备份，已移除注入行');
  }
  fs.rmSync(path.join(dist, PAYLOAD_DIR), { recursive: true, force: true });
  console.error('[install] 补丁目录已删除，卸载完成（重载客户端生效）');
  console.error('[install] 注：面板写在页面 localStorage 的少量键（布局配置/按天积累）保留在客户端用户数据里，不影响运行；重装时会按新语义继续使用');
}

function main() {
  const args = process.argv.slice(2);
  let action = 'install';
  let appArg = '';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--uninstall') action = 'uninstall';
    else if (arg === '--app') appArg = args[(i += 1)] || '';
    else if (arg.startsWith('--app=')) appArg = arg.slice('--app='.length);
    else if (!arg.startsWith('-')) appArg = arg; // 裸路径（兼容 bash 版用法）
  }

  let appRoot = appArg ? path.resolve(appArg) : null;
  if (!appRoot) {
    appRoot = appRootCandidates().find((c) => fs.existsSync(path.join(distDirOf(c), 'index.html'))) || null;
  }
  if (!appRoot) {
    console.error('[install] 未找到 Kimi Code 桌面客户端（需要含 desktop-dist 的应用包）');
    console.error('[install] 若客户端装在其他位置：node install.mjs --app <客户端目录>，或设环境变量 KIMI_CODE_APP_DIR');
    process.exit(1);
  }
  const dist = distDirOf(appRoot);
  // 客户端版本只作信息展示（取不到为 '?'）：装错版本、报 bug 时能一眼对上
  console.error(`[install] 客户端：${appRoot}（v${readClientVersion(appRoot)}）`);
  if (action === 'uninstall') uninstall(dist);
  else install(appRoot, dist);
}

// 直接执行时跑 CLI（被 import 时不跑；esbuild 打包后依然成立）。
// 必须先 realpath：macOS 的 /tmp 是 /private/tmp 的符号链接，Node 会把主模块
// 解析成真实路径写进 import.meta.url，argv[1] 却保留调用时的符号链接路径，
// 不对齐的话经符号链接调用（智能体常在 /tmp 解压执行）会静默不执行 main。
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main();
}
