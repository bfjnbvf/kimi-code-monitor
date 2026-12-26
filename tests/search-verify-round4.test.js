import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEARCH_DIR = path.join(ROOT, 'components', 'search');
const PYTHON = process.env.KCM_PYTHON || 'python3';
const TOML_CHECK_PYTHON = ['/opt/homebrew/bin/python3.13', 'python3.13'].find((bin) =>
  spawnSync(bin, ['-c', 'import tomllib'], { encoding: 'utf8' }).status === 0
) || '';
const HAS_PYTHON = spawnSync(PYTHON, ['-c', "import sqlite3; db=sqlite3.connect(':memory:'); db.execute(\"CREATE VIRTUAL TABLE t USING fts5(text, tokenize='trigram')\")"], { encoding: 'utf8' }).status === 0;
const PY_SKIP = HAS_PYTHON ? false : '需要 Python FTS5';
const TOML_PY = TOML_CHECK_PYTHON || PYTHON;

const FALLBACK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-r4-fallback-'));
process.on('exit', () => {
  try { fs.rmSync(FALLBACK_HOME, { recursive: true, force: true }); } catch {}
});

function runPy(source, env = {}, python = PYTHON) {
  const merged = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...env };
  if (!merged.KIMI_CODE_HOME) merged.KIMI_CODE_HOME = FALLBACK_HOME;
  return execFileSync(python, ['-c', source], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 90000,
    env: merged,
  });
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function startFakeClient(home) {
  const executable = path.join(home, 'Kimi Code');
  fs.symlinkSync(process.execPath, executable);
  const child = spawn(executable, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  child.unref();
  const instances = path.join(home, 'server', 'instances');
  fs.mkdirSync(instances, { recursive: true });
  fs.writeFileSync(path.join(instances, 'Kimi-Code.json'), JSON.stringify({
    product: 'kimi-code-desktop', pid: child.pid, heartbeat_at: Date.now() / 1000,
  }));
  return child;
}

async function stopChild(child) {
  if (!child || (child.exitCode !== null || child.signalCode !== null)) return;
  child.kill('SIGTERM');
  const result = await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(() => r(null), 2000))]);
  if (!result && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(() => r(null), 2000))]);
  }
}

function countLeftoverProcesses(home) {
  const out = runPy(String.raw`
import json, os, sys
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
from process_utils import list_process_commands, process_argv
root = ${JSON.stringify(home)}
hits = []
for pid in list_process_commands():
    if pid == os.getpid():
        continue
    argv = process_argv(pid) or []
    joined = "\x00".join(argv)
    if root in joined and ('supervisor.py' in joined or 'service.py' in joined):
        hits.append((pid, argv))
print(json.dumps(hits))
`, { KIMI_CODE_HOME: home });
  return JSON.parse(out);
}

test('round4 精确 argv：process_argv 含空格/空串/引号完全匹配，sysctl 实测 echo，接口兼容字符串', { skip: PY_SKIP }, (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'kcm argv space ')));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  const out = runPy(String.raw`
import json, os, subprocess, sys, time
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
from process_utils import is_our_instance_process, process_argv, process_command, _parse_procargs2_buffer

root = ${JSON.stringify(base)}
script = os.path.join(root, 'script dir', 'my supervisor script.py')
os.makedirs(os.path.dirname(script), exist_ok=True)
with open(script, 'w', encoding='utf-8') as fh:
    fh.write('import time\ntime.sleep(30)\n')
state_val = os.path.join(root, 'state dir', 'my state.json')
argv_in = [sys.executable, script, '--state', state_val, '', 'a "b" c']
p = subprocess.Popen(argv_in, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
other_state = subprocess.Popen(
    [sys.executable, script, '--state', os.path.join(root, 'other dir', 'state.json')],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
)
decoy = subprocess.Popen(
    [sys.executable, '-c', 'import time; time.sleep(30) # ' + script, '--state', state_val],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
)
try:
    time.sleep(0.3)
    got = process_argv(p.pid)
    assert got is not None, 'process_argv returned None'
    assert got[1:] == argv_in[1:], (got, argv_in)
    markers = {'--state': state_val}
    assert is_our_instance_process(p.pid, script, markers) is True
    assert is_our_instance_process(got, script, markers) is True
    assert is_our_instance_process(p.pid, script, {'--state': os.path.join(root, 'other dir', 'state.json')}) is False
    assert is_our_instance_process(other_state.pid, script, markers) is False
    assert is_our_instance_process(decoy.pid, script, markers) is False
    # 字符串接口兼容：带引号与无引号路径
    quoted = ' '.join('"' + a + '"' if ' ' in a or a == '' else a for a in argv_in)
    assert is_our_instance_process(quoted, script, markers) is True
    assert is_our_instance_process('python3 "/some/path/supervisor.py" --data-dir "/tmp/data dir"', '/some/path/supervisor.py', {'--data-dir': '/tmp/data dir'}) is True
    assert is_our_instance_process(process_command(p.pid), script, markers) is False, '未加引号 ps 字符串仍走 shlex（仅作对照）'
finally:
    for child in (p, other_state, decoy):
        child.kill()
        child.wait(timeout=5)

# 短命进程 / 不存在 PID 优雅回退 None
assert process_argv(99999999) is None
echo_argv = None
for _ in range(80):
    child = subprocess.Popen(['/bin/echo', 'hello world', 'a b'], stdout=subprocess.PIPE)
    candidate = process_argv(child.pid)
    child.communicate()
    if candidate is not None:
        echo_argv = candidate
        break
assert echo_argv == ['/bin/echo', 'hello world', 'a b'], echo_argv
print(json.dumps({'ok': True, 'echo_argv': echo_argv}))
`);
  assert.match(out, /"ok":\s*true/);
});

test('round4 P1 生命周期：含空格目录下真实 install、删 state 后 stop_services、uninstall 均 0 残留进程', { skip: PY_SKIP }, async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'kcm-r4-space-')));
  const home = path.join(base, `home dir ${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(home, { recursive: true });
  const fakeClient = startFakeClient(home);
  const controlPort = await reservePort();
  const servicePort = await reservePort();
  t.after(async () => {
    try {
      runPy(`import sys; sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)}); import install; install.stop_services()`, { KIMI_CODE_HOME: home, KCM_SEARCH_CONTROL_PORT: String(controlPort), KCM_SEARCH_SERVICE_PORT: String(servicePort) });
    } catch {}
    await stopChild(fakeClient);
    fs.rmSync(base, { recursive: true, force: true });
  });

  const env = {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    KIMI_CODE_HOME: home,
    KCM_SEARCH_CONTROL_PORT: String(controlPort),
    KCM_SEARCH_SERVICE_PORT: String(servicePort),
  };
  const dist = path.join(base, 'app dir', 'desktop-dist');
  fs.mkdirSync(dist, { recursive: true });
  const html = '<!DOCTYPE html><html><head></head><body><div id="app"></div></body></html>\n';
  fs.writeFileSync(path.join(dist, 'index.html'), html);

  runPy(`
import sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install
from process_utils import is_our_instance_process
install.install(Path(${JSON.stringify(dist)}), quiet=True)
sup_script = install.SUPERVISOR_SCRIPT
svc_script = install.SERVICE_SCRIPT
assert sup_script.is_file() and svc_script.is_file()
sup_state = install.read_control_state()
assert is_our_instance_process(int(sup_state['pid']), sup_script, {'--data-dir': str(install.DATA_DIR)}) is True
assert ' ' in str(install.SUPERVISOR_SCRIPT)
`, env);
  assert.deepEqual(countLeftoverProcesses(home).length >= 2, true, '安装后应有 supervisor 与 service 运行');

  // 第一阶段：模拟 state 文件全部丢失的孤儿场景，stop_services 仍须按精确 argv 清干净
  runPy(`
import sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install
install.SUPERVISOR_STATE.unlink(missing_ok=True)
install.STATE.unlink(missing_ok=True)
install.stop_services()
`, env);
  assert.deepEqual(countLeftoverProcesses(home), [], '含空格路径下 stop_services 不得留下孤儿进程');
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'search', 'data', 'supervisor.json')), false);
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'search', 'data', 'service.json')), false);

  // 第二阶段：重新 install 后直接 uninstall，确认进程与 runtime 清理
  const healthInfo = JSON.parse(runPy(`
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install
install.install(Path(${JSON.stringify(dist)}), quiet=True)
state = install.read_control_state()
print(json.dumps({'origin': state['origin'], 'token': state['token']}))
`, env).trim());
  const health = await fetch(healthInfo.origin + '/health', { headers: { 'X-Search-Token': healthInfo.token } });
  assert.equal(health.status, 200);

  runPy(`
import sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install
install.uninstall(Path(${JSON.stringify(dist)}), quiet=True)
`, env);
  assert.deepEqual(countLeftoverProcesses(home), [], 'uninstall 后不得残留本实例进程');
  assert.equal(fs.existsSync(path.join(home, 'kcm', 'search', 'runtime')), false);
  assert.equal(fs.readFileSync(path.join(dist, 'index.html'), 'utf8'), html);
  const cfgText = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.equal(cfgText.includes('# kcm-search:begin'), false);
});

test('round4 P2：restore_hook 追加前自检 TOML，遇用户内联 hooks 冲突回退 config.toml.orig 字节恢复', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-r4-restore-')));
  try {
    const out = runPy(String.raw`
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

# 1. 快照含钩子；之后用户改为根内联 hooks（直接拼接会产生 Cannot mutate immutable namespace）
cfg.write_bytes(b'model = "k2"\n' + install.hook_block().encode('utf-8'))
snap = root / 'snap-conflict'
adapter.snapshot(str(dist), str(snap))
meta = adapter.read_snapshot(str(snap))
assert meta['hookBlock']
orig_bytes = (Path(snap) / 'config.toml.orig').read_bytes()

cfg.write_text('hooks = [{ event="SessionStart", command="user-hook" }]\nextra_user = 1\n', encoding='utf-8')
adapter.restore_hook(str(dist), meta, Path(snap))
restored = cfg.read_bytes()
assert restored == orig_bytes, ('冲突回退应字节级还原 orig', restored, orig_bytes)
assert b'# kcm-search:begin' in restored and b'user-hook' not in restored

# 2. 用户快照后其它非冲突修改仍保留（只恢复钩子块设计意图）
cfg.write_text('model = "k3"\nuser_setting = 42\n' + install.hook_block(), encoding='utf-8')
install.remove_hook()
adapter.restore_hook(str(dist), meta, Path(snap))
kept = cfg.read_text(encoding='utf-8')
assert 'user_setting = 42' in kept and 'model = "k3"' in kept and install.HOOK_BEGIN in kept, kept
install._assert_toml_parses(kept)

# 3. 完整 restore 流程同样产出合法 TOML
cfg.write_text('hooks = [{ event="Stop", command="u2" }]\n', encoding='utf-8')
adapter.restore(str(dist), str(snap))
final_text = cfg.read_text(encoding='utf-8')
assert final_text.encode('utf-8') == orig_bytes
print(json.dumps({'restored': restored.decode('utf-8'), 'kept': kept}))
`, { KIMI_CODE_HOME: dir }, TOML_PY);
    const parsed = JSON.parse(out);
    const check = spawnSync(TOML_PY, ['-c', 'import sys, tomllib; d = tomllib.loads(sys.stdin.read()); assert d["model"] == "k2" and len(d["hooks"]) == 1'], {
      input: parsed.restored, encoding: 'utf8',
    });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('round4 P3：标记对内含 extra_key 整块删除至 end，用户 [other] 与 [[hooks]] 字节级保留且 TOML 合法', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-r4-extrakey-')));
  try {
    const out = runPy(String.raw`
import json, sys, tomllib
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SEARCH_DIR)})
import install

cfg = Path(${JSON.stringify(dir)}) / 'config.toml'
install.CONFIG_TOML = cfg
tail = '[other]\na = 1\n\n[[hooks]]\nevent = "Stop"\ncommand = "user"\n'
block = (
    '# kcm-search:begin\n'
    '[[hooks]]\n'
    'event = "SessionStart"\n'
    'command = "x"\n'
    'timeout = 30\n'
    'extra_key = 1\n'
    '# kcm-search:end\n'
)
cfg.write_text('model = "k2"\n' + block + tail, encoding='utf-8')
install.remove_hook()
got = cfg.read_text(encoding='utf-8')
assert got == 'model = "k2"\n' + tail, repr(got)
doc = tomllib.loads(got)
assert doc == {'model': 'k2', 'other': {'a': 1}, 'hooks': [{'event': 'Stop', 'command': 'user'}]}, doc

# CRLF 版本
crlf = ('model = "k2"\n' + block + tail).replace('\n', '\r\n')
cfg.write_bytes(crlf.encode('utf-8'))
install.remove_hook()
got_crlf = cfg.read_bytes().decode('utf-8')
assert got_crlf == ('model = "k2"\n' + tail).replace('\n', '\r\n'), repr(got_crlf)
tomllib.loads(got_crlf)

# 区间内混入其它用户表头 [user_table] 时不跨越吞掉用户表
nested_user = 'model = "k2"\n# kcm-search:begin\n[[hooks]]\nevent = "SessionStart"\nextra = 1\n[user_table]\nkeep = 1\n# kcm-search:end\n[after]\nz = 2\n'
cfg.write_text(nested_user, encoding='utf-8')
install.remove_hook()
after_nested = cfg.read_text(encoding='utf-8')
assert '[user_table]' in after_nested and 'keep = 1' in after_nested and '[after]' in after_nested, after_nested
tomllib.loads(after_nested)
print(json.dumps({'got': got, 'nested': after_nested}))
`, { KIMI_CODE_HOME: dir }, TOML_PY);
    const parsed = JSON.parse(out);
    assert.equal(parsed.got, 'model = "k2"\n[other]\na = 1\n\n[[hooks]]\nevent = "Stop"\ncommand = "user"\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
