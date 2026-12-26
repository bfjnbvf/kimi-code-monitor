#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'component.json'), 'utf8'));
const SCRIPT_SRC = '/kfp/kfp.js';
const BACKUP_NAME = 'index.html.bak-kfp';
const TAG_RE = /\s*<script\b[^>]*\bsrc=(["'])\/kfp\/kfp\.js(?:\?[^"']*)?\1[^>]*><\/script>/g;
const SNAPSHOT_VERSION = 1;
const SNAPSHOT_TARGETS = ['kfp', BACKUP_NAME, 'index.html'];

async function importLocal(candidates) {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return import(pathToFileURL(candidate).href);
  }
  throw new Error(`缺少运行模块：${candidates.join(' 或 ')}`);
}

const { findClientApp, distDirOf } = await importLocal([
  path.join(HERE, 'client-app.mjs'),
  path.resolve(HERE, '../../src/client-app.mjs'),
]);

function appAndDist(app) {
  const root = findClientApp({ app });
  if (!root) throw new Error('未找到 Kimi Code 客户端');
  return { root, dist: distDirOf(root) };
}

function previewAssets() {
  const packaged = path.join(HERE, 'kfp.js');
  if (fs.existsSync(packaged)) return { js: packaged, wasm: path.join(HERE, 'wasm') };
  return {
    js: path.join(HERE, 'dist', 'kfp.js'),
    wasm: path.join(HERE, 'node_modules', 'docxodus', 'dist', 'wasm'),
  };
}

function writeIndex(index, html) {
  const temporary = path.join(path.dirname(index), `.kfp-index-${process.pid}.html`);
  const mode = fs.existsSync(index) ? fs.statSync(index).mode : 0o600;
  fs.rmSync(temporary, { force: true });
  try {
    fs.writeFileSync(temporary, html, { mode });
    fs.renameSync(temporary, index);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function stripTags(html) {
  return html.replace(TAG_RE, '');
}

function injectTag(html, hash) {
  const marker = '</head>';
  const index = html.indexOf(marker);
  if (index < 0) return null;
  const needsNewline = index > 0 && html[index - 1] !== '\n';
  const tag = `      <script src="${SCRIPT_SRC}?v=${hash}"></script>${needsNewline ? '' : '\n'}`;
  return html.slice(0, index) + (needsNewline ? '\n' : '') + tag + html.slice(index);
}

function inject(index, hash) {
  const html = stripTags(fs.readFileSync(index, 'utf8'));
  const next = injectTag(html, hash);
  if (next === null) throw new Error('index.html 缺少 </head>');
  writeIndex(index, next);
}

function ensureBackup(index) {
  const backup = path.join(path.dirname(index), BACKUP_NAME);
  const html = fs.readFileSync(index, 'utf8');
  if (!fs.existsSync(backup) || !html.includes(SCRIPT_SRC)) {
    const clean = stripTags(html);
    if (!fs.existsSync(backup) || fs.readFileSync(backup, 'utf8') !== clean) writeIndex(backup, clean);
  } else {
    const backedUp = fs.readFileSync(backup, 'utf8');
    const clean = stripTags(backedUp);
    if (clean !== backedUp) writeIndex(backup, clean);
  }
}

function status(app) {
  const root = findClientApp({ app });
  if (!root) return { ok: true, installed: false, enabled: false, status: 'not-installed' };
  const dist = distDirOf(root);
  const payload = path.join(dist, 'kfp');
  const installed = fs.existsSync(path.join(payload, 'kfp.js'));
  const html = fs.existsSync(path.join(dist, 'index.html')) ? fs.readFileSync(path.join(dist, 'index.html'), 'utf8') : '';
  const enabled = html.includes(SCRIPT_SRC);
  const version = fs.existsSync(path.join(payload, 'VERSION')) ? fs.readFileSync(path.join(payload, 'VERSION'), 'utf8').trim() : '';
  return {
    ok: !installed || Boolean(version),
    installed,
    enabled,
    status: !installed ? 'not-installed' : enabled ? 'enabled' : 'disabled',
    version,
    app: root,
  };
}

function install(app) {
  const { dist } = appAndDist(app);
  const index = path.join(dist, 'index.html');
  const { js: source, wasm } = previewAssets();
  if (!fs.existsSync(source)) throw new Error('预览组件缺少 kfp.js（源码目录请先运行 npm run build）');
  if (!fs.existsSync(index)) throw new Error('客户端缺少 index.html');
  const backup = path.join(dist, BACKUP_NAME);
  const hadBackup = fs.existsSync(backup);
  ensureBackup(index);
  const originalHtml = fs.readFileSync(index, 'utf8');
  const target = path.join(dist, 'kfp');
  const next = path.join(dist, `.kfp-next-${process.pid}`);
  const previous = path.join(dist, `.kfp-previous-${process.pid}`);
  fs.rmSync(next, { recursive: true, force: true });
  fs.rmSync(previous, { recursive: true, force: true });
  try {
    fs.mkdirSync(next, { recursive: true });
    fs.copyFileSync(source, path.join(next, 'kfp.js'));
    if (fs.existsSync(wasm)) fs.cpSync(wasm, path.join(next, 'wasm'), { recursive: true, filter: (source) => !source.endsWith('.br') });
    fs.writeFileSync(path.join(next, 'VERSION'), `${manifest.version}\n`);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0, 8);
    if (fs.existsSync(target)) fs.renameSync(target, previous);
    fs.renameSync(next, target);
    inject(index, hash);
    fs.rmSync(previous, { recursive: true, force: true });
  } catch (error) {
    let rollbackMessage = '';
    try { writeIndex(index, originalHtml); } catch (rollbackError) { rollbackMessage += `；页面恢复失败：${rollbackError.message}`; }
    try {
      fs.rmSync(target, { recursive: true, force: true });
      if (fs.existsSync(previous)) fs.renameSync(previous, target);
    } catch (rollbackError) {
      rollbackMessage += `；旧预览目录恢复失败：${rollbackError.message}`;
    }
    if (!hadBackup) {
      try { fs.rmSync(backup, { force: true }); } catch (rollbackError) { rollbackMessage += `；备份清理失败：${rollbackError.message}`; }
    }
    if (rollbackMessage) error.message += rollbackMessage;
    throw error;
  } finally {
    fs.rmSync(next, { recursive: true, force: true });
  }
}

function injectedHash(html) {
  const match = html.match(/<script\b[^>]*\bsrc=(["'])\/kfp\/kfp\.js\?v=([^"']*)\1[^>]*><\/script>/);
  return match ? match[2] : '';
}

function uninstall(app) {
  const { dist } = appAndDist(app);
  const index = path.join(dist, 'index.html');
  const backup = path.join(dist, BACKUP_NAME);
  if (fs.existsSync(index)) {
    const current = fs.readFileSync(index, 'utf8');
    const stripped = stripTags(current);
    let next = stripped;
    if (fs.existsSync(backup)) {
      const backupHtml = fs.readFileSync(backup, 'utf8');
      const hash = injectedHash(current);
      const reconstructed = hash ? injectTag(backupHtml, hash) : null;
      const sameInjection = reconstructed !== null
        && reconstructed.replace(/\r\n/g, '\n') === current.replace(/\r\n/g, '\n');
      if (reconstructed === current || sameInjection || stripped === backupHtml) next = backupHtml;
    }
    if (next !== current) writeIndex(index, next);
  }
  fs.rmSync(backup, { force: true });
  fs.rmSync(path.join(dist, 'kfp'), { recursive: true, force: true });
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
  fs.writeFileSync(temporary, `${JSON.stringify({ version: SNAPSHOT_VERSION, component: 'preview', targets }, null, 2)}\n`);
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
  if (meta?.version !== SNAPSHOT_VERSION || meta?.component !== 'preview' || !meta.targets || typeof meta.targets !== 'object') {
    throw new Error('无效快照：不是预览组件的有效快照');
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
  else if (action === 'install' || action === 'repair') {
    install(app);
    result = status(app);
  } else if (action === 'enable') {
    const { dist } = appAndDist(app);
    const source = path.join(dist, 'kfp', 'kfp.js');
    if (!fs.existsSync(source)) throw new Error('预览组件尚未安装');
    inject(path.join(dist, 'index.html'), crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0, 8));
    result = status(app);
  } else if (action === 'disable') {
    const { dist } = appAndDist(app);
    const index = path.join(dist, 'index.html');
    if (fs.existsSync(index)) writeIndex(index, stripTags(fs.readFileSync(index, 'utf8')));
    result = status(app);
  } else if (action === 'uninstall') {
    uninstall(app);
    result = { ok: true, installed: false, enabled: false };
  } else if (action === 'snapshot') {
    snapshot(app, snapshotDir);
    result = { ok: true };
  } else if (action === 'restore') {
    restore(app, snapshotDir);
    result = status(app);
  } else throw new Error(`未知预览动作：${action}`);
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(`FAIL  ${error.message}`);
  process.exitCode = 1;
});
