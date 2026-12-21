import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON = process.env.KCM_PYTHON || 'python3';
const HAS_PYTHON = spawnSync(PYTHON, ['-c', "import sqlite3; db=sqlite3.connect(':memory:'); db.execute(\"CREATE VIRTUAL TABLE t USING fts5(text, tokenize='trigram')\")"], { encoding: 'utf8' }).status === 0;

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function runPython(source) {
  return execFileSync(PYTHON, ['-c', source], { cwd: ROOT, encoding: 'utf8' });
}

function writeSession(home) {
  const session = path.join(home, 'sessions', 'workspace', 'session_one');
  const wire = path.join(session, 'agents', 'main', 'wire.jsonl');
  fs.mkdirSync(path.dirname(wire), { recursive: true });
  fs.writeFileSync(path.join(session, 'state.json'), JSON.stringify({
    title: 'beta alpha', cwd: '/tmp/project', updatedAt: 1766030400000, archived: false,
  }));
  fs.writeFileSync(wire, `${JSON.stringify({ type: 'turn.prompt', time: 1766030400, promptId: 'p1', input: 'unique audit alpha beta' })}\n`);
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('搜索索引支持无序多关键词标题、正文与角色筛选', { skip: HAS_PYTHON ? false : '需要 Python FTS5' }, () => {
  const home = tempDir('kcm-search-index-');
  try {
    writeSession(home);
    const result = JSON.parse(runPython(`
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'components', 'search'))})
import search_sessions_probe as probe
probe.assert_search_support()
db = probe.open_db(Path(${JSON.stringify(path.join(home, 'index.sqlite3'))}))
probe.index_files(db, Path(${JSON.stringify(path.join(home, 'sessions'))}), None)
print(json.dumps({
  'title': probe.search_page(db, 'alpha beta', 30, None, 'all', None, 'title')[1],
  'content': probe.search_page(db, 'beta alpha', 30, None, 'all', None, 'content')[1],
  'user': probe.search_page(db, 'alpha beta', 30, None, 'all', None, 'content', role='user')[1],
  'assistant': probe.search_page(db, 'alpha beta', 30, None, 'all', None, 'content', role='assistant')[1],
}))
`));
    assert.deepEqual(result, { title: 1, content: 1, user: 1, assistant: 0 });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Windows 进程分支读取身份与存活状态，不调用 os.kill', () => {
  const result = JSON.parse(runPython(`
import json, os, sys
from types import SimpleNamespace
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'components', 'search'))})
import process_utils as probe
os.name = 'nt'
def fake_run(args):
    if args[0] == 'powershell':
        return SimpleNamespace(returncode=0, stdout='Kimi Code.exe --inspect supervisor.py')
    if args[0] == 'tasklist':
        return SimpleNamespace(returncode=0, stdout='"Kimi Code.exe","42","Console","1","100 K"')
    raise AssertionError(args)
probe.run_process = fake_run
def forbidden_kill(*_args):
    raise AssertionError('os.kill must not be used for Windows liveness')
os.kill = forbidden_kill
print(json.dumps({
    'command': probe.process_command(42),
    'alive': probe.process_alive(42),
    'invalid': probe.process_alive(0),
}))
`));
  assert.match(result.command, /Kimi Code\.exe.*supervisor\.py/);
  assert.equal(result.alive, true);
  assert.equal(result.invalid, false);
});

test('搜索 HTTP 服务执行鉴权、索引与查询', { skip: HAS_PYTHON ? false : '需要 Python FTS5' }, async (t) => {
  const home = tempDir('kcm-search-http-');
  writeSession(home);
  const port = await reservePort();
  const child = spawn(PYTHON, [
    path.join(ROOT, 'components', 'search', 'service.py'),
    '--client-pid', String(process.pid), '--port', String(port),
  ], {
    cwd: ROOT,
    env: { ...process.env, KIMI_CODE_HOME: home },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    child.kill('SIGTERM');
    const exited = await Promise.race([once(child, 'exit'), sleep(3000).then(() => false)]);
    if (exited === false) child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  });
  const stateFile = path.join(home, 'kcm', 'search', 'data', 'service.json');
  let state = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (fs.existsSync(stateFile)) {
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      break;
    }
    if (child.exitCode !== null) assert.fail(`搜索服务提前退出：${stderr}`);
    await sleep(50);
  }
  assert.ok(state, '服务状态文件应及时生成');
  const call = (route, authenticated = true) => fetch(state.origin + route, {
    headers: authenticated ? { 'X-Search-Token': state.token } : {},
  });
  const unauthorized = await call('/health', false);
  assert.equal(unauthorized.status, 401);
  await unauthorized.body?.cancel();
  const indexed = await call('/reindex');
  assert.equal(indexed.status, 200);
  assert.equal((await indexed.json()).ok, true);
  const searched = await call('/search?q=unique+audit');
  assert.equal(searched.status, 200);
  const body = await searched.json();
  assert.equal(body.total, 1);
  assert.equal(body.results[0].session_id, 'session_one');
});
