import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SELFHEAL_LABEL,
  acquireTickLock,
  assertReloadMode,
  buildSelfhealPlist,
  collectWipedComponentIds,
  disableSelfhealAgent,
  enableSelfhealAgent,
  executeSelfhealReload,
  getSelfhealStatus,
  planSelfhealReload,
  releaseTickLock,
} from '../src/selfheal.mjs';

function makeTempHome(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-selfheal-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userHome = path.join(root, 'user');
  const kimiHome = path.join(root, 'kimi');
  const binDir = path.join(root, 'skill-scripts');
  fs.mkdirSync(binDir, { recursive: true });
  const runShPath = path.join(binDir, 'run.sh');
  const kcmctlPath = path.join(binDir, 'kcmctl.mjs');
  fs.writeFileSync(runShPath, '#!/bin/bash\n');
  fs.writeFileSync(kcmctlPath, '// test\n');
  return { root, userHome, kimiHome, runShPath, kcmctlPath };
}

function fakeLaunchctl() {
  const loaded = new Set();
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'launchctl') {
      if (args[0] === 'print') {
        const label = String(args[1] || '').split('/').pop();
        if (!loaded.has(label)) throw new Error('not loaded');
        return '';
      }
      if (args[0] === 'bootout') {
        loaded.delete(String(args[1] || '').split('/').pop());
        return '';
      }
      if (args[0] === 'bootstrap' || args[0] === 'load') {
        const plistArg = args[0] === 'bootstrap' ? args[2] : args[2];
        const m = fs.readFileSync(plistArg, 'utf8').match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/);
        loaded.add(m ? m[1] : SELFHEAL_LABEL);
        return '';
      }
      if (args[0] === 'unload') {
        const m = fs.readFileSync(args[1], 'utf8').match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/);
        if (m) loaded.delete(m[1]);
        return '';
      }
    }
    return '';
  };
  return { run, loaded, calls };
}

test('buildSelfhealPlist 生成合法字段并转义 XML 特殊字符', () => {
  const xml = buildSelfhealPlist({
    programArguments: ['/bin/bash', '/tmp/a&b/"c"/run.sh', 'selfheal', 'tick'],
    logPath: '/tmp/logs/a<b>.log',
    reload: 'never',
  });
  assert.ok(xml.includes('a&amp;b/&quot;c&quot;/run.sh'));
  assert.ok(!xml.includes('a&b/'));
  assert.ok(xml.includes('<integer>30</integer>'));
  assert.ok(xml.includes('<key>RunAtLoad</key>\n  <true/>'));
  assert.ok(xml.includes('<key>KCM_SELFHEAL_RELOAD</key>\n    <string>never</string>'));
  assert.throws(() => buildSelfhealPlist({ programArguments: [], logPath: '/tmp/l' }), /启动命令/);
  assert.throws(() => assertReloadMode('sometimes'), /无效的自动重载模式/);
});

test('collectWipedComponentIds 只挑已登记且 wiped 的非 skill 组件，panel 排最前', () => {
  const ids = collectWipedComponentIds({
    components: {
      skill: { registered: true, actual: { status: 'wiped' } },
      search: { registered: true, actual: { status: 'wiped', wiped: true } },
      panel: { registered: true, actual: { status: 'wiped' } },
      preview: { registered: true, actual: { status: 'enabled' } },
      pet: { registered: false, actual: { status: 'not-installed' } },
      other: { actual: { status: 'wiped' } },
    },
  });
  assert.deepEqual(ids, ['panel', 'search']);
});

test('enable / status / disable 生命周期：写独立 plist、加载 launchd、关闭只摘任务保留日志', (t) => {
  const env = makeTempHome(t);
  const lc = fakeLaunchctl();
  const common = { run: lc.run, userHome: env.userHome, kimiHome: env.kimiHome, uid: 501, platform: 'darwin' };

  assert.throws(() => enableSelfhealAgent({ ...common, platform: 'linux', runShPath: env.runShPath, kcmctlPath: env.kcmctlPath }), /仅支持 macOS/);

  const enabled = enableSelfhealAgent({ ...common, runShPath: env.runShPath, kcmctlPath: env.kcmctlPath, reload: 'never' });
  assert.equal(enabled.loaded, true);
  assert.equal(fs.existsSync(enabled.plist), true);
  assert.ok(enabled.plist.startsWith(path.join(env.userHome, 'Library', 'LaunchAgents')));

  let st = getSelfhealStatus({ ...common });
  assert.equal(st.enabled, true);
  assert.equal(st.loaded, true);
  assert.equal(st.reload, 'never');
  assert.equal(st.lastTick, null);

  fs.writeFileSync(path.join(path.dirname(enabled.plist), 'dummy-not-touch'), 'x');
  const disabled = disableSelfhealAgent(common);
  assert.equal(disabled.enabled, false);
  assert.equal(fs.existsSync(disabled.plist), false);
  assert.equal(fs.existsSync(path.join(env.kimiHome, 'kcm', 'selfheal')), true);
  st = getSelfhealStatus({ ...common });
  assert.equal(st.enabled, false);
  assert.equal(st.loaded, false);
});

test('enable 在 bootstrap 失败时回退 launchctl load，并在 run.sh 缺失时报错', (t) => {
  const env = makeTempHome(t);
  const loaded = new Set();
  const run = (cmd, args) => {
    if (args[0] === 'print') {
      const label = String(args[1]).split('/').pop();
      if (!loaded.has(label)) throw new Error('missing');
      return '';
    }
    if (args[0] === 'bootstrap') throw new Error('bootstrap unsupported');
    if (args[0] === 'load') loaded.add(SELFHEAL_LABEL);
    return '';
  };
  const st = enableSelfhealAgent({
    run, userHome: env.userHome, kimiHome: env.kimiHome, uid: 501, platform: 'darwin',
    runShPath: env.runShPath, kcmctlPath: env.kcmctlPath,
  });
  assert.equal(st.loaded, true);
  assert.throws(() => enableSelfhealAgent({ run, userHome: env.userHome, kimiHome: env.kimiHome, runShPath: '/no/such/run.sh', kcmctlPath: env.kcmctlPath, platform: 'darwin' }), /run\.sh/);
});

test('tick 目录锁阻止并发重叠执行，过期锁可接管', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-lock-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'tick.lock');
  assert.equal(acquireTickLock(fs, lock), true);
  assert.equal(acquireTickLock(fs, lock), false);
  const staleTime = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(lock, staleTime, staleTime);
  assert.equal(acquireTickLock(fs, lock, { staleMs: 10 * 60 * 1000 }), true);
  releaseTickLock(fs, lock);
  assert.equal(acquireTickLock(fs, lock), true);
  releaseTickLock(fs, lock);
});

test('修复后的页面重载：前台 Cmd+Shift+R，无权限或后台退化通知，never 与零补回不打扰', () => {
  assert.deepEqual(planSelfhealReload({ reload: 'auto', repairedCount: 0, platform: 'darwin', frontmost: 'Kimi Code' }), { action: 'none', reason: 'nothing-repaired' });
  assert.deepEqual(planSelfhealReload({ reload: 'never', repairedCount: 2, platform: 'darwin', frontmost: 'Kimi Code' }), { action: 'none', reason: 'reload-off' });
  assert.deepEqual(planSelfhealReload({ reload: 'auto', repairedCount: 1, platform: 'linux', frontmost: 'Kimi Code' }), { action: 'none', reason: 'unsupported-platform' });

  const calls = [];
  const keyPlan = planSelfhealReload({ reload: 'auto', repairedCount: 1, platform: 'darwin', frontmost: 'Kimi Code' });
  const keyResult = executeSelfhealReload(keyPlan, { run: (cmd, args) => { calls.push(args[1]); } });
  assert.equal(keyResult, 'reload-inplace');
  assert.ok(calls[0].includes('command down') && calls[0].includes('shift down'));

  const bgPlan = planSelfhealReload({ reload: 'auto', repairedCount: 1, platform: 'darwin', frontmost: '其他应用' });
  const bgResult = executeSelfhealReload(bgPlan, { run: (cmd, args) => { calls.push(args[1]); } });
  assert.equal(bgResult, 'notified');
  assert.ok(calls[calls.length - 1].includes('Cmd+Shift+R'));

  const fallbackCalls = [];
  const fallbackResult = executeSelfhealReload(keyPlan, {
    run: (cmd, args) => {
      fallbackCalls.push(args[1]);
      if (String(args[1]).includes('keystroke')) throw new Error('not allowed assistive access');
    },
  });
  assert.equal(fallbackResult, 'notified');
  assert.equal(fallbackCalls.length, 2);

  const offResult = executeSelfhealReload({ action: 'none' }, { run: () => { throw new Error('should not run'); } });
  assert.equal(offResult, 'not-needed');
});
