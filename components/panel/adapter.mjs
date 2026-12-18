#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_SRC = path.resolve(HERE, '../../src');
const PATCH_SOURCE = path.join(REPO_SRC, 'panel-app/patch');
const DIST_PATCH = path.resolve(HERE, '../../dist-patch');
const LOADER_SRC = '/kcm/loader.js';
const BACKUP_NAME = 'index.html.bak-kcm';
const SNAPSHOT_VERSION = 1;
const SNAPSHOT_TARGETS = ['kcm', BACKUP_NAME, 'index.html'];

async function importLocal(candidates) {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return import(pathToFileURL(candidate).href);
  }
  throw new Error(`缺少运行模块：${candidates.join(' 或 ')}`);
}

const { findClientApp, distDirOf, readPanelVersion } = await importLocal([
  path.join(HERE, 'client-app.mjs'),
  path.join(REPO_SRC, 'client-app.mjs'),
]);
const { stripLoaderTagLines, injectLoaderTag, replaceIndex } = await importLocal([
  path.join(HERE, 'html.js'),
  path.join(PATCH_SOURCE, 'html.js'),
]);

function appAndDist(app) {
  const root = findClientApp({ app });
  if (!root) throw new Error('未找到 Kimi Code 客户端');
  return { root, dist: distDirOf(root) };
}

function resolveInstaller() {
  const packaged = path.join(HERE, 'install.mjs');
  if (fs.existsSync(packaged) && fs.existsSync(path.join(HERE, 'kcm', 'loader.js'))) {
    return { command: packaged, staged: '' };
  }
  const sourceInstaller = path.join(PATCH_SOURCE, 'install.mjs');
  if (fs.existsSync(sourceInstaller) && fs.existsSync(path.join(PATCH_SOURCE, 'kcm', 'loader.js'))) {
    return { command: sourceInstaller, staged: '' };
  }
  if (fs.existsSync(sourceInstaller) && fs.existsSync(path.join(DIST_PATCH, 'kcm', 'loader.js'))) {
    const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-panel-adapter-'));
    try {
      for (const name of ['install.mjs', 'html.js', 'payload.js', 'scan.mjs', 'fetch-wallet.mjs']) {
        const from = path.join(PATCH_SOURCE, name);
        if (fs.existsSync(from)) fs.copyFileSync(from, path.join(staged, name));
      }
      fs.copyFileSync(path.join(REPO_SRC, 'client-app.mjs'), path.join(staged, 'client-app.mjs'));
      fs.cpSync(path.join(DIST_PATCH, 'kcm'), path.join(staged, 'kcm'), { recursive: true });
    } catch (error) {
      fs.rmSync(staged, { recursive: true, force: true });
      throw error;
    }
    return { command: path.join(staged, 'install.mjs'), staged };
  }
  throw new Error('缺少面板安装载荷（kcm/loader.js）：源码目录请先运行 npm run pack:desktop，或使用打包后的面板组件');
}

function install(app) {
  const { command, staged } = resolveInstaller();
  const args = [command];
  if (app) args.push('--app', app);
  try {
    execFileSync(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  } finally {
    if (staged) fs.rmSync(staged, { recursive: true, force: true });
  }
}

function disable(app) {
  const { dist } = appAndDist(app);
  const index = path.join(dist, 'index.html');
  if (!fs.existsSync(index)) return;
  replaceIndex(index, stripLoaderTagLines(fs.readFileSync(index, 'utf8')));
}

function injectedHash(html, src) {
  const escaped = src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<script\\b[^>]*\\bsrc=(["'])${escaped}\\?v=([^"']*)\\1[^>]*><\\/script>`));
  return match ? match[2] : '';
}

function uninstall(app) {
  const { dist } = appAndDist(app);
  const index = path.join(dist, 'index.html');
  const backup = path.join(dist, BACKUP_NAME);
  if (fs.existsSync(index)) {
    const current = fs.readFileSync(index, 'utf8');
    const stripped = stripLoaderTagLines(current);
    let next = stripped;
    if (fs.existsSync(backup)) {
      const backupHtml = fs.readFileSync(backup, 'utf8');
      const hash = injectedHash(current, LOADER_SRC);
      const reconstructed = hash ? injectLoaderTag(backupHtml, hash) : null;
      if (reconstructed === current || stripped === backupHtml) next = backupHtml;
    }
    if (next !== current) replaceIndex(index, next);
  }
  fs.rmSync(backup, { force: true });
  fs.rmSync(path.join(dist, 'kcm'), { recursive: true, force: true });
}

function status(app) {
  const root = findClientApp({ app });
  if (!root) return { ok: true, installed: false, enabled: false, status: 'not-installed' };
  const dist = distDirOf(root);
  const payload = path.join(dist, 'kcm');
  const version = readPanelVersion(root);
  const html = fs.existsSync(path.join(dist, 'index.html')) ? fs.readFileSync(path.join(dist, 'index.html'), 'utf8') : '';
  const enabled = html.includes(LOADER_SRC);
  const installed = fs.existsSync(payload);
  return {
    ok: version.status !== 'unknown' && (!enabled || installed),
    installed,
    enabled,
    status: !installed ? 'not-installed' : enabled ? 'enabled' : 'disabled',
    version: version.version,
    app: root,
  };
}

function snapshot(app, directory) {
  if (!directory) throw new Error('缺少 --snapshot 目录');
  const { dist } = appAndDist(app);
  fs.mkdirSync(directory, { recursive: true });
  fs.rmSync(path.join(directory, 'snapshot.json'), { force: true });
  const targets = {};
  for (const name of SNAPSHOT_TARGETS) {
    const source = path.join(dist, name);
    const destination = path.join(directory, name);
    fs.rmSync(destination, { recursive: true, force: true });
    targets[name] = fs.existsSync(source);
    if (targets[name]) fs.cpSync(source, destination, { recursive: true });
  }
  const temporary = path.join(directory, `.snapshot-${process.pid}.json`);
  fs.writeFileSync(temporary, `${JSON.stringify({ version: SNAPSHOT_VERSION, component: 'panel', targets }, null, 2)}\n`);
  fs.renameSync(temporary, path.join(directory, 'snapshot.json'));
}

function readSnapshot(directory) {
  if (!directory) throw new Error('缺少 --snapshot 目录');
  const file = path.join(directory, 'snapshot.json');
  if (!fs.existsSync(file)) throw new Error(`无效快照：缺少 snapshot.json（${directory}），拒绝改动当前文件`);
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`无效快照：snapshot.json 损坏（${error.message}）`);
  }
  if (meta?.version !== SNAPSHOT_VERSION || meta?.component !== 'panel' || !meta.targets || typeof meta.targets !== 'object') {
    throw new Error('无效快照：不是面板组件的有效快照');
  }
  for (const name of SNAPSHOT_TARGETS) {
    if (typeof meta.targets[name] !== 'boolean') throw new Error(`无效快照：缺少目标 ${name} 的存在性记录`);
    if (meta.targets[name] && !fs.existsSync(path.join(directory, name))) {
      throw new Error(`无效快照：备份目标 ${name} 缺失`);
    }
  }
  return meta;
}

function restorePath(source, destination, existed) {
  if (!existed) {
    fs.rmSync(destination, { recursive: true, force: true });
    return;
  }
  const staged = `${destination}.restore-${process.pid}`;
  fs.rmSync(staged, { recursive: true, force: true });
  try {
    fs.cpSync(source, staged, { recursive: true });
    fs.rmSync(destination, { recursive: true, force: true });
    fs.renameSync(staged, destination);
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

function restore(app, directory) {
  const meta = readSnapshot(directory);
  const { dist } = appAndDist(app);
  for (const name of SNAPSHOT_TARGETS) {
    restorePath(path.join(directory, name), path.join(dist, name), meta.targets[name]);
  }
}

function askQuestion(rl, query) {
  return new Promise((resolve, reject) => {
    let settled = false;
    rl.once('close', () => {
      if (!settled) {
        settled = true;
        reject(new Error('输入已关闭，已取消卸载'));
      }
    });
    rl.question(query, (answer) => {
      settled = true;
      resolve(answer);
    });
  });
}

async function confirmDirectUninstall(args) {
  if (args.includes('--yes') || args.includes('--force')) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await askQuestion(rl, '确认卸载面板补丁？将删除客户端 kcm 目录（含宠物运行副本）并移除面板注入 [y/N] ');
    if (!/^(?:y|yes)$/i.test(answer.trim())) throw new Error('已取消卸载');
  } finally {
    rl.close();
  }
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1] || '';
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : '';
}

async function main() {
  const args = process.argv.slice(2);
  const action = args[0] || 'status';
  const app = optionValue(args, '--app');
  const snapshotDir = optionValue(args, '--snapshot');
  let result;
  if (action === 'status') result = status(app);
  else if (action === 'install' || action === 'enable' || action === 'repair') {
    install(app);
    result = status(app);
  } else if (action === 'disable') {
    disable(app);
    result = status(app);
  } else if (action === 'uninstall') {
    await confirmDirectUninstall(args);
    uninstall(app);
    result = { ok: true, installed: false, enabled: false };
  } else if (action === 'snapshot') {
    snapshot(app, snapshotDir);
    result = { ok: true };
  } else if (action === 'restore') {
    restore(app, snapshotDir);
    result = status(app);
  } else throw new Error(`未知面板动作：${action}`);
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(`FAIL  ${error.message}`);
  process.exitCode = 1;
});
