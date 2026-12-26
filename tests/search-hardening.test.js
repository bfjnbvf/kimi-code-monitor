import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEARCH_DIR = path.join(ROOT, 'components', 'search');
const PYTHON = process.env.KCM_PYTHON || 'python3';
const TOML_CHECK_PYTHON = [PYTHON, '/opt/homebrew/bin/python3.13', 'python3.13', 'python3'].find((bin) =>
  spawnSync(bin, ['-c', 'import tomllib'], { encoding: 'utf8' }).status === 0
) || '';
const HAS_PYTHON = spawnSync(PYTHON, ['-c', "import sqlite3; db=sqlite3.connect(':memory:'); db.execute(\"CREATE VIRTUAL TABLE t USING fts5(text, tokenize='trigram')\")"], { encoding: 'utf8' }).status === 0;
const PY_SKIP = HAS_PYTHON ? false : '需要 Python FTS5';

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const FALLBACK_HOME = tempDir('kcm-search-fallback-home-');
process.on('exit', () => {
  try { fs.rmSync(FALLBACK_HOME, { recursive: true, force: true }); } catch {}
});

function runPy(source, env = {}) {
  const merged = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...env };
  if (!merged.KIMI_CODE_HOME) merged.KIMI_CODE_HOME = FALLBACK_HOME;
  return execFileSync(PYTHON, ['-c', source], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 90000,
    env: merged,
  });
}

function checkToml(text) {
  if (!TOML_CHECK_PYTHON) return;
  const result = spawnSync(TOML_CHECK_PYTHON, ['-c', 'import sys, tomllib; tomllib.loads(sys.stdin.read())'], {
    input: text,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `生成的 config.toml 不是合法 TOML：${result.stderr}\n${text}`);
}

function cleanupDirProcesses(dir) {
  const script = String.raw`
import os, sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
from process_utils import list_process_commands, terminate_pids, process_command
root = ${JSON.stringify(dir)}
targets = []
for pid, command in list_process_commands().items():
    if pid != os.getpid() and root in command and ("supervisor.py" in command or "service.py" in command or command.startswith(root + "/Kimi Code")):
        targets.append(pid)
def verify(pid):
    command = process_command(pid)
    return root in command and ("supervisor.py" in command or "service.py" in command or command.startswith(root + "/Kimi Code"))
terminate_pids(targets, timeout=3.0, verify=verify)
`;
  spawnSync(PYTHON, ['-c', script], { encoding: 'utf8', timeout: 20000 });
}

function setupTrackedDir(t, prefix) {
  const dir = tempDir(prefix);
  t.after(() => {
    cleanupDirProcesses(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => { child.removeListener('exit', onExit); resolve(false); }, timeoutMs);
    const onExit = () => { clearTimeout(timer); resolve(true); };
    child.once('exit', onExit);
  });
}

async function stopChild(child, timeoutMs = 4000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await waitExit(child, timeoutMs);
  if (!exited && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await waitExit(child, 2000);
  }
}

function startFakeClient(home, label = 'Kimi Code') {
  const executable = path.join(home, label);
  fs.symlinkSync(process.execPath, executable);
  const child = spawn(executable, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  child.unref();
  const instances = path.join(home, 'server', 'instances');
  fs.mkdirSync(instances, { recursive: true });
  fs.writeFileSync(path.join(instances, label.replace(/\s+/g, '-') + '.json'), JSON.stringify({
    product: 'kimi-code-desktop', pid: child.pid, heartbeat_at: Date.now() / 1000,
  }));
  return child;
}

function writeSession(home, text = 'unique audit alpha beta') {
  const session = path.join(home, 'sessions', 'workspace', 'session_one');
  const wire = path.join(session, 'agents', 'main', 'wire.jsonl');
  fs.mkdirSync(path.dirname(wire), { recursive: true });
  fs.writeFileSync(path.join(session, 'state.json'), JSON.stringify({
    title: 'beta alpha', cwd: '/tmp/project', updatedAt: 1766030400000, archived: false,
  }));
  fs.writeFileSync(wire, `${JSON.stringify({ type: 'turn.prompt', time: 1766030400, promptId: 'p1', input: text })}\n`);
}

function rawHttp(port, rawHeaders) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(Buffer.concat([
        Buffer.from(`GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n`, 'latin1'),
        Buffer.from(rawHeaders, 'latin1'),
        Buffer.from('\r\n', 'latin1'),
      ]));
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
    socket.on('error', reject);
  });
}

test('fts_query 合并单 MATCH、32 短词上限与刁钻词查询不触发 503', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-fts-');
  try {
    const output = JSON.parse(runPy(String.raw`
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import search_sessions_probe as probe

dir = Path(${JSON.stringify(dir)})
db = probe.open_db(dir / 'index.sqlite3')
db.execute("INSERT INTO sessions(id, workspace, title, updated_at) VALUES ('s1', 'ws', 't1', 100)")
db.execute("INSERT INTO sessions(id, workspace, title, updated_at) VALUES ('s2', 'ws', 't2', 100)")

def add_message(sid, key, text):
    cur = db.execute("INSERT INTO messages(session_id, agent, role, ts, text, event_type, line_no, message_key) VALUES (?, 'main', 'user', 1, ?, 'turn.prompt', 1, ?)", (sid, text, key))
    db.execute("INSERT INTO messages_fts(rowid, text) VALUES (?, ?)", (cur.lastrowid, text))

q20 = ' '.join(f'alpha{i:02d}' for i in range(20))
add_message('s1', 'm1', 'sharedanchor ' + q20)
add_message('s2', 'm2', 'sharedanchor alpha00')

clause, params = probe.fts_query(q20)
assert clause.count('messages_fts MATCH ?') == 1, clause
assert len(params) == 1, params
r = probe.search(db, q20, 30, None, 'all', None, 'content')
assert len(r) == 1 and r[0][0][0] == 's1', r

q1500 = ' '.join(f'word{i:04d}' for i in range(1500))
add_message('s1', 'm1500', ' '.join(f'word{i:04d}' for i in range(1500)))
c1500, p1500 = probe.fts_query(q1500)
assert c1500.count('messages_fts MATCH ?') == 1
rows1500 = probe.search(db, q1500, 30, None, 'all', None, 'content')
assert len(rows1500) == 1, len(rows1500)

pairs = []
for a in 'abcdefgh':
    for b in 'abcdefgh':
        pairs.append(a + b)
shorts = pairs[:40]
short_q = ' '.join(shorts)
full_text = 'commonanchor ' + ' '.join(shorts)
missing35_text = 'commonanchor ' + ' '.join(t for i, t in enumerate(shorts) if i != 34)
add_message('s1', 'short_full', full_text)
add_message('s2', 'short_missing35', missing35_text)
assert probe.matches_query(full_text, short_q) == 1
assert probe.matches_query(missing35_text, short_q) == 0
mixed_q = 'commonanchor ' + short_q
mc, mp = probe.fts_query(mixed_q)
assert mc.count('messages_fts MATCH ?') == 1
assert mc.count("m.text LIKE ? ESCAPE '\\'") == 32, mc
assert len(mp) == 33, len(mp)
mrows = probe.search_page(db, mixed_q, 30, None, 'all', None, 'content')[0]
assert [row[0] for row, _ in mrows] == ['s1'], mrows

# 去重保序与刁钻字符
dc, dp = probe.fts_query('alpha00 alpha00 a"b ORterm x*y "z')
assert dc.count('messages_fts MATCH ?') == 1
assert dp[-1].count('"alpha00"') == 1, dp[-1]
probe.search_page(db, 'alpha00 "OR" x*y', 30, None, 'all', None, 'content')
probe.search_page(db, 'a"b', 30, None, 'all', None, 'content')
pure_short, pure_params = probe.fts_query(' '.join(pairs[:45]))
assert pure_short.count('m.text LIKE ? ESCAPE') == 32 and 'MATCH' not in pure_short
assert len(pure_params) == 32
print(json.dumps({'ok': True}))
`));
    assert.equal(output.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI search 正常输出解包字段，index_files 根目录缺失不清库，半行游标增量续读', { skip: PY_SKIP }, () => {
  const home = tempDir('kcm-search-inc-');
  try {
    const wireDir = path.join(home, 'sessions', 'ws', 'session_a', 'agents', 'main');
    fs.mkdirSync(wireDir, { recursive: true });
    const wire = path.join(wireDir, 'wire.jsonl');
    const line1 = JSON.stringify({ type: 'turn.prompt', time: 1766030400, promptId: 'p1', input: 'firstline uniqueword' }) + '\n';
    const line2obj = { type: 'turn.prompt', time: 1766030401, promptId: 'p2', input: 'secondline completebody' };
    const line2full = JSON.stringify(line2obj) + '\n';
    const half = line2full.slice(0, 25);
    fs.writeFileSync(wire, line1 + half);

    const result = JSON.parse(runPy(String.raw`
import json, shutil, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import search_sessions_probe as probe

home = Path(${JSON.stringify(home)})
db = probe.open_db(home / 'index.sqlite3')
sroot = home / 'sessions'
r1 = probe.index_files(db, sroot, None)
prev = db.execute("SELECT size, offset FROM files").fetchone()
assert r1['full_reindexed_files'] == 1 and prev[1] < prev[0], (r1, prev)

with open(home / 'sessions/ws/session_a/agents/main/wire.jsonl', 'a', encoding='utf-8') as f:
    f.write(${JSON.stringify(line2full.slice(25))})
    f.write(${JSON.stringify(JSON.stringify({ type: 'turn.prompt', time: 1766030402, promptId: 'p3', input: 'thirdline tail' }) + '\n')})
r2 = probe.index_files(db, sroot, None)
texts = [row[0] for row in db.execute("SELECT text FROM messages ORDER BY id").fetchall()]
assert r2['appended_files'] == 1 and r2['full_reindexed_files'] == 0, r2
assert len(texts) == 3 and 'secondline completebody' in texts[1], texts

shutil.rmtree(home / 'sessions')
r3 = probe.index_files(db, sroot, None)
assert r3['deleted_files'] == 0 and r3['selected_files'] == 0
assert db.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 3
expected_keys = {"selected_files","full_reindexed_files","appended_files","skipped_files","deleted_files","failed_files","new_records","selected_source_bytes","elapsed_seconds"}
assert set(r3.keys()) == expected_keys
print(json.dumps({'ok': True}))
`));

    assert.equal(result.ok, true);
    const cli = spawnSync(PYTHON, [
      path.join(SEARCH_DIR, 'search_sessions_probe.py'),
      '--index', path.join(home, 'index.sqlite3'),
      'search', 'firstline',
    ], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const rows = cli.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].session_id, 'session_a');
    assert.match(rows[0].snippet, /firstline/);
    assert.ok(rows[0].time);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('match_snippet 超过 512 锚点时等距采样仍命中稀有目标窗口', { skip: PY_SKIP }, () => {
  const out = JSON.parse(runPy(String.raw`
import json, sys, time
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import search_sessions_probe as probe
text = ("commonword padding segment " * 3000) + " raretarget final window " + ("commonword trailing text " * 3000)
start = time.monotonic()
snippet = probe.match_snippet(text, "commonword raretarget")
elapsed = time.monotonic() - start
short = probe.match_snippet("alpha middle beta", "alpha beta")
print(json.dumps({'hasRare': 'raretarget' in snippet, 'len': len(snippet), 'elapsed': elapsed, 'short': short}))
`));
  assert.equal(out.hasRare, true);
  assert.ok(out.len <= 170, out.len);
  assert.ok(out.elapsed < 2, out.elapsed);
});

test('instance_lock 跨进程互斥与超时', { skip: PY_SKIP }, async () => {
  const dir = tempDir('kcm-search-lock-');
  const lockPath = path.join(dir, 'sub', 'supervisor.lock');
  const holder = spawn(PYTHON, ['-c', `
import sys, time
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
from process_utils import instance_lock
with instance_lock(${JSON.stringify(lockPath)}, timeout=2):
    print("locked", flush=True)
    time.sleep(3)
`], { stdio: ['ignore', 'pipe', 'pipe'] });
  await once(holder.stdout, 'data');
  try {
    const result = spawnSync(PYTHON, ['-c', `
import sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
from process_utils import instance_lock
try:
    with instance_lock(${JSON.stringify(lockPath)}, timeout=0.3):
        print("acquired")
except TimeoutError:
    print("timeout")
`], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.stdout.trim(), 'timeout');
  } finally {
    await stopChild(holder);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('ensure_hook / remove_hook 处理 CRLF、备份、权限、EOF 无换行与内联 hooks 拒绝', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-toml-');
  try {
    runPy(String.raw`
import json, os, stat, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install

root = Path(${JSON.stringify(dir)})
cfg = root / 'config.toml'
install.CONFIG_TOML = cfg

# 1. 不存在时创建 + 0600 + 幂等
install.ensure_hook()
assert cfg.is_file()
first = cfg.read_bytes()
assert b'\r' not in first and install.HOOK_BEGIN.encode() in first
assert stat.S_IMODE(cfg.stat().st_mode) == 0o600, oct(stat.S_IMODE(cfg.stat().st_mode))
install.ensure_hook()
assert cfg.read_bytes() == first
(root / 'new_config.toml').write_bytes(first)

# 2. CRLF + 多行字符串空行 + [other] hooks 不拒绝 + 保留 mode 与备份
crlf = 'title = """\r\nalpha\r\n\r\n\r\nbeta\r\n"""\r\n[other]\r\nhooks = [1, 2]\r\n'
cfg.write_bytes(crlf.encode('utf-8'))
cfg.chmod(0o640)
install.ensure_hook()
after = cfg.read_bytes().decode('utf-8')
assert install.HOOK_BEGIN in after and '\r\n' in after
assert 'alpha\r\n\r\n\r\nbeta\r\n' in after
assert '[other]\r\nhooks = [1, 2]\r\n' in after
assert stat.S_IMODE(cfg.stat().st_mode) == 0o640
backup = root / 'config.toml.bak-kcs'
assert backup.read_bytes().decode('utf-8') == crlf
assert stat.S_IMODE(backup.stat().st_mode) == 0o640
with open(root / 'crlf_with_hook.toml', 'w', encoding='utf-8', newline='') as fh:
    fh.write(after)
install.remove_hook()
removed = cfg.read_bytes().decode('utf-8')
assert install.HOOK_BEGIN not in removed and install.HOOK_END not in removed
assert 'alpha\r\n\r\n\r\nbeta\r\n' in removed and '[other]\r\nhooks = [1, 2]\r\n' in removed
assert '\n' not in removed.replace('\r\n', ''), repr(removed)
assert stat.S_IMODE(cfg.stat().st_mode) == 0o640

# 3. EOF 无换行 + LF 无多余空行压缩
cfg.write_bytes(('x = """\n1\n\n\n2\n"""\n' + install.hook_block().strip('\n')).encode('utf-8'))
install.remove_hook()
assert cfg.read_text(encoding='utf-8') == 'x = """\n1\n\n\n2\n"""\n'
install.remove_hook()

# 4. 内联/点键/[hooks] 拒绝且原文件不变
bad_cases = [
    'hooks = [{ event = "SessionStart", command = "true" }]\n',
    'hooks.foo = "bar"\n',
    'hooks = [\n  { event = "SessionStart" },\n]\n',
    '[hooks]\nevent = "x"\n',
]
for i, bad in enumerate(bad_cases):
    p = root / f'bad_{i}.toml'
    p.write_text(bad, encoding='utf-8')
    install.CONFIG_TOML = p
    try:
        install.ensure_hook()
        raise AssertionError('should reject ' + bad)
    except RuntimeError:
        pass
    assert p.read_text(encoding='utf-8') == bad

# 5. remove_hook 写失败向上抛出（不静默）
cfg2 = root / 'failwrite.toml'
cfg2.write_text('a = 1\n' + install.hook_block(), encoding='utf-8')
install.CONFIG_TOML = cfg2
orig_atomic = install.atomic_write
def boom(*args, **kwargs):
    raise OSError('disk full')
install.atomic_write = boom
try:
    install.remove_hook()
    raise AssertionError('remove_hook must propagate OSError')
except OSError:
    pass
finally:
    install.atomic_write = orig_atomic
print(json.dumps({'ok': True}))
`, { KIMI_CODE_HOME: dir });

    if (TOML_CHECK_PYTHON) {
      checkToml(fs.readFileSync(path.join(dir, 'new_config.toml'), 'utf8'));
      checkToml(fs.readFileSync(path.join(dir, 'crlf_with_hook.toml'), 'utf8'));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install() 遇内联 hooks 在改 index.html 前失败，kcmctl 回滚路径不留孤儿钩子', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-install-toml-');
  try {
    const out = JSON.parse(runPy(String.raw`
import json, os, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install, adapter
install.stop_services = lambda: None

root = Path(${JSON.stringify(dir)})
dist = root / 'desktop-dist'
dist.mkdir(parents=True)
html = '<!DOCTYPE html><html><head></head><body></body></html>\n'
(dist / 'index.html').write_text(html, encoding='utf-8')
cfg = root / 'config.toml'
install.CONFIG_TOML = cfg
inline = 'hooks = [{event="SessionStart", command="true"}]\n'
cfg.write_text(inline, encoding='utf-8')
adapter.core.CONFIG_TOML = cfg

# 直接 install 应在任何 index.html 修改前失败
try:
    install.install(dist, quiet=True)
    raise AssertionError('install must fail on inline hooks')
except RuntimeError:
    pass
assert (dist / 'index.html').read_text(encoding='utf-8') == html
assert not (dist / 'kcm-search').exists()
assert cfg.read_text(encoding='utf-8') == inline

# adapter.install_component 经 main 抛错退出码由 __main__ 处理；uninstall 回滚在 inline hooks 下正常成功
try:
    adapter.install_component(str(dist))
    raise AssertionError('install_component must fail')
except RuntimeError:
    pass
assert (dist / 'index.html').read_text(encoding='utf-8') == html
res = adapter.uninstall_component(str(dist))
assert res['ok'] is True and cfg.read_text(encoding='utf-8') == inline

# adapter.restore 钩子状态同步：恢复为未安装态时清除钩子，恢复为启用态时补齐钩子
import shutil
app_dist = dist
(dist / 'index.html').write_text('<html><head><script src="/kcm-search/loader.js"></script></head></html>', encoding='utf-8')
(dist / 'kcm-search').mkdir()
(dist / 'kcm-search' / 'loader.js').write_text('// loader', encoding='utf-8')
cfg.write_text('x = 1\n', encoding='utf-8')
install.ensure_hook()
snap_enabled = root / 'snap-enabled'
adapter.snapshot(str(dist), str(snap_enabled))

# 构造未安装态快照
install.remove_hook()
(dist / 'index.html').write_text(html, encoding='utf-8')
shutil.rmtree(dist / 'kcm-search')
snap_disabled = root / 'snap-disabled'
adapter.snapshot(str(dist), str(snap_disabled))

# 恢复到未安装快照：钩子应被摘除
cfg.write_text('x = 1\n' + install.hook_block(), encoding='utf-8')
adapter.restore(str(dist), str(snap_disabled))
assert install.HOOK_BEGIN not in cfg.read_text(encoding='utf-8')

# 恢复到启用快照（禁止真实 ensure_service）：钩子应被保留
adapter.core.ensure_service = lambda: {'origin': 'http://127.0.0.1:1', 'token': 't'}
install.remove_hook()
adapter.restore(str(dist), str(snap_enabled))
assert install.HOOK_BEGIN in cfg.read_text(encoding='utf-8')
print(json.dumps({'ok': True}))
`, { KIMI_CODE_HOME: dir }));
    assert.equal(out.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensure.py 并发启动只拉起一个守护进程；ensure_service 核对 client_pid 并按需重启', { skip: PY_SKIP }, async (t) => {
  const dir = setupTrackedDir(t, 'kcm-search-conc-');
  const fakeClient = startFakeClient(dir);
  t.after(async () => {
    await stopChild(fakeClient);
  });
  const controlPort = await reservePort();
  const servicePort = await reservePort();
  const env = {
    ...process.env,
    KIMI_CODE_HOME: dir,
    KCM_SEARCH_CONTROL_PORT: String(controlPort),
    KCM_SEARCH_SERVICE_PORT: String(servicePort),
  };

  runPy(String.raw`
import sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install, ensure
assert install.LOCK_PATH == ensure.LOCK_PATH
install.copy_runtime()
`, { ...env });

  // 运行目录中的 ensure.py 是实际钩子调用的脚本，使用它（SUPERVISOR 指向 runtime）
  const runtimeEnsure = path.join(dir, 'kcm', 'search', 'runtime', 'ensure.py');
  const children = [0, 1, 2].map(() => spawn(PYTHON, [runtimeEnsure], { env, stdio: 'ignore' }));
  const codes = await Promise.all(children.map((c) => once(c, 'exit').then(([code]) => code)));
  assert.deepEqual(codes, [0, 0, 0]);

  const dataDir = path.join(dir, 'kcm', 'search', 'data');
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'supervisor.json'), 'utf8'));
  assert.equal(state.client_pid, fakeClient.pid);
  assert.ok(fs.existsSync(path.join(dataDir, 'supervisor.lock')));

  const countSupervisors = () => Number(runPy(String.raw`
import sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
from process_utils import list_process_commands, is_our_instance_process
c = list_process_commands()
script = ${JSON.stringify(path.join(dir, 'kcm', 'search', 'runtime', 'supervisor.py'))}
print(sum(1 for cmd in c.values() if is_our_instance_process(cmd, script, {"--data-dir": ${JSON.stringify(dataDir)}})))
`, { ...env }).trim());
  assert.equal(countSupervisors(), 1);

  // 切换为客户端 B：ensure_service 应在锁内停掉旧守护并重启为新 client_pid
  const fakeClient2 = startFakeClient(dir, 'Kimi Code B');
  t.after(async () => {
    await stopChild(fakeClient2);
  });
  fs.rmSync(path.join(dir, 'server', 'instances', 'Kimi-Code.json'), { force: true });
  fs.writeFileSync(path.join(dir, 'server', 'instances', 'Kimi-Code-B.json'), JSON.stringify({
    product: 'kimi-code-desktop', pid: fakeClient2.pid, heartbeat_at: Date.now() / 1000,
  }));
  const after = JSON.parse(runPy(String.raw`
import json, sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install
res = install.ensure_service()
print(json.dumps({'res': res, 'state': install.read_control_state()}))
`, { ...env }));
  assert.equal(after.state.client_pid, fakeClient2.pid);
  assert.notEqual(after.state.pid, state.pid);
  assert.equal(countSupervisors(), 1);
  const health = await fetch(after.res.origin + '/health', { headers: { 'X-Search-Token': after.res.token } });
  assert.equal(health.status, 200);

  // client_pid() 为 None 时保守复用当前守护（不重启）
  fs.renameSync(path.join(dir, 'server', 'instances'), path.join(dir, 'server', 'instances-moved'));
  const conservative = JSON.parse(runPy(String.raw`
import json, sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install
res = install.ensure_service()
print(json.dumps({'res': res, 'state': install.read_control_state()}))
`, { ...env }));
  assert.equal(conservative.state.pid, after.state.pid);
  assert.equal(countSupervisors(), 1);

  // stop_services 后 0 残留
  runPy(`import sys; sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)}); import install; install.stop_services()`, { ...env });
  assert.equal(countSupervisors(), 0);
});

test('supervisor 控制端口冲突：健康同实例退出 0，外来占用者报错退出', { skip: PY_SKIP }, async (t) => {
  const dir = setupTrackedDir(t, 'kcm-search-port-');
  const controlPort = await reservePort();
  const servicePort = await reservePort();
  const dataDir = path.join(dir, 'data');
  const supervisorPath = path.join(SEARCH_DIR, 'supervisor.py');
  const child = spawn(PYTHON, [
    supervisorPath,
    '--client-pid', String(process.pid),
    '--data-dir', dataDir,
    '--sessions', path.join(dir, 'sessions'),
    '--control-port', String(controlPort),
    '--service-port', String(servicePort),
  ], { env: { ...process.env, KIMI_CODE_HOME: dir }, stdio: 'ignore' });
  t.after(() => stopChild(child));

  const stateFile = path.join(dataDir, 'supervisor.json');
  for (let i = 0; i < 100 && !fs.existsSync(stateFile); i += 1) await sleep(50);
  assert.ok(fs.existsSync(stateFile));
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.pid, child.pid);

  // 健康同实例：重复实例直接退出 0 且不覆盖 state
  const dup = spawnSync(PYTHON, [
    supervisorPath,
    '--client-pid', String(process.pid),
    '--data-dir', dataDir,
    '--sessions', path.join(dir, 'sessions'),
    '--control-port', String(controlPort),
    '--service-port', String(servicePort),
  ], { env: { ...process.env, KIMI_CODE_HOME: dir }, encoding: 'utf8', timeout: 15000 });
  assert.equal(dup.status, 0, dup.stderr);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pid, child.pid);

  // /health 与 /wake 的非 ASCII token 返回 401 而非断连
  const badAuth = await rawHttp(controlPort, 'X-Search-Token: é\r\n');
  assert.match(badAuth, /^HTTP\/1\.[01] 401/);
  const okHealth = await fetch(`http://127.0.0.1:${controlPort}/health`, { headers: { 'X-Search-Token': state.token } });
  assert.equal(okHealth.status, 200);

  // 外来占用者：保守退出非 0 并写 stderr
  const foreignPort = await reservePort();
  const foreignServer = net.createServer();
  await new Promise((resolve) => foreignServer.listen(foreignPort, '127.0.0.1', resolve));
  try {
    const foreign = spawnSync(PYTHON, [
      supervisorPath,
      '--client-pid', String(process.pid),
      '--data-dir', path.join(dir, 'other-data'),
      '--sessions', path.join(dir, 'sessions'),
      '--control-port', String(foreignPort),
      '--service-port', String(servicePort),
    ], { env: { ...process.env, KIMI_CODE_HOME: dir }, encoding: 'utf8', timeout: 15000 });
    assert.notEqual(foreign.status, 0);
    assert.match(foreign.stderr, /被占用/);
    assert.equal(fs.existsSync(path.join(dir, 'other-data', 'supervisor.json')), false);
  } finally {
    await new Promise((resolve) => foreignServer.close(resolve));
  }
});

test('stop_services 清理 state 之外的孤儿 supervisor/service 且不杀其他实例与诱饵进程', { skip: PY_SKIP }, async (t) => {
  const dir = setupTrackedDir(t, 'kcm-search-clean-');
  const otherDir = tempDir('kcm-search-decoy-');
  t.after(() => {
    cleanupDirProcesses(otherDir);
    fs.rmSync(otherDir, { recursive: true, force: true });
  });
  const out = JSON.parse(runPy(String.raw`
import json, os, subprocess, sys, time
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install
from process_utils import process_alive, process_command

home = Path(${JSON.stringify(dir)})
other = Path(${JSON.stringify(otherDir)})
install.copy_runtime()
sup_script = install.RUNTIME_DIR / 'supervisor.py'
svc_script = install.RUNTIME_DIR / 'service.py'

# 孤儿 service：state 写在非默认文件名，只有 --index 能定位
p_orphan_svc = subprocess.Popen([
    sys.executable, str(svc_script), '--client-pid', str(os.getpid()),
    '--idle-seconds', '3600', '--sessions', str(home / 'sessions'),
    '--index', str(install.DATA_DIR / 'sessions.sqlite3'),
    '--state', str(install.DATA_DIR / 'hidden-service.json'),
    '--port', '0',
], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

# 孤儿 supervisor：先正常写 state，随后删除 state 文件，只能靠 --data-dir 扫描找到
p_orphan_sup = subprocess.Popen([
    sys.executable, str(sup_script), '--client-pid', str(os.getpid()),
    '--data-dir', str(install.DATA_DIR), '--sessions', str(home / 'sessions'),
    '--control-port', '0',
], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

# 其他实例的 service.py（同脚本路径，但 --index / --state 指向别的数据目录）
p_other = subprocess.Popen([
    sys.executable, str(svc_script), '--client-pid', str(os.getpid()),
    '--idle-seconds', '3600', '--sessions', str(other / 'sessions'),
    '--index', str(other / 'sessions.sqlite3'),
    '--state', str(other / 'service.json'),
    '--port', '0',
], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

for _ in range(100):
    if (install.DATA_DIR / 'supervisor.json').exists() and (install.DATA_DIR / 'hidden-service.json').exists():
        break
    time.sleep(0.05)
time.sleep(0.5)
# 删除 state 文件，强制走兜底扫描
for f in [install.SUPERVISOR_STATE, install.STATE]:
    f.unlink(missing_ok=True)
install.SUPERVISOR_STATE.unlink(missing_ok=True)
(install.DATA_DIR / 'supervisor.json').unlink(missing_ok=True)

install.stop_services()
for _ in range(40):
    if p_orphan_svc.poll() is not None and p_orphan_sup.poll() is not None:
        break
    time.sleep(0.05)
res = {
    'orphan_svc_alive': p_orphan_svc.poll() is None,
    'orphan_sup_alive': p_orphan_sup.poll() is None,
    'other_alive': p_other.poll() is None and str(svc_script) in process_command(p_other.pid),
}
# 只清理由本测试拉起的 other 进程
p_other.terminate()
try:
    p_other.wait(timeout=3)
except Exception:
    p_other.kill()
print(json.dumps(res))
`, { KIMI_CODE_HOME: dir }));
  assert.deepEqual(out, { orphan_svc_alive: false, orphan_sup_alive: false, other_alive: true });
});


test('service.py 非 ASCII token 返回 401 不断连，合法 token 正常访问', { skip: PY_SKIP }, async (t) => {
  const dir = setupTrackedDir(t, 'kcm-search-svc-auth-');
  const port = await reservePort();
  const child = spawn(PYTHON, [
    path.join(SEARCH_DIR, 'service.py'),
    '--client-pid', String(process.pid),
    '--port', String(port),
  ], { env: { ...process.env, KIMI_CODE_HOME: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.setEncoding('utf8');
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  t.after(() => stopChild(child));

  const stateFile = path.join(dir, 'kcm', 'search', 'data', 'service.json');
  let state = null;
  for (let i = 0; i < 100; i += 1) {
    if (fs.existsSync(stateFile)) {
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      break;
    }
    if (child.exitCode !== null) assert.fail(`service 提前退出：${stderr}`);
    await sleep(50);
  }
  assert.ok(state);

  const bad1 = await rawHttp(port, 'X-Search-Token: é\r\n');
  assert.match(bad1, /^HTTP\/1\.[01] 401/);
  const bad2 = await rawHttp(port, 'X-Search-Token: Ã©\r\n'); // UTF-8 bytes of é decoded as latin1
  assert.match(bad2, /^HTTP\/1\.[01] 401/);
  const ok = await fetch(`http://127.0.0.1:${port}/health`, { headers: { 'X-Search-Token': state.token } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).ok, true);
});

test('/reindex single-flight 与 warmup 共享结果且并发只扫一次，异常正确传播给等待者', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-singleflight-');
  try {
    writeSession(dir);
    const out = JSON.parse(runPy(String.raw`
import json, sys, threading, time
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import service

dir = Path(${JSON.stringify(dir)})
server = ThreadingHTTPServer(('127.0.0.1', 0), service.SearchHandler)
server.token = 'tok'
server.index_path = dir / 'data' / 'index.sqlite3'
server.sessions_root = dir / 'sessions'
server.last_request = time.time()
server.index_lock = threading.Lock()
server.reindex_cond = threading.Condition()
server.reindex_in_progress = False
server.reindex_last_result = None
server.reindex_last_error = None

orig_index = service.probe.index_files
calls = {'n': 0}
def slow_index(db, root, limit):
    calls['n'] += 1
    time.sleep(0.4)
    return orig_index(db, root, limit)
service.probe.index_files = slow_index

t = threading.Thread(target=server.serve_forever, daemon=True)
t.start()

# warmup 与 5 个并发 HTTP /reindex 重叠：全部复用同一轮
warmup_results = []
wt = threading.Thread(target=lambda: warmup_results.append(service.run_index(server)))
wt.start()
time.sleep(0.05)  # 确保 warmup 已进入执行态

def http_reindex(_):
    req = Request(f'http://127.0.0.1:{server.server_port}/reindex', headers={'X-Search-Token': 'tok'})
    with urlopen(req, timeout=20) as resp:
        return resp.status, json.loads(resp.read().decode('utf-8'))

with ThreadPoolExecutor(max_workers=5) as pool:
    results = list(pool.map(http_reindex, range(5)))
wt.join(timeout=10)
assert calls['n'] == 1, calls['n']
assert all(st == 200 and body['ok'] and body['result'] == warmup_results[0] for st, body in results), results

# 后续新一轮调用可再次执行；执行者异常时所有并发等待者收到错误且不重试刷屏
entered = threading.Event()
release = threading.Event()
def failing_index(db, root, limit):
    calls['fail'] = calls.get('fail', 0) + 1
    entered.set()
    release.wait(timeout=10)
    raise OSError('boom-index')
service.probe.index_files = failing_index

def exec_one():
    try:
        service.run_index(server)
        return 'no-error'
    except Exception as e:
        return type(e).__name__ + ':' + str(e)

leader = threading.Thread(target=lambda: leader_errs.append(exec_one()))
leader_errs = []
leader.start()
assert entered.wait(timeout=5)
with ThreadPoolExecutor(max_workers=4) as pool:
    futs = [pool.submit(exec_one) for _ in range(4)]
    time.sleep(0.2)
    release.set()
    followers = [f.result(timeout=5) for f in futs]
leader.join(timeout=5)
errs = leader_errs + followers
assert calls['fail'] == 1, calls
assert all('boom-index' in e and e != 'no-error' for e in errs), errs

service.probe.index_files = orig_index
after = service.run_index(server)
assert after['selected_files'] == 1
server.shutdown()
server.server_close()
print(json.dumps({'ok': True}))
`));
    assert.equal(out.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForJs(fn, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleepMs(25);
  }
  throw new Error('等待前端状态超时');
}

function makeDom(extraAside = '') {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <aside id="sidebar">${extraAside}</aside>
    <div class="sd-body">
      <div class="sd-search"><input value="alpha"></div>
      <div class="sd-list"><button class="native-result">原生结果</button></div>
      <div class="sd-foot"></div>
    </div>
  </body></html>`, { url: 'https://client.test/', runScripts: 'outside-only' });
  dom.window.HTMLCanvasElement.prototype.getContext = () => ({
    measureText: (text) => ({ width: String(text).length * 7 }),
  });
  dom.window.__KCS_CONFIG = {
    origin: 'http://127.0.0.1:17893',
    controlOrigin: 'http://127.0.0.1:17894',
    token: 'fixture-token',
  };
  return dom;
}

test('前端未勾选全文时输入与筛选不请求 /search，取消勾选清除待执行定时器', async () => {
  const dom = makeDom();
  const { window } = dom;
  const calls = [];
  window.fetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/reindex')) return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
    if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ ok: true, stats: { sessions: 1, last_indexed_at: 1766030400 } }) };
    if (url.includes('/search?')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, total: 0, results: [] }) };
    }
    throw new Error('unexpected ' + url);
  };
  window.eval(fs.readFileSync('components/search/frontend/loader.js', 'utf8'));
  const check = await waitForJs(() => window.document.querySelector('.kcs-check'));
  const input = window.document.querySelector('.sd-search input');
  const searchCount = () => calls.filter((u) => u.includes('/search?')).length;

  input.value = 'hello';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await sleepMs(300);
  assert.equal(searchCount(), 0);
  assert.equal(calls.length, 0, '未勾选时不应发 /health /reindex');

  check.click();
  await waitForJs(() => searchCount() >= 1);
  check.click(); // 取消勾选
  const afterUncheck = searchCount();
  input.value = 'hello again';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await sleepMs(300);
  assert.equal(searchCount(), afterUncheck);

  // 再勾选后输入再立刻取消勾选：180ms 防抖定时器必须被取消
  check.click();
  await sleepMs(250);
  const beforeQuick = searchCount();
  input.value = 'quick debounce';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  check.click();
  await sleepMs(300);
  assert.equal(searchCount(), beforeQuick);

});

test('前端 setSidebarTab 支持中英文标签、优先 role=tab 且不误点外部 Open 按钮', async () => {
  const dom = makeDom(`
    <div role="tab" id="tab-open" aria-checked="false">Open</div>
    <div role="tab" id="tab-done" aria-checked="false">Done</div>
    <button id="btn-open">Open</button>
    <button id="btn-done">Done</button>
  `);
  const { window } = dom;
  window.document.body.insertAdjacentHTML('beforeend', '<button id="outside-open">Open</button>');
  const clicks = { tabOpen: 0, tabDone: 0, btnOpen: 0, btnDone: 0, outside: 0 };
  const map = { 'tab-open': 'tabOpen', 'tab-done': 'tabDone', 'btn-open': 'btnOpen', 'btn-done': 'btnDone', 'outside-open': 'outside' };
  for (const [id, key] of Object.entries(map)) {
    window.document.getElementById(id).addEventListener('click', () => { clicks[key] += 1; });
  }
  let archivedFlag = false;
  window.fetch = async (url) => {
    if (url.includes('/search?')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, total: 1, results: [{
        session_id: 's1', title: 'alpha', workspace: 'ws', role: 'user', ts: 1766030400, archived: archivedFlag, snippet: 'alpha', other_matches: 0,
      }] }) };
    }
    if (url.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ ok: true, stats: { sessions: 1 } }) };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  window.eval(fs.readFileSync('components/search/frontend/loader.js', 'utf8'));
  const check = await waitForJs(() => window.document.querySelector('.kcs-check'));
  check.click();
  const row = await waitForJs(() => window.document.querySelector('.kcs-results .sd-row'));
  row.click();
  assert.equal(clicks.tabOpen, 1);
  assert.equal(clicks.btnOpen, 0);
  assert.equal(clicks.outside, 0);

  // 移除 tab-open 后，open 回退到 aside button 精确匹配（不点外部 Open）
  window.document.getElementById('tab-open').remove();
  row.click();
  assert.equal(clicks.btnOpen, 1);
  assert.equal(clicks.outside, 0);

  // 归档结果：点击 Done 的 role=tab
  archivedFlag = true;
  window.document.querySelector('.sd-search input').dispatchEvent(new window.Event('input', { bubbles: true }));
  await sleepMs(250);
  const rows = window.document.querySelectorAll('.kcs-results .sd-row');
  rows[rows.length - 1].click();
  assert.equal(clicks.tabDone, 1);

});

test('前端 fetchWithTimeout 携带 AbortSignal，超时后走 wake 回退并继续尝试', async () => {
  const dom = makeDom();
  const { window } = dom;
  // 将 >=8000ms 的超时缩短为 10ms 以快速验证超时分支（不影响 180ms 防抖）
  const realSetTimeout = window.setTimeout.bind(window);
  window.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms >= 8000 ? 10 : ms, ...args);

  const urls = [];
  const signals = [];
  window.fetch = (url, init = {}) => {
    urls.push(url);
    if (init.signal) signals.push(init.signal);
    if (url.startsWith('http://127.0.0.1:17893/search')) {
      return new Promise((resolve, reject) => {
        const signal = init.signal;
        if (!signal) return reject(new Error('missing signal'));
        if (signal.aborted) return reject(new window.Error('aborted'));
        signal.addEventListener('abort', () => reject(new window.Error('aborted')), { once: true });
      });
    }
    if (url.endsWith('/wake')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, origin: 'http://127.0.0.1:39999', token: 'woken-token' }) });
    }
    if (url.startsWith('http://127.0.0.1:39999/search')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, total: 0, results: [] }) });
    }
    if (url.endsWith('/health') || url.endsWith('/reindex')) {
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, stats: { sessions: 1 }, result: {} }) });
    }
    return Promise.reject(new Error('unexpected ' + url));
  };

  window.eval(fs.readFileSync('components/search/frontend/loader.js', 'utf8'));
  const check = await waitForJs(() => window.document.querySelector('.kcs-check'));
  check.click();
  await waitForJs(() => urls.some((u) => u.startsWith('http://127.0.0.1:39999/search')));
  assert.ok(urls.some((u) => u.endsWith('/wake')), '超时后应调用 /wake 唤醒回退');
  assert.ok(signals.length > 0, 'fetch 必须携带 AbortSignal');
  await waitForJs(() => window.document.querySelector('.kcs-results .kcs-empty')?.textContent.includes('没有匹配'));

});


test('隔离端口下完整 install 幂等修复、disable 与 uninstall 清理钩子与进程', { skip: PY_SKIP }, async (t) => {
  const dir = setupTrackedDir(t, 'kcm-search-e2e-');
  const fakeClient = startFakeClient(dir);
  t.after(async () => { await stopChild(fakeClient); });
  const controlPort = await reservePort();
  const servicePort = await reservePort();
  const env = {
    ...process.env,
    KIMI_CODE_HOME: dir,
    KCM_SEARCH_CONTROL_PORT: String(controlPort),
    KCM_SEARCH_SERVICE_PORT: String(servicePort),
  };
  const dist = path.join(dir, 'app', 'desktop-dist');
  fs.mkdirSync(dist, { recursive: true });
  const html = '<!DOCTYPE html><html><head></head><body><div id="app"></div></body></html>\n';
  fs.writeFileSync(path.join(dist, 'index.html'), html);

  const runInstall = () => JSON.parse(runPy(String.raw`
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install
install.install(Path(${JSON.stringify(dist)}), quiet=True)
state = install.read_control_state()
print(json.dumps({'state': state, 'hook_count': Path(install.CONFIG_TOML).read_text(encoding='utf-8').count(install.HOOK_BEGIN)}))
`, { ...env }));

  const first = runInstall();
  assert.equal(first.hook_count, 1);
  assert.equal(first.state.client_pid, fakeClient.pid);
  const second = runInstall();
  assert.equal(second.hook_count, 1, '重复 install 不得重复写钩子');
  assert.equal(second.state.client_pid, first.state.client_pid);
  assert.notEqual(second.state.pid, first.state.pid, 'install 会重启服务加载新运行文件');
  const supCount = Number(runPy(String.raw`
import sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
from process_utils import list_process_commands, is_our_instance_process
c = list_process_commands()
script = ${JSON.stringify(path.join(dir, 'kcm', 'search', 'runtime', 'supervisor.py'))}
print(sum(1 for cmd in c.values() if is_our_instance_process(cmd, script, {"--data-dir": ${JSON.stringify(path.join(dir, 'kcm', 'search', 'data'))}})))
`, { ...env }).trim());
  assert.equal(supCount, 1, '重复 install 后只能有一个本实例 supervisor');

  const htmlAfter = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
  assert.ok(htmlAfter.includes('/kcm-search/loader.js'));
  const configJs = fs.readFileSync(path.join(dist, 'kcm-search', 'config.js'), 'utf8');
  const token = JSON.parse(configJs.match(/^window\.__KCS_CONFIG = (.*);$/m)[1]).token;
  const health = await fetch(first.state.origin + '/health', { headers: { 'X-Search-Token': token } });
  assert.equal(health.status, 200);
  if (TOML_CHECK_PYTHON) checkToml(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'));

  runPy(`import sys; from pathlib import Path; sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)}); import adapter; adapter.disable_component(${JSON.stringify(dist)})`, { ...env });
  const cfgAfterDisable = fs.readFileSync(path.join(dir, 'config.toml'), 'utf8');
  assert.ok(!cfgAfterDisable.includes('# kcm-search:begin'));
  assert.ok(!fs.readFileSync(path.join(dist, 'index.html'), 'utf8').includes('/kcm-search/loader.js'));

  runPy(`import sys; from pathlib import Path; sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)}); import install; install.uninstall(Path(${JSON.stringify(dist)}), quiet=True)`, { ...env });
  assert.equal(fs.readFileSync(path.join(dist, 'index.html'), 'utf8'), html);
  assert.equal(fs.existsSync(path.join(dir, 'kcm', 'search', 'runtime')), false);
  const running = runPy(String.raw`
import os, sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
from process_utils import list_process_commands
root = ${JSON.stringify(dir)}
print(sum(1 for pid, cmd in list_process_commands().items() if pid != os.getpid() and root in cmd and ('supervisor.py' in cmd or 'service.py' in cmd)))
`, { ...env }).trim();
  assert.equal(running, '0');
});


test('config.toml 多行字符串内的 [hooks] 不误判，快照恢复按原字节还原配置且失败不静默，run_process 容忍非 UTF-8', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-restore-bytes-');
  try {
    const out = JSON.parse(runPy(String.raw`
import json, os, stat, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install, adapter, process_utils

root = Path(${JSON.stringify(dir)})
dist = root / 'desktop-dist'
dist.mkdir(parents=True)
(dist / 'index.html').write_text('<html><head></head><body></body></html>\n', encoding='utf-8')
cfg = root / 'config.toml'
install.CONFIG_TOML = cfg
adapter.core.stop_services = lambda: None
adapter.core.ensure_service = lambda: {'origin': 'http://127.0.0.1:1', 'token': 't'}

# 1. 多行三引号字符串里的 [hooks] 与 hooks = [...] 不应触发拒绝
tricky = 'prompt = """\n[hooks]\nhooks = [1]\n"""\nlit = \'\'\'\n[hooks]\n\'\'\'\n'
install.check_hooks_compatible(tricky)
cfg.write_bytes(tricky.encode('utf-8'))
install.ensure_hook()
assert install.HOOK_BEGIN in cfg.read_text(encoding='utf-8')

# 2. 快照时无标记钩子但有用户自定义 [[hooks]] 与 CRLF：恢复后逐字节相等（不额外多空行、不丢原钩子）
cfg.write_bytes(b'model = "k2"\r\n[[hooks]]\r\nevent = "Stop"\r\ncommand = "echo custom"\r\n')
cfg.chmod(0o640)
original = cfg.read_bytes()
# 快照前关闭态（未安装 kcm-search），快照后制造已安装启用态 + 新增标记钩子
snap = root / 'snap-user-config'
adapter.snapshot(str(dist), str(snap))
meta = json.loads((snap / 'snapshot.json').read_text(encoding='utf-8'))
assert meta['hookBlock'] is None and meta['config_existed'] is True

(dist / 'kcm-search').mkdir()
(dist / 'kcm-search' / 'loader.js').write_text('// loader', encoding='utf-8')
(dist / 'index.html').write_text('<html><head><script src="/kcm-search/loader.js"></script></head></html>', encoding='utf-8')
install.ensure_hook()
adapter.restore(str(dist), str(snap))
assert cfg.read_bytes() == original, repr(cfg.read_bytes())
assert stat.S_IMODE(cfg.stat().st_mode) == 0o640
# 恢复未启用快照不应拉起服务
adapter.ensure_service_called = False
def track_service():
    adapter.ensure_service_called = True
    return {}
adapter.core.ensure_service = track_service
adapter.restore(str(dist), str(snap))
assert adapter.ensure_service_called is False, '未启用快照恢复后不应调用 ensure_service'

# 3. 快照前 config.toml 不存在：恢复后删除遗留 config.toml 而不是留下空文件
cfg.unlink()
snap_nofile = root / 'snap-no-config'
adapter.snapshot(str(dist), str(snap_nofile))
install.ensure_hook()
assert cfg.is_file()
adapter.restore(str(dist), str(snap_nofile))
assert not cfg.exists(), '快照前无 config.toml 时恢复后不应残留文件'

# 4. 快照前无标记钩子但 config_existed 恢复写盘失败：restore 必须抛错而非静默吞掉
cfg.write_bytes(original)
snap_err = root / 'snap-err'
adapter.snapshot(str(dist), str(snap_err))
cfg.write_text('changed = true\n' + install.hook_block(), encoding='utf-8')
orig_atomic = adapter.core.atomic_write
orig_restore_bytes = adapter.restore_config_bytes
def boom(*a, **kw):
    raise OSError('disk full on config restore')
adapter.restore_config_bytes = boom
try:
    adapter.restore(str(dist), str(snap_err))
    raise AssertionError('restore must raise when config restore fails')
except RuntimeError as exc:
    assert 'disk full on config restore' in str(exc), str(exc)
finally:
    adapter.restore_config_bytes = orig_restore_bytes
    adapter.core.atomic_write = orig_atomic

# 5. run_process 遇到非 UTF-8 字节不抛 UnicodeDecodeError
res = process_utils.run_process([sys.executable, '-c', "import os; os.write(1, b'\\xff\\xfe')"])
assert isinstance(res.stdout, str) and len(res.stdout) >= 1
print(json.dumps({'ok': True}))
`, { KIMI_CODE_HOME: dir }));

    if (TOML_CHECK_PYTHON) {
      checkToml('prompt = """\n[hooks]\nhooks = [1]\n"""\n');
    }
    assert.equal(out.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('check_hooks_compatible 拦截引号键/hooks 子表/转义多行字符串且不写坏 config，快照恢复原配置边界不丢数据', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-quoted-hooks-');
  try {
    const out = JSON.parse(runPy(String.raw`
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install, adapter

root = Path(${JSON.stringify(dir)})
dist = root / 'desktop-dist'
dist.mkdir(parents=True)
(dist / 'index.html').write_text('<html><head></head><body></body></html>\n', encoding='utf-8')
cfg = root / 'config.toml'
install.CONFIG_TOML = cfg
adapter.core.stop_services = lambda: None
adapter.core.ensure_service = lambda: {'origin': 'http://127.0.0.1:1', 'token': 't'}

bad_cases = [
    '"hooks" = [{ event = "SessionStart", command = "true" }]\n',
    "'hooks' = [{ event = 'SessionStart' }]\n",
    '"hooks".event = "x"\n',
    '["hooks"]\nevent = "x"\n',
    '[hooks.sub]\na = 1\n',
    '[[hooks.sub]]\nevent = "x"\n',
    '["hooks".sub]\na = 1\n',
    '[hooks . sub]\na = 1\n',
    '"\\u0068ooks" = [1]\n',
    '"\\U00000068ooks" = [1]\n',
    'x = """\\"""\n"""\nhooks = [{ event = "SessionStart", command = "true" }]\n',
    'x = """abc""""\n[hooks]\na = 1\n',
    "x = '''\n[[hooks]]\n'''\n[hooks]\na = 1\n",
]
for bad in bad_cases:
    try:
        install.check_hooks_compatible(bad)
        raise AssertionError('should reject: ' + repr(bad))
    except RuntimeError:
        pass

good_cases = [
    'prompt = """\n[hooks]\nhooks = [1]\n"""\n',
    'prompt = """[hooks] hooks = 1"""\n',
    "lit = '''\n[hooks]\n'''\n",
    'title = "hooks"\n[other]\nhooks = [1, 2]\n',
    '[[hooks]]\nevent = "Stop"\ncommand = "echo user-hook"\n',
]
for good in good_cases:
    install.check_hooks_compatible(good)

# 已有冲突时 ensure_hook 抛错且原字节不变
cfg.write_bytes('["hooks"]\nevent = "x"\n'.encode('utf-8'))
before = cfg.read_bytes()
try:
    install.ensure_hook()
    raise AssertionError('ensure_hook must reject ["hooks"]')
except RuntimeError:
    pass
assert cfg.read_bytes() == before

# config_existed=True 但 config.toml.orig 被删：restore 必须抛错不静默成功
(dist / 'kcm-search').mkdir()
(dist / 'kcm-search' / 'loader.js').write_text('// loader', encoding='utf-8')
(dist / 'index.html').write_text('<html><head><script src="/kcm-search/loader.js"></script></head></html>', encoding='utf-8')
cfg.write_bytes(b'model = "k2"\n')
snap = root / 'snap-missing-orig'
adapter.snapshot(str(dist), str(snap))
(snap / 'config.toml.orig').unlink()
cfg.write_text('model = "k2"\n' + install.hook_block(), encoding='utf-8')
before_failed_restore = cfg.read_bytes()
try:
    adapter.restore(str(dist), str(snap))
    raise AssertionError('restore must fail when config.toml.orig is missing')
except RuntimeError as exc:
    assert 'config.toml.orig' in str(exc), str(exc)
assert cfg.read_bytes() == before_failed_restore, '备份缺失报错时不应破坏当前 config 内容'

# config_existed=False 快照恢复：只摘钩子，不删除回滚窗口内新写入的非空用户配置
cfg.unlink()
snap_no_cfg = root / 'snap-no-cfg'
adapter.snapshot(str(dist), str(snap_no_cfg))
cfg.write_text('model = "k2"\n' + install.hook_block(), encoding='utf-8')
adapter.restore(str(dist), str(snap_no_cfg))
assert cfg.read_text(encoding='utf-8').strip() == 'model = "k2"' and install.HOOK_BEGIN not in cfg.read_text(encoding='utf-8')
snap_no_cfg2 = root / 'snap-no-cfg2'
cfg.unlink()
adapter.snapshot(str(dist), str(snap_no_cfg2))
cfg.write_bytes(b'\n\n')
adapter.restore(str(dist), str(snap_no_cfg2))
assert not cfg.exists(), '快照前无 config 且恢复后仅剩空白时才删除空文件'

print(json.dumps({'ok': True}))
`, { KIMI_CODE_HOME: dir }));
    if (TOML_CHECK_PYTHON) {
      checkToml('prompt = """\n[hooks]\nhooks = [1]\n"""\n');
    }
    assert.equal(out.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runTomlPy(source, env = {}) {
  const home = tempDir('kcm-search-toml13-home-');
  const merged = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', KIMI_CODE_HOME: home, HOME: home, ...env };
  try {
    return execFileSync(TOML_CHECK_PYTHON, ['-c', source], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 90000,
      env: merged,
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const TOML13_SKIP = TOML_CHECK_PYTHON ? false : '需要 Python 3.11+ (tomllib)';

test('check_hooks_compatible 多行数组/hooks子表上下文/U+2028 边界与 tomllib fuzz 不变量', { skip: TOML13_SKIP }, () => {
  const out = JSON.parse(runTomlPy(String.raw`
import json, random, sys, tomllib
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install

good_cases = [
    # 多行数组内 [1,2] 元素行不是表头，后续非冲突根键合法
    'extra = [\n  [1,2],\n]\nother = [{ event = "SessionStart", command = "x" }]\n',
    # 多行数组元素行 ["hooks"] 不抛 RuntimeError
    'extra = [\n  ["hooks"],\n]\n',
    'extra = [\n  ["hooks"]\n]\n',
    'extra = [\n  ["hooks"]  # comment\n]\n',
    # [[hooks]] 语境下 [hooks.sub] 合法
    '[[hooks]]\nevent = "Stop"\n[hooks.sub]\na = 1\n',
    '[[hooks]]\nevent = "Stop"\n[hooks.sub]\na = 1\n[[hooks.sub.deep]]\nb = 2\n',
    '[[hooks]]\n["hooks".sub]\na = 1\n',
    '[[hooks]]\n[hooks . sub]\na = 1\n',
    '[[hooks]]\n[other]\nx = 1\n[hooks.sub]\na = 1\n',
    # U+2028 / U+0085 / U+2029 在字符串内不是换行
    's = "abc\u2028[hooks]"\n',
    's = "abc\u0085[hooks]"\n',
    's = "abc\u2029[hooks]"\n',
    's = """line1\u2028still string [hooks]\nhooks = 1\u0085end"""\n',
    's = "hooks\u2028= 1"\n',
    # CRLF 组合
    'a = "x\u2028y"\r\n[other]\r\nhooks = [1]\r\n',
    'extra = [\r\n  ["hooks"],\r\n  [1, 2],\r\n]\r\n[[hooks]]\r\n[hooks.sub]\r\nx = 1\r\n',
]
for g in good_cases:
    tomllib.loads(g)
    install.check_hooks_compatible(g)
    merged = g if g.endswith('\n') else g + '\n'
    tomllib.loads(merged + install.hook_block())

bad_cases = [
    # 多行数组后的根表内联 hooks 必须检出
    'extra = [\n  [1,2],\n]\nhooks = [{ event = "SessionStart", command = "x" }]\n',
    'extra = [\n  [1,2],\n]\nhooks = [\n  {event="x"},\n]\n',
    'extra = [\n  [1,2],\n]\n"\\u0068ooks".a = 1\n',
    # 裸 [hooks] 仍拒绝（即使前面有 [[hooks]]）
    '[hooks]\na = 1\n',
    '["hooks"]\na = 1\n',
    # 无 [[hooks]] 前缀时 [hooks.sub] 隐式创建普通表，仍拒绝
    '[hooks.sub]\na = 1\n',
    '[[hooks.sub]]\na = 1\n',
    '["hooks".sub]\na = 1\n',
    '[hooks . sub]\na = 1\n',
    # 根表点键 hooks
    'hooks.foo = "bar"\n',
    'hooks . sub = 1\n',
    '"hooks".sub = 1\n',
    's = """\u2028"""\nhooks = [{event="x"}]\n',
]
for b in bad_cases:
    tomllib.loads(b)
    try:
        install.check_hooks_compatible(b)
        raise AssertionError('should reject: ' + repr(b))
    except RuntimeError:
        pass

# 随机合法 TOML fuzz：凡 check_hooks_compatible 放行，追加 hook_block() 后 tomllib.loads 必须成功
rng = random.Random(20261225)
string_literals = [
    '"""alpha\n[hooks]\nhooks = [1]\n"""\n',
    '"""abc""""',
    '"""\\"""\n"""\nhooks = [{ event = "SessionStart", command = "true" }]\n',
    '"""line1\\\n    line2\u2028[hooks]"""',
    "'''raw \\ \"\" [hooks]\nstill inside\n'''",
    '"esc \\" \\\\ \u2028 \u0085 [hooks]"',
    "'lit [hooks] \u2028'",
]
array_literals = [
    '[\n  [1, 2],\n  ["hooks"],\n]\n',
    '[\n["hooks"]\n]\n',
    '[\n  "[hooks]",\n  """[hooks]""",\n]\n',
]
hook_headers = [
    '[[hooks]]\nevent = "Stop"\n',
    '[[hooks]]\n',
    '["hooks"]\na = 1\n',
    '[hooks]\na = 1\n',
    '[hooks.sub]\na = 1\n',
    '[[hooks.sub]]\na = 1\n',
    '["hooks".sub]\na = 1\n',
]
fuzz_valid = 0
fuzz_allowed = 0
for _ in range(1500):
    parts = []
    used = set()
    for i in range(rng.randint(0, 4)):
        k = f'k{rng.randint(0, 40)}'
        if k in used:
            continue
        used.add(k)
        val = rng.choice(string_literals if rng.random() < 0.4 else array_literals)
        parts.append(f'{k} = {val}\n' if not val.endswith('\n') else f'{k} = {val}')
    if rng.random() < 0.3:
        parts.append(rng.choice(['hooks = [{event="x"}]\n', 'hooks.x = 1\n', '[hooks]\n', '[hooks.s]\n']))
    seen_tables = set()
    for _ in range(rng.randint(0, 3)):
        if rng.random() < 0.5:
            parts.append(rng.choice(hook_headers))
        else:
            t = f't{rng.randint(0, 20)}'
            if t in seen_tables:
                continue
            seen_tables.add(t)
            parts.append(f'[{t}]\nhooks = [1]\n')
    cfg = ''.join(parts)
    try:
        tomllib.loads(cfg)
    except Exception:
        continue
    fuzz_valid += 1
    allow_append = True
    try:
        tomllib.loads(cfg + install.hook_block())
    except Exception:
        allow_append = False
    try:
        install.check_hooks_compatible(cfg)
        fuzz_allowed += 1
        assert allow_append, '放行了但追加 hook_block 后非法 TOML: ' + repr(cfg)
    except RuntimeError:
        pass

print(json.dumps({'ok': True, 'fuzz_valid': fuzz_valid, 'fuzz_allowed': fuzz_allowed}))
`));
  assert.equal(out.ok, true);
  assert.ok(out.fuzz_valid > 500, `有效 fuzz 样本过少: ${JSON.stringify(out)}`);
  assert.ok(out.fuzz_allowed > 100, `放行 fuzz 样本过少: ${JSON.stringify(out)}`);
});

test('残缺 kcm-search 标记块：ensure_hook 修复且 remove_hook 不误删后续配置', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-partial-hook-');
  try {
    const parsed = JSON.parse(runPy(String.raw`
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install

root = Path(${JSON.stringify(dir)})
cfg = root / 'config.toml'
install.CONFIG_TOML = cfg
saved = []

# 1. 残缺块后追加 [other_table]：ensure_hook 修复为一个完整块且保留 [other_table]
partial_with_other = (
    'model = "k2"\n'
    '# kcm-search:begin\n'
    '[[hooks]]\n'
    'event = "SessionStart"\n'
    'command = "old-cmd"\n'
    'timeout = 30\n'
    '[other_table]\n'
    'x = 1\n'
)
cfg.write_text(partial_with_other, encoding='utf-8')
install.ensure_hook()
text1 = cfg.read_text(encoding='utf-8')
assert text1.count(install.HOOK_BEGIN) == 1, text1
assert text1.count(install.HOOK_END) == 1, text1
assert '[other_table]\nx = 1' in text1, text1
assert 'old-cmd' not in text1, text1
assert text1.count('[[hooks]]') == 1, text1
first_bytes = cfg.read_bytes()
install.ensure_hook()
assert cfg.read_bytes() == first_bytes, '修复后再次 ensure_hook 必须幂等'
saved.append(text1)

# 2. remove_hook 清理残缺块并保留 [other_table] 与后续用户配置
cfg.write_text(partial_with_other, encoding='utf-8')
install.remove_hook()
text2 = cfg.read_text(encoding='utf-8')
assert install.HOOK_BEGIN not in text2 and install.HOOK_END not in text2, text2
assert text2 == 'model = "k2"\n[other_table]\nx = 1\n', repr(text2)

# 3. EOF 无换行的残缺块（缺 end 或只剩键行）
cfg.write_text('a = 1\n' + install.HOOK_BEGIN + '\nevent = "SessionStart"\ncommand = "x"', encoding='utf-8')
install.remove_hook()
assert cfg.read_text(encoding='utf-8') == 'a = 1\n', repr(cfg.read_text(encoding='utf-8'))
cfg.write_text('a = 1\n' + install.HOOK_BEGIN + '\nevent = "SessionStart"\ncommand = "x"', encoding='utf-8')
install.ensure_hook()
saved.append(cfg.read_text(encoding='utf-8'))

# 4. 残缺块后紧跟用户自己的 [[hooks]]（无空行）：只删本钩子键行，保留用户 [[hooks]]
user_hook_after_partial = (
    '# kcm-search:begin\n'
    '[[hooks]]\n'
    'event = "SessionStart"\n'
    'command = "broken"\n'
    '[[hooks]]\n'
    'event = "Stop"\n'
    'command = "user-hook"\n'
)
cfg.write_text(user_hook_after_partial, encoding='utf-8')
install.remove_hook()
t4 = cfg.read_text(encoding='utf-8')
assert 'broken' not in t4 and install.HOOK_BEGIN not in t4, t4
assert t4.strip() == '[[hooks]]\nevent = "Stop"\ncommand = "user-hook"', t4
cfg.write_text(user_hook_after_partial, encoding='utf-8')
install.ensure_hook()
t4e = cfg.read_text(encoding='utf-8')
assert 'broken' not in t4e and 'user-hook' in t4e, t4e
assert t4e.count(install.HOOK_BEGIN) == 1 and t4e.count(install.HOOK_END) == 1, t4e
saved.append(t4e)

# 5. 完整块 + 残缺块并存：ensure_hook 收敛为单个完整块，remove_hook 全部清除
mixed = install.hook_block() + '[other]\nk = 2\n' + partial_with_other
cfg.write_text(mixed, encoding='utf-8')
install.ensure_hook()
tm = cfg.read_text(encoding='utf-8')
assert tm.count(install.HOOK_BEGIN) == 1 and tm.count(install.HOOK_END) == 1, tm
assert '[other]\nk = 2' in tm and '[other_table]\nx = 1' in tm, tm
saved.append(tm)
install.remove_hook()
tr = cfg.read_text(encoding='utf-8')
assert install.HOOK_BEGIN not in tr and install.HOOK_END not in tr and 'command =' not in tr, tr
assert '[other]\nk = 2' in tr and '[other_table]\nx = 1' in tr, tr

# 6. CRLF 残缺块保留 CRLF 且合法
crlf_partial = partial_with_other.replace('\n', '\r\n')
cfg.write_bytes(crlf_partial.encode('utf-8'))
install.ensure_hook()
b = cfg.read_bytes().decode('utf-8')
assert '\n' not in b.replace('\r\n', ''), repr(b)
assert '[other_table]\r\nx = 1' in b
saved.append(b)
install.remove_hook()
br = cfg.read_bytes().decode('utf-8')
assert '\n' not in br.replace('\r\n', '') and 'kcm-search' not in br and '[other_table]\r\nx = 1' in br, repr(br)

print(json.dumps({'ok': True, 'saved': saved}))
`, { KIMI_CODE_HOME: dir }));
    assert.equal(parsed.ok, true);
    if (TOML_CHECK_PYTHON) {
      for (const text of parsed.saved) checkToml(text);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('round2 TOML：字符串内标记不误删、残缺块保守清理、precheck 精确识别、旧 command 原位修复（tomllib 自检）', { skip: TOML13_SKIP }, () => {
  const out = JSON.parse(runTomlPy(String.raw`
import json, os, stat, sys, tomllib
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install

root = Path(install.CONFIG_TOML).parent
cfg = root / 'config-round2.toml'
install.CONFIG_TOML = cfg

# 1A: 多行基本字符串与多行字面量字符串内的标记完全保留
multiline = (
    'prompt = """\n# kcm-search:begin\nUSER_SECRET_CONFIG = 123\n# kcm-search:end\n"""\n'
    "lit = '''\n# kcm-search:begin\nLIT_SECRET = 456\n# kcm-search:end\n'''\n"
    'note = "mention # kcm-search:begin inline"\n'
)
cfg.write_bytes(multiline.encode('utf-8'))
assert install.precheck_hook_config() is False
before = cfg.read_bytes()
install.remove_hook()
assert cfg.read_bytes() == before, '字符串内标记不应触发任何写盘'
install.ensure_hook()
with_hook = cfg.read_bytes().decode('utf-8')
doc = tomllib.loads(with_hook)
assert doc['prompt'] == '# kcm-search:begin\nUSER_SECRET_CONFIG = 123\n# kcm-search:end\n', doc['prompt']
assert doc['lit'] == "# kcm-search:begin\nLIT_SECRET = 456\n# kcm-search:end\n"
assert doc['note'] == 'mention # kcm-search:begin inline'
install.remove_hook()
after_remove_ml = cfg.read_bytes().decode('utf-8')
assert after_remove_ml.rstrip('\n') == multiline.rstrip('\n'), repr(after_remove_ml)
assert tomllib.loads(after_remove_ml) == tomllib.loads(multiline)

# 行尾内联注释含标记子串：不是独立标记行
inline_comment = 'model = "k2"  # see doc # kcm-search:begin\nother = 1\n'
cfg.write_text(inline_comment, encoding='utf-8')
assert install.precheck_hook_config() is False
install.remove_hook()
assert cfg.read_text(encoding='utf-8') == inline_comment
install.ensure_hook()
text_ic = cfg.read_text(encoding='utf-8')
assert inline_comment.strip() in text_ic
assert sum(1 for ln in text_ic.splitlines() if ln.strip() == install.HOOK_BEGIN) == 1
tomllib.loads(text_ic)

# 1B: 残缺 begin 后 event="broken" 再遇用户 [[hooks]]，只删 begin 行，保留全部用户配置
b_text = '# kcm-search:begin\nevent = "broken"\n[[hooks]]\nevent = "Stop"\ncommand = "user-hook"\ntimeout = 60\n'
cfg.write_text(b_text, encoding='utf-8')
install.remove_hook()
b_after = cfg.read_text(encoding='utf-8')
b_doc = tomllib.loads(b_after)
assert b_doc['hooks'] == [{'event': 'Stop', 'command': 'user-hook', 'timeout': 60}], b_doc
assert b_doc['event'] == 'broken'
assert install.HOOK_BEGIN not in b_after

# 1C: 裸 timeout 残缺块只删 begin 行，保留 timeout = 123
cfg.write_text('# kcm-search:begin\ntimeout = 123\n', encoding='utf-8')
install.remove_hook()
assert cfg.read_text(encoding='utf-8') == 'timeout = 123\n'
tomllib.loads(cfg.read_text(encoding='utf-8'))

# 正常残缺块（含 LF 与 CRLF）后接 [other_table]：remove 与 ensure 均保留用户表且 tomllib 合法
for nl in ('\n', '\r\n'):
    partial = nl.join([
        'model = "k2"', '# kcm-search:begin', '[[hooks]]', 'event = "SessionStart"',
        'command = "broken-cmd"', 'timeout = 30', '[other_table]', 'x = 1', '',
    ])
    cfg.write_bytes(partial.encode('utf-8'))
    install.remove_hook()
    removed = cfg.read_bytes().decode('utf-8')
    assert removed.replace('\r\n', '\n') == 'model = "k2"\n[other_table]\nx = 1\n', repr(removed)
    if nl == '\r\n':
        assert '\n' not in removed.replace('\r\n', '')
    tomllib.loads(removed)
    cfg.write_bytes(partial.encode('utf-8'))
    install.ensure_hook()
    ens1 = cfg.read_bytes()
    ens_text = ens1.decode('utf-8')
    assert ens_text.count(install.HOOK_BEGIN) == 1 and 'broken-cmd' not in ens_text
    assert '[other_table]' in ens_text
    doc = tomllib.loads(ens_text)
    assert doc['other_table'] == {'x': 1}
    install.ensure_hook()
    assert cfg.read_bytes() == ens1

# 保守兜底：清理会生成重复根键导致非法 TOML 时抛 RuntimeError 且不写盘
dup_root = 'event = "user"\n# kcm-search:begin\nevent = "broken"\n'
cfg.write_text(dup_root, encoding='utf-8')
try:
    install.remove_hook()
    raise AssertionError('invalid TOML result must raise RuntimeError')
except RuntimeError:
    pass
assert cfg.read_text(encoding='utf-8') == dup_root

# 3: 已有完整块 command 过期时原位替换，保留前后空行/注释/用户表/权限且幂等
old_block = (
    '# kcm-search:begin\n[[hooks]]\nevent = "SessionStart"\n'
    'command = "/old/python /old/runtime/ensure.py"\ntimeout = 5\n# kcm-search:end'
)
orig_cfg = 'top = 1\n\n# user comment\n' + old_block + '\n\n[after]\nk = 2\n'
cfg.write_text(orig_cfg, encoding='utf-8')
cfg.chmod(0o640)
install.ensure_hook()
updated = cfg.read_text(encoding='utf-8')
assert updated.startswith('top = 1\n\n# user comment\n\n') or updated.startswith('top = 1\n\n# user comment\n'), repr(updated)
assert '/old/python' not in updated and 'timeout = 5' not in updated
assert updated.count(install.HOOK_BEGIN) == 1
assert '\n\n[after]\nk = 2\n' in updated, repr(updated)
assert stat.S_IMODE(cfg.stat().st_mode) == 0o640
assert install.precheck_hook_config() is True
tomllib.loads(updated)
u1 = cfg.read_bytes()
install.ensure_hook()
assert cfg.read_bytes() == u1, '修复后再次 ensure_hook 必须幂等'

print(json.dumps({'ok': True}))
`));
  assert.equal(out.ok, true);
});

test('round2 进程终止：verify=False 不发任何信号，-c 诱饵进程不被 stop_from_state/extra_pids/ensure 误杀', { skip: PY_SKIP }, async (t) => {
  const dir = setupTrackedDir(t, 'kcm-search-proc-safe-');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  try {
    const result = JSON.parse(runPy(String.raw`
import json, os, subprocess, sys, time
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install, ensure, process_utils

home = Path(${JSON.stringify(home)})
os.environ['KIMI_CODE_HOME'] = str(home)
install.DATA_DIR = home / 'kcm' / 'search' / 'data'
install.SUPERVISOR_STATE = install.DATA_DIR / 'supervisor.json'
install.STATE = install.DATA_DIR / 'service.json'
install.RUNTIME_DIR = home / 'kcm' / 'search' / 'runtime'
ensure.DATA_DIR = install.DATA_DIR
ensure.SUPERVISOR_STATE = install.SUPERVISOR_STATE
ensure.SERVICE_STATE = install.STATE
install.DATA_DIR.mkdir(parents=True, exist_ok=True)

# 1. terminate_pids 对 verify=False 完全不发信号（用假 kill 记录验证首次 SIGTERM 与后续 SIGKILL）
sent = []
orig_kill = os.kill
process_utils.os.kill = lambda pid, sig: sent.append((pid, sig))
try:
    process_utils.terminate_pids([999999], timeout=0.01, verify=lambda pid: False)
finally:
    process_utils.os.kill = orig_kill
assert sent == [], sent

# 真实目标脚本（仅 sleep 并忽略参数），便于精确验证 --state 匹配与清理
target = install.DATA_DIR / 'dummy-service.py'
target.parent.mkdir(parents=True, exist_ok=True)
target.write_text('import time\ntime.sleep(120)\n', encoding='utf-8')

procs = []
def spawn_proc(argv):
    p = subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    procs.append(p)
    return p

try:
    decoy_argv = [sys.executable, '-c', 'import time; time.sleep(120)', str(target), '--state', str(install.STATE)]
    decoy_state = spawn_proc(decoy_argv)
    decoy_extra = spawn_proc(decoy_argv)
    real_proc = spawn_proc([sys.executable, str(target), '--state', str(install.STATE)])
    other_proc = spawn_proc([sys.executable, str(target), '--state', str(home / 'other-state.json')])
    time.sleep(0.5)

    # 2. state 指向 -c 诱饵：stop_from_state 不杀诱饵（即使 state 文件被清理）
    install.STATE.write_text(json.dumps({'pid': decoy_state.pid}), encoding='utf-8')
    install.stop_from_state(install.STATE, target)
    assert decoy_state.poll() is None, 'decoy in state.json was killed'

    # 3. extra_pids 中的 -c 诱饵同样被杀进程过滤拒绝；真实目标被终止，其它 --state 实例不受影响
    install.STATE.write_text(json.dumps({'pid': real_proc.pid}), encoding='utf-8')
    install.stop_from_state(install.STATE, target)
    install.stop_instance_children(extra_pids=[decoy_extra.pid])
    deadline = time.time() + 4
    while time.time() < deadline and real_proc.poll() is None:
        real_proc.poll()
        time.sleep(0.05)
    assert real_proc.poll() is not None, 'real target script process was not terminated'
    assert decoy_extra.poll() is None, 'decoy passed via extra_pids was killed'
    assert other_proc.poll() is None, 'other --state instance was killed'

    # 4. terminate_pids 真实发信号路径：verify=False 时真实存活子进程不被 SIGTERM
    process_utils.terminate_pids([decoy_state.pid], timeout=0.2, verify=lambda pid: False)
    assert decoy_state.poll() is None

    # 5. ensure.stop_mismatched_instance：state 指向 -c 诱饵（命令行含 SUPERVISOR 路径子串）也不误杀
    sup_decoy = spawn_proc([
        sys.executable, '-c', 'import time; time.sleep(120)',
        str(ensure.SUPERVISOR), '--data-dir', str(ensure.DATA_DIR),
    ])
    time.sleep(0.2)
    ensure.stop_mismatched_instance({'pid': sup_decoy.pid})
    assert sup_decoy.poll() is None, 'decoy with supervisor path in argv was killed by ensure'

    return_json = {
        'decoy_state_alive': decoy_state.poll() is None,
        'decoy_extra_alive': decoy_extra.poll() is None,
        'other_alive': other_proc.poll() is None,
        'real_terminated': real_proc.poll() is not None,
    }
    print(json.dumps(return_json))
finally:
    for p in procs:
        if p.poll() is None:
            p.kill()
        try:
            p.wait(timeout=3)
        except Exception:
            pass
`, { KIMI_CODE_HOME: home, HOME: home }));
    assert.deepEqual(result, {
      decoy_state_alive: true,
      decoy_extra_alive: true,
      other_alive: true,
      real_terminated: true,
    });
  } finally {
    cleanupDirProcesses(dir);
  }
});

test('round2 索引与服务：非对象 JSON 行/字段与非 dict state.json 不中断索引，/reindex 返回 200', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-json-guard-');
  try {
    const out = JSON.parse(runPy(String.raw`
import json, sys, threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import search_sessions_probe as probe
import service

root = Path(${JSON.stringify(dir)})
wire = root / 'sessions' / 'ws' / 'session_bad' / 'agents' / 'main' / 'wire.jsonl'
wire.parent.mkdir(parents=True)
lines = [
    json.dumps({'type': 'turn.prompt', 'time': 1766030400, 'promptId': 'ok1', 'input': 'surviving message one'}),
    '[1, 2, 3]',
    '12345',
    '"just-a-string"',
    'null',
    json.dumps({'type': 'context.append_message', 'time': 1766030401, 'message': 'string-not-dict'}),
    json.dumps({'type': 'context.append_message', 'message': [1, 2]}),
    json.dumps({'type': 'context.append_loop_event', 'event': 'bad-event'}),
    json.dumps({'type': 'context.append_loop_event', 'event': {'type': 'content.part', 'part': 'bad-part'}}),
    json.dumps({'type': 'turn.prompt', 'time': 1766030402, 'promptId': 'ok2', 'input': 'surviving message two'}),
]
wire.write_text('\n'.join(lines) + '\n', encoding='utf-8')
state_file = root / 'sessions' / 'ws' / 'session_bad' / 'state.json'
state_file.write_text('[1, 2]', encoding='utf-8')
assert probe.read_state(state_file.parent) == {}

db = probe.open_db(root / 'data' / 'idx.sqlite3')
r = probe.index_files(db, root / 'sessions', None)
assert r['failed_files'] == 0 and r['new_records'] == 2, r
found = probe.search(db, 'surviving', 10, None, 'all', None)
assert len(found) == 1 and found[0][1] == 2, found
db.close()

# 通过真实 HTTP 服务触发 /reindex（端口 0 由系统分配），必须返回 200 而不是 500
state_file.write_text('"non-dict-json"', encoding='utf-8')
server = ThreadingHTTPServer(('127.0.0.1', 0), service.SearchHandler)
server.token = 'tok-round2'
server.index_path = root / 'data' / 'http-idx.sqlite3'
server.sessions_root = root / 'sessions'
server.last_request = 0
server.index_lock = threading.Lock()
server.reindex_cond = threading.Condition()
server.reindex_in_progress = False
server.reindex_last_result = None
server.reindex_last_error = None
t = threading.Thread(target=server.serve_forever, daemon=True)
t.start()
try:
    req = Request(f'http://127.0.0.1:{server.server_port}/reindex', headers={'X-Search-Token': 'tok-round2'})
    with urlopen(req, timeout=15) as resp:
        body = json.loads(resp.read().decode('utf-8'))
        assert resp.status == 200 and body['ok'] and body['result']['failed_files'] == 0, (resp.status, body)
finally:
    server.shutdown()
    server.server_close()

print(json.dumps({'ok': True}))
`));
    assert.equal(out.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('round2 NUL 搜索词：剔除 %00 后返回正常 200 结果，纯 NUL 返回空结果 200 不触发唤醒重试', { skip: PY_SKIP }, () => {
  const dir = tempDir('kcm-search-nul-query-');
  try {
    const out = JSON.parse(runPy(String.raw`
import json, sys, threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.parse import quote
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import search_sessions_probe as probe
import service

root = Path(${JSON.stringify(dir)})
db = probe.open_db(root / 'idx.sqlite3')
db.execute("INSERT INTO sessions(id, workspace, title, updated_at) VALUES ('s1', 'ws', 'alpha title', 100)")
cur = db.execute("INSERT INTO messages(session_id, agent, role, ts, text, event_type, line_no, message_key) VALUES ('s1', 'main', 'user', 100, 'abcdef content', 'turn.prompt', 1, 'm1')")
db.execute("INSERT INTO messages_fts(rowid, text) VALUES (?, 'abcdef content')", (cur.lastrowid,))
db.commit()
db.close()

server = ThreadingHTTPServer(('127.0.0.1', 0), service.SearchHandler)
server.token = 'tok-nul'
server.index_path = root / 'idx.sqlite3'
server.sessions_root = root / 'sessions'
server.last_request = 0
server.index_lock = threading.Lock()
server.reindex_cond = threading.Condition()
server.reindex_in_progress = False
server.reindex_last_result = None
server.reindex_last_error = None
t = threading.Thread(target=server.serve_forever, daemon=True)
t.start()
try:
    def get(q):
        url = f'http://127.0.0.1:{server.server_port}/search?q=' + quote(q)
        with urlopen(Request(url, headers={'X-Search-Token': 'tok-nul'}), timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode('utf-8'))
    st1, b1 = get('abc\x00def')
    assert st1 == 200 and b1['ok'] and b1['total'] == 1, (st1, b1)
    st2, b2 = get('abc\x00def\x00')
    assert st2 == 200 and b2['total'] == 1, (st2, b2)
    st3, b3 = get('\x00')
    assert st3 == 200 and b3['total'] == 0 and b3['results'] == [], (st3, b3)
    st4, b4 = get('abc\x00def content')
    assert st4 == 200 and b4['total'] == 1, (st4, b4)
finally:
    server.shutdown()
    server.server_close()
print(json.dumps({'ok': True}))
`));
    assert.equal(out.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
