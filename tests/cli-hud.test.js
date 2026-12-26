import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { callHud, node } from './helpers/hud-node.js';
import { compatibleVersion, configure, restore, shellCommand, probe, install } from '../scripts/install-cli-hud.mjs';

const payload = { model: 'DeepSeek V4.1 Flash', cwd: 'C:/work/中文项目', gitBranch: 'codex/hud-demo', permissionMode: 'manual', contextTokens: 26214, maxContextTokens: 262144, contextUsage: .8 };
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

test('context payload is not rendered and status, model, thinking and permission precede the quota pair', () => {
  const activity = { quota: { fiveHour: { percent: 25 }, week: { percent: 75 } } };
  const line = callHud('render', payload, activity, 120, false);
  assert.match(line, /5h 25%.*7d 75%/);
  assert.match(line, /^● 空闲 DeepSeek V4\.1 Flash 思考 -- 询问    5h 25%/);
  assert.match(line, /--tok\/s 缓存 --%    输入 -- 输出 --    中文项目/);
  assert.ok(line.indexOf('●') < line.indexOf('DeepSeek'));
  assert.ok(line.indexOf('DeepSeek') < line.indexOf('思考'));
  assert.ok(line.indexOf('思考') < line.indexOf('询问'));
  assert.ok(line.indexOf('询问') < line.indexOf('5h'));
  assert.doesNotMatch(line, /Ctx/);
  assert.equal(callHud('render', { ...payload, future: true }, activity, 120, false), line);
  const empty = callHud('render', {}, {}, 120, false);
  assert.match(empty, /5h --%.*7d --%/);
});

test('quota percentages lead their bars and share the same green, yellow and red state colors', () => {
  const line = callHud('render', {}, { quota: { fiveHour: { percent: 25 }, week: { percent: 75 } } }, 120, true, ['quotaPair']);
  assert.match(line, /5h .*25%.*7d .*75%/);
  assert.match(line, /\x1b\[38;2;113;210;166m25%\x1b\[0m/);
  assert.match(line, /\x1b\[38;2;239;194;111m75%\x1b\[0m/);
  const red = callHud('render', {}, { quota: { fiveHour: { percent: 95 }, week: { percent: 95 } } }, 120, true, ['quotaPair']);
  assert.ok((red.match(/\x1b\[38;2;255;126;145m95%\x1b\[0m/g) || []).length === 2);
});

test('model name and status light share the web panel appearance in every state', () => {
  const cases = [
    ['idle', '38;2;139;153;173', '空闲'],
    ['thinking', '38;2;132;210;255', '思考中'],
    ['executing', '38;2;132;210;255', '调用中'],
    ['replying', '38;2;132;210;255', '回复中'],
    ['subagent', '38;2;113;210;166', '子代理'],
    ['ratelimit', '38;2;239;194;111', '限流中'],
    ['offline', '38;2;255;126;145', '未连接'],
  ];
  for (const [status, color, label] of cases) {
    const line = callHud('render', payload, { status }, 120, true);
    assert.ok(line.startsWith(`\x1b[${color}m● ${label}\x1b[0m \x1b[1;${color}mDeepSeek`), status);
  }
  const empty = callHud('render', payload, {}, 120, true);
  assert.ok(empty.startsWith('\x1b[38;2;139;153;173m● 空闲\x1b[0m \x1b[1;38;2;139;153;173mDeepSeek'));
  const unauthorized = callHud('render', payload, { status: 'thinking', quota: { authRequired: true } }, 120, true);
  assert.ok(unauthorized.startsWith('\x1b[38;2;255;126;145m● 未授权\x1b[0m \x1b[1;38;2;255;126;145mDeepSeek'));
});

test('latest usage includes both cache types exactly once', () => {
  assert.deepEqual(callHud('usage_bucket', { inputOther: 100, inputCacheRead: 900, inputCacheCreation: 50, output: 40 }), { input: 1050, output: 40, cacheRead: 900 });
});

test('thinking follows this session config changes, including off, and ignores subagents', () => {
  const rows = [
    { type: 'profile.bind', thinkingEffort: 'high' },
    { type: 'config.update', thinkingEffort: 'off' },
    { type: 'config.update', agentId: 'child', thinkingEffort: 'max' },
  ];
  const activity = callHud('parse_activity', jsonl(rows));
  assert.equal(activity.thinkingEffort, 'off');
  assert.match(callHud('render', payload, activity, 120, false), /思考 off/);
  assert.match(callHud('render', { ...payload, thinkingEffort: 'max' }, activity, 120, false), /思考 max/);
});

test('a global thinking default never stands in for an unsaved live selection', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-hud-thinking-'));
  try {
    fs.writeFileSync(path.join(home, 'config.toml'), '[thinking]\nenabled = true\neffort = "high"\n');
    const result = spawnSync(node, ['dist/hud.cjs', '--no-quota', '--plain'], {
      input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, KIMI_CODE_HOME: home },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /思考 --/);
    assert.doesNotMatch(result.stdout, /思考 high/);
  } finally { fs.rmSync(home, { recursive: true }); }
});

test('windowed layouts keep the quota pair and model/status order within the available columns', () => {
  for (const width of [20, 40, 58, 78, 98, 120]) {
    const activity = { thinkingEffort: 'high', quota: { authRequired: true } };
    const line = callHud('render', payload, activity, width, false);
    assert.ok(callHud('cell_width', line) <= width, `${width}: ${line}`);
    assert.match(line, /^●/);
    assert.ok(line.indexOf('●') < line.indexOf('D'));
    assert.doesNotMatch(line, /Ctx|Kimi /);
    assert.ok((line.match(/--%/g) || []).length >= 2, '两个额度始终保留未知占位');
    if (width >= 40) assert.match(line, /5h .*7d /);
    if (width >= 78) assert.match(line, /思考 high/);
  }
});

test('module selection, ordering, duration, cache rate and optional metrics', () => {
  const rows = [
    { type: 'context.append_loop_event', event: { type: 'step.end', llmStreamDurationMs: 2000, usage: { output: 50 } } },
    { type: 'usage.record', usage: { inputOther: 25, inputCacheRead: 50, inputCacheCreation: 25, output: 50 } },
    { type: 'turn.ended', reason: 'completed', durationMs: 8400 },
  ];
  const activity = callHud('parse_activity', jsonl(rows));
  assert.equal(activity.durationMs, 8400);
  assert.equal(activity.speed, 25);
  const normal = callHud('render', payload, activity, 120, false);
  assert.match(normal, /25\.0tok\/s 缓存 50%    输入 100 输出 50/);
  assert.doesNotMatch(normal, /上轮/);
  const coloredSpeed = callHud('render', payload, activity, 120, true, ['speed']);
  assert.match(coloredSpeed, /^\x1b\[38;2;139;153;173m25\.0tok\/s/);
  const custom = callHud('render', payload, activity, 120, false, ['branch', 'output', 'input', 'speed', 'cache', 'duration']);
  assert.match(custom, /^hud-demo/);
  assert.match(custom, /输出 50/);
  assert.match(custom, /输入 100/);
  assert.match(custom, /25\.0tok\/s/);
  assert.doesNotMatch(custom, /5h|周 /);
  assert.deepEqual(callHud('module_options', ['--modules', 'model,input', '--order', 'input,model']), ['input', 'model']);
  assert.match(callHud('render', payload, { quota: { authRequired: true } }, 120, false, ['quotaStatus']), /需登录/);
});

test('CLI HUD speed uses the official 50ms minimum stream threshold', () => {
  const step = (llmStreamDurationMs, output) => ({
    type: 'context.append_loop_event',
    event: { type: 'step.end', llmStreamDurationMs, usage: { output } }
  });
  assert.equal(callHud('parse_activity', jsonl([step(50, 100)])).speed, 2000);
  assert.equal(callHud('parse_activity', jsonl([step(49, 100)])).speed, undefined);
});

test('waiting and every turn ending use idle like the web panel', () => {
  const rows = [{ type: 'turn.prompt' }, { type: 'context.append_loop_event', event: { type: 'tool.call', name: 'Read', toolCallId: 'a' } }, { type: 'interaction.request', id: 'approval' }, { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'a' } }];
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'idle');
  for (const reason of ['completed', 'cancelled', 'failed', 'blocked', 'unknown']) {
    assert.equal(callHud('parse_activity', jsonl([...rows, { type: 'turn.ended', reason }])).status, 'idle', reason);
  }
});

test('tail-only tool and step events still infer an active turn', () => {
  const toolRows = [
    { type: 'context.append_loop_event', event: { type: 'tool.call', name: 'Read', toolCallId: 'a' } },
    { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'a' } },
  ];
  assert.equal(callHud('parse_activity', jsonl(toolRows)).status, 'thinking');
  const stepRows = [{ type: 'context.append_loop_event', event: { type: 'step.end', llmStreamDurationMs: 2000, usage: { output: 50 } } }];
  assert.equal(callHud('parse_activity', jsonl(stepRows)).status, 'thinking');
});

test('background tasks take over status only while foreground is idle or rate limited', () => {
  const started = (taskId, detached = true) => ({ type: 'task.started', info: { taskId, detached, status: 'running' } });
  const terminated = taskId => ({ type: 'task.terminated', info: { taskId, detached: true, status: 'completed' } });
  const rows = [started('bash-1'), started('bash-2'), started('bash-1'), { type: 'turn.ended', reason: 'completed' }];
  let activity = callHud('parse_activity', jsonl(rows));
  assert.equal(activity.status, 'idle');
  assert.equal(activity.backgroundTasks, 2);
  assert.match(callHud('render', payload, activity, 120, false), /^● 后台 2/);
  assert.match(callHud('render', payload, { ...activity, status: 'thinking' }, 120, false), /^● 思考中/);
  assert.doesNotMatch(callHud('render', payload, { ...activity, status: 'thinking' }, 120, false), /后台/);
  assert.match(callHud('render', payload, { ...activity, status: 'ratelimit' }, 120, false), /^● 后台 2/);
  assert.doesNotMatch(callHud('render', payload, { ...activity, status: 'ratelimit' }, 120, false), /限流中/);
  assert.match(callHud('render', payload, activity, 120, true, ['status']), /^\x1b\[38;2;132;210;255m● 后台 2/);

  rows.push(terminated('bash-1'), terminated('unknown'));
  activity = callHud('parse_activity', jsonl(rows));
  assert.equal(activity.backgroundTasks, 1);
  rows.push(terminated('bash-2'), started('foreground', false), { ...started('child'), agentId: 'child' });
  activity = callHud('parse_activity', jsonl(rows));
  assert.equal(activity.backgroundTasks, 0);
  assert.doesNotMatch(callHud('render', payload, activity, 120, false), /后台/);
});

test('main assistant deltas enter replying while subagent deltas stay isolated', () => {
  const rows = [{ type: 'turn.prompt' }, { type: 'assistant.delta' }];
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'replying');
  rows.push({ type: 'assistant.delta', agentId: 'child' });
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'replying');
  rows.push({ type: 'context.append_loop_event', event: { type: 'tool.call', name: 'Read', toolCallId: 'a' } });
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'executing');
});

test('subagent, rate limit and work status events follow the web state machine', () => {
  const rows = [
    { type: 'turn.prompt' },
    { type: 'subagent.spawned', payload: { subagentId: 'agent-1' } },
  ];
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'subagent');
  rows.push({ type: 'subagent.completed', payload: { subagentId: 'agent-1' } });
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'thinking');
  rows.push({ type: 'error', payload: { code: 'provider.rate_limit' } });
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'ratelimit');
  rows.push({ type: 'agent.status.updated', payload: { status: 'waiting' } });
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'idle');
  rows.push({ type: 'agent.status.updated', payload: { status: 'working' } });
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'thinking');
  rows.push({ type: 'event.session.work_changed', payload: { busy: false } });
  assert.equal(callHud('parse_activity', jsonl(rows)).status, 'idle');
});

test('session lookup ignores incomplete records and never selects a different session', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-hud-wire-'));
  try {
    const file = path.join(home, 'sessions', 'wd_demo', 'session_demo', 'agents', 'main', 'wire.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(512 * 1024 + 32) + '\n' + jsonl([{ type: 'turn.ended', reason: 'cancelled' }]) + '{"type":"turn.prompt"');
    assert.equal(callHud('read_activity', home, 'session_demo').status, 'idle');
    assert.deepEqual(callHud('read_activity', home, 'session_other'), {});
  } finally { fs.rmSync(home, { recursive: true }); }
});

test('background task snapshots survive turn completion, log truncation and missing wire', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-hud-tasks-'));
  const session = path.join(home, 'sessions', 'wd_demo', 'session_demo');
  const writeTask = (owner, id, status, extra = {}) => {
    const dir = path.join(session, 'agents', owner, 'tasks');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ taskId: id, status, detached: true, ...extra }));
  };
  try {
    writeTask('main', 'bash-12345678', 'running');
    writeTask('main', 'agent-12345678', 'running', { kind: 'agent' });
    writeTask('main', 'bash-foreground', 'running', { detached: false });
    for (const status of ['completed', 'failed', 'killed', 'timed_out', 'lost']) writeTask('main', `bash-${status}`, status);
    writeTask('child', 'bash-12345678', 'running');
    const wire = path.join(session, 'agents', 'main', 'wire.jsonl');
    fs.writeFileSync(wire, 'x'.repeat(512 * 1024 + 32) + '\n' + jsonl([{ type: 'turn.ended', reason: 'completed' }]));
    let activity = callHud('read_activity', home, 'session_demo');
    assert.equal(activity.status, 'idle');
    assert.equal(activity.backgroundTasks, 3);
    assert.equal(activity.backgroundTasksIncomplete, false);
    assert.match(callHud('render', payload, activity, 120, false), /后台 3/);
    const entry = spawnSync(node, ['dist/hud.cjs', '--no-quota', '--plain'], {
      input: JSON.stringify({ ...payload, sessionId: 'session_demo' }), encoding: 'utf8', env: { ...process.env, KIMI_CODE_HOME: home },
    });
    assert.equal(entry.status, 0, entry.stderr);
    assert.match(entry.stdout, /后台 3/);
    writeTask('main', 'bash-12345678', 'completed');
    writeTask('main', 'agent-12345678', 'failed');
    writeTask('child', 'bash-12345678', 'killed');
    activity = callHud('read_activity', home, 'session_demo');
    assert.equal(activity.backgroundTasks, 0);
    assert.equal(activity.backgroundTasksIncomplete, false);
    assert.doesNotMatch(callHud('render', payload, activity, 120, false), /后台/);
    assert.deepEqual(callHud('read_activity', home, 'session_other'), {});
    const otherTasks = path.join(home, 'sessions', 'wd_other', 'session_other', 'agents', 'main', 'tasks');
    fs.mkdirSync(otherTasks, { recursive: true });
    fs.writeFileSync(path.join(otherTasks, 'bash-other.json'), JSON.stringify({ taskId: 'bash-other', status: 'running' }));
    assert.equal(callHud('read_activity', home, 'session_other').backgroundTasks, 1);
    assert.equal(callHud('read_activity', home, 'session_demo').backgroundTasks, 0);
    assert.deepEqual(callHud('read_activity', home, '../session_other'), {});
  } finally { fs.rmSync(home, { recursive: true }); }
});

test('legacy tasks are deduplicated and unreadable snapshots report an incomplete count', () => {
  const session = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-hud-legacy-tasks-'));
  const primary = path.join(session, 'agents', 'main', 'tasks');
  const legacy = path.join(session, 'tasks');
  try {
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(primary, 'bash-12345678.json'), JSON.stringify({ taskId: 'bash-12345678', status: 'completed' }));
    fs.writeFileSync(path.join(legacy, 'bash-12345678.json'), JSON.stringify({ task_id: 'bash-12345678', status: 'running' }));
    fs.writeFileSync(path.join(legacy, 'agent-12345678.json'), JSON.stringify({ task_id: 'agent-12345678', status: 'awaiting_approval' }));
    assert.deepEqual(callHud('read_background_tasks', session), { running: 1, incomplete: false });
    fs.writeFileSync(path.join(primary, 'broken.json'), '{');
    fs.writeFileSync(path.join(primary, 'invalid.json'), 'null');
    fs.writeFileSync(path.join(primary, 'oversized.json'), ' '.repeat(64 * 1024 + 1));
    fs.writeFileSync(path.join(primary, 'output.log'), 'not a task snapshot');
    const tasks = callHud('read_background_tasks', session);
    assert.deepEqual(tasks, { running: 1, incomplete: true });
    assert.match(callHud('render', payload, { backgroundTasks: tasks.running, backgroundTasksIncomplete: tasks.incomplete }, 120, false), /后台 1\+/);
    assert.match(callHud('render', payload, { backgroundTasks: 0, backgroundTasksIncomplete: true }, 120, false), /后台 \?/);
  } finally { fs.rmSync(session, { recursive: true }); }
});

test('wire counts remain a fallback only when no task snapshots are available', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-hud-fallback-'));
  const session = path.join(home, 'sessions', 'wd_demo', 'session_demo');
  const main = path.join(session, 'agents', 'main');
  try {
    fs.mkdirSync(main, { recursive: true });
    fs.writeFileSync(path.join(main, 'wire.jsonl'), jsonl([
      { type: 'task.started', info: { taskId: 'bash-demo', detached: true, status: 'running' } },
      { type: 'turn.ended', reason: 'completed' },
    ]));
    assert.equal(callHud('read_background_tasks', session), null);
    assert.equal(callHud('read_activity', home, 'session_demo').backgroundTasks, 1);
    fs.mkdirSync(path.join(main, 'tasks'));
    fs.writeFileSync(path.join(main, 'tasks', 'bash-demo.json'), JSON.stringify({ taskId: 'bash-demo', status: 'completed' }));
    assert.equal(callHud('read_activity', home, 'session_demo').backgroundTasks, 0);
  } finally { fs.rmSync(home, { recursive: true }); }
});

test('partial task counts retain existing layout and foreground status priorities', () => {
  for (const width of [20, 40, 58, 78, 98, 120]) {
    for (const running of [0, 1, 128]) {
      const activity = { status: 'idle', backgroundTasks: running, backgroundTasksIncomplete: true };
      const line = callHud('render', payload, activity, width, false);
      assert.ok(callHud('cell_width', line) <= width, `${width}: ${line}`);
      if (width >= 60) assert.ok(line.startsWith(running ? `● 后台 ${running}+` : '● 后台 ?'));
      assert.doesNotMatch(callHud('render', payload, { ...activity, status: 'replying' }, width, false), /后台/);
      assert.doesNotMatch(callHud('render', payload, { ...activity, quota: { authRequired: true } }, width, false), /后台/);
    }
  }
});

test('installer accepts stable Kimi 2.2+ and preserves unrelated config on restore', () => {
  for (const v of ['2.2.0', '2.3.0', '3.0.0']) assert.ok(compatibleVersion(v));
  assert.equal(compatibleVersion('2.1.9'), false);
  const before = '# keep\r\ntheme="light"\r\n[status_line]\r\ncommand = \'old command\' # keep\r\n[future]\r\na=1\r\n';
  const next = configure(before, 'new command');
  assert.equal(restore(next.text, next), before);
  assert.throws(() => restore(next.text.replace('new command', 'user command'), next), /changed/);
});

test('real entry emits one colored line and degrades non-JSON stdin to a HUD line', () => {
  const result = spawnSync(node, ['dist/hud.cjs', '--no-quota', '--color', 'always'], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\x1b\[1;38;2;/);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  for (const input of ['bad json', '', 'null', '123']) {
    const malformed = spawnSync(node, ['dist/hud.cjs', '--no-quota', '--plain'], { input, encoding: 'utf8' });
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.ok(malformed.stdout.trim().length > 0);
    assert.equal(malformed.stdout.trim().split('\n').length, 1);
  }
});

test('Kimi shell command works from paths with spaces and Chinese', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm hud 中文 '));
  try {
    const script = path.join(dir, 'hud.cjs');
    fs.copyFileSync('dist/hud.cjs', script);
    // 功能测试不与并行测试争抢 300ms；独立验证保留原时限。
    // Functional tests allow contention; hud:verify retains the native 300ms deadline.
    assert.ok(await probe(shellCommand(node, script), 5000) < 5000);
    const custom = shellCommand(node, script, 120, process.platform, 'status,model,quotaPair', 'model,status,quotaPair');
    assert.match(custom, /--modules status,model,quotaPair --order model,status,quotaPair/);
    assert.ok(await probe(custom, 5000) < 5000);
    assert.throws(() => shellCommand(node, script, 120, process.platform, 'status,model;bad'), /comma-separated/);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('recorded compatibility fixtures preserve layout, Unicode width and numeric rounding', () => {
  const unicodePayload = { model: '\x1b[31mKimi😀é中文-long-model-name\x1b[0m', cwd: '/tmp/a b/目录😀', gitBranch: 'feature/中文/分支', permissionMode: 'auto', thinkingEffort: 'max', planMode: true };
  const activity = { status: 'thinking', thinkingEffort: 'high', usage: { input: 1050, output: 1250000, cacheRead: 900 }, durationMs: 8450, speed: 12.35,
    quota: { fiveHour: { percent: 25 }, week: { percent: 75 }, stale: true } };
  // 宽度不足时按既有优先级收起次要模块，始终保留两个额度。
  assert.equal(callHud('render', unicodePayload, activity, 58, false), '● Kimi😀é中… 思考 max 计划·从不询问    5h 25% ▌░ 7d 75% █▌');
  assert.equal(callHud('render', unicodePayload, activity, 120, false), '● 思考中 Kimi😀é中文-long-model-… 思考 max 计划·从不询问    5h 25% █░░░ 7d 75% ███░    12.3tok/s 缓存 85%    输入 1.1k');
  assert.equal(callHud('render', unicodePayload, activity, 58, false, ['branch', 'output', 'input', 'speed']), '分支    输出 1.2m 输入 1.1k    12.3tok/s');
  assert.equal(callHud('cell_width', '\x1b[31m中文\x1b[0m'), 4);
  assert.equal(callHud('cell_width', '\x1b]0;abc\x07xy'), 2);
  assert.equal(callHud('cell_width', '中文😀é'), 7);
  assert.equal(callHud('render', { ...payload, model: 'Kimi😀é中文', permissionMode: 'manual' }, {}, 20, false, ['model']), 'Kim…');
});

test('Windows commands use Node and encode Unicode paths without shell quotes', () => {
  const encoded = shellCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\hud 中文\\hud.cjs', 120, 'win32');
  assert.match(encoded, /^node -e require\(Buffer\.from\('[A-Za-z0-9+/]+={0,2}','base64'\)\.toString\(\)\) -- --width 120 --color always$/);
  assert.doesNotMatch(encoded, /python|runpy/i);
  assert.equal(shellCommand('C:\\nodejs\\node.exe', 'C:\\hud\\hud.cjs', 80, 'win32'), 'C:\\nodejs\\node.exe C:\\hud\\hud.cjs --width 80 --color always');
});

test('Node installer renders, updates and restores the original config', { skip: process.platform === 'win32' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm hud 安装 '));
  const original = '# keep\ntheme = "light"\n[status_line]\ncommand = \'old command\'\n[future]\na = 1\n';
  try {
    fs.writeFileSync(path.join(home, 'tui.toml'), original);
    const kimi = path.join(home, 'fake kimi');
    fs.writeFileSync(kimi, '#!/bin/sh\nprintf \'%s\\n\' \'kimi 2.3.0\'\n');
    fs.chmodSync(kimi, 0o755);
    const first = await install({ home, kimi });
    assert.equal(first.runtime.kind, 'node');
    assert.equal(first.runtime.executable, process.execPath);
    assert.ok(fs.existsSync(path.join(first.release, 'hud.cjs')));
    assert.ok(fs.existsSync(path.join(first.release, 'quota-worker.cjs')));
    assert.doesNotMatch(first.command, /python|hud\.py/i);
    const rendered = spawnSync('sh', ['-c', `${first.command} --no-quota --plain`], { input: JSON.stringify(payload), encoding: 'utf8' });
    assert.equal(rendered.status, 0, rendered.stderr);
    assert.match(rendered.stdout, /DeepSeek V4\.1 Flash/);
    const second = await install({ home, kimi, modules: 'status,model,quotaPair' });
    assert.equal(second.originalLine, "command = 'old command'");
    assert.match(second.command, /--modules status,model,quotaPair/);
    await install({ home, kimi, uninstall: true });
    assert.equal(fs.readFileSync(path.join(home, 'tui.toml'), 'utf8'), original);
  } finally { fs.rmSync(home, { recursive: true }); }
});

test('打包后的 CLI 安装器通过符号链接目录路径调用仍会执行 main（realpath 入口判断）', { skip: process.platform === 'win32' }, async () => {
  const { packCliHud } = await import('../scripts/pack-cli-hud.mjs');
  const { readZip } = await import('../scripts/lib/zip.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-cli-symlink-install-'));
  try {
    const zipPath = path.join(root, 'cli.zip');
    await packCliHud({ root: process.cwd(), outFile: zipPath, updateChecksums: false });
    const realDir = path.join(root, 'real-unpack');
    fs.mkdirSync(realDir, { recursive: true });
    for (const [name, entry] of readZip(fs.readFileSync(zipPath))) {
      if (entry.isDirectory) continue;
      const dest = path.join(realDir, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, entry.data, { mode: entry.mode });
    }
    const aliasDir = path.join(root, 'alias-unpack');
    fs.symlinkSync(fs.realpathSync(realDir), aliasDir, 'dir');

    const home = path.join(root, 'kimi-home');
    fs.mkdirSync(home, { recursive: true });
    const original = '# keep\ntheme = "light"\n';
    fs.writeFileSync(path.join(home, 'tui.toml'), original);
    const kimi = path.join(root, 'fake-kimi');
    fs.writeFileSync(kimi, '#!/bin/sh\nprintf \'%s\\n\' \'kimi 2.3.0\'\n');
    fs.chmodSync(kimi, 0o755);

    const scriptViaAlias = path.join(aliasDir, 'scripts', 'install-cli-hud.mjs');
    const installed = spawnSync(process.execPath, [scriptViaAlias, '--home', home, '--kimi', kimi], { encoding: 'utf8' });
    assert.equal(installed.status, 0, installed.stderr);
    assert.ok(installed.stdout.trim().length > 0, '入口判断必须真正执行 main 并输出安装结果 JSON');
    assert.notEqual(fs.readFileSync(path.join(home, 'tui.toml'), 'utf8'), original, '安装应已改写 tui.toml');

    const uninstalled = spawnSync(process.execPath, [scriptViaAlias, '--home', home, '--kimi', kimi, '--uninstall'], { encoding: 'utf8' });
    assert.equal(uninstalled.status, 0, uninstalled.stderr);
    const restored = fs.readFileSync(path.join(home, 'tui.toml'), 'utf8');
    assert.equal(restored.trimEnd(), original.trimEnd(), '--uninstall 也必须真正执行并还原原配置内容');
    assert.ok(!restored.includes('status_line'), '卸载后 status_line 配置已移除');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
