import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergeCatalogs } from '../skill/scripts/kcmctl.mjs';
import { decideComponents, sha256 } from '../src/component-registry.mjs';
import { visibleInterval, REFRESH } from '../src/refresh.js';
import { normalizeWidgetConfig, decodeSpeed, streamTokensPerSecond } from '../src/metrics.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = name => JSON.parse(fs.readFileSync(path.join(root, 'releases', name)));
test('独立技能描述、六个组件与旧版五项兼容目录', () => {
  const current = mergeCatalogs(read('components.json'), read('skill.json'));
  assert.deepEqual(Object.keys(current.components).sort(), ['cli','panel','pet','preview','search','skill','web']);
  assert.deepEqual(Object.keys(read('registry.json').components).sort(), ['panel','pet','preview','search','skill']);
  const status = decideComponents(current, { components: {} });
  assert.equal(status.web.action, 'download');
  assert.equal(status.cli.local, null);
  const invalid = read('components.json');
  invalid.components.web.installMode = 'managed';
  assert.throws(() => mergeCatalogs(invalid, read('skill.json')), /安装方式/);
});

test('Web 与 CLI 仅保存通过校验的 ZIP，重复下载不覆盖，不登记安装状态', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-manual-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, KIMI_CODE_HOME: path.join(home,'.kimi-code'),
    KCM_REGISTRY_FILE: path.join(root,'releases/components.json'), KCM_PACKAGE_ROOT: root };
  const ctl = (...args) => execFileSync(process.execPath, ['skill/scripts/kcmctl.mjs', ...args], {
    env, cwd: root, encoding: 'utf8', stdio: 'pipe'
  });
  for (const id of ['web','cli']) {
    const first = JSON.parse(ctl('download', id));
    assert.equal(path.dirname(first.file), path.join(home, 'Downloads'));
    assert.equal(sha256(fs.readFileSync(first.file)), read('components.json').components[id].sha256);
    assert.equal(JSON.parse(ctl('download', id)).file, first.file);
    fs.writeFileSync(first.file, 'user data');
    assert.throws(() => ctl('download', id), /EEXIST/);
    assert.equal(fs.readFileSync(first.file, 'utf8'), 'user data');
    for (const action of ['install','update','uninstall']) assert.throws(() => ctl(action,id), /手动安装/);
  }
  assert.equal(fs.existsSync(env.KIMI_CODE_HOME), false);
});

test('v5 仅迁移末尾额度组，保留自定义位置和其他模块的设置', () => {
  const base = normalizeWidgetConfig({ version: 6, modules: {
    speed: { show: 'hidden', span: 2, durationFormat: 'total' },
    pet: { show: 'mini', span: 1, stat: 'output', cacheHint: true },
    quota5h: { show: 'mini', span: 2, pace: false },
    quotaMonth: { show: 'mini', span: 2, resetFormat: 'absolute' }
  }, orderFull: ['cache','output','input','usageChart'] });
  const old = structuredClone(base);
  old.version = 5;
  old.orderMini.splice(-1,0,'quotaWeek');
  old.modules.quotaWeek = { show:'mini', span:1 };
  const next = normalizeWidgetConfig(old);
  base.modules.quota5h.span = base.modules.quotaMonth.span = 1;
  assert.deepEqual(next, base);
  next.modules.quotaMonth.span = 2;
  assert.deepEqual(normalizeWidgetConfig(next), next);
});

test('4.0.2 之后升级保留用户重新设置的两条额度宽度与顺序', () => {
  for (const orderMini of [['pet', 'quota5h', 'quotaMonth'], ['quotaMonth', 'pet', 'quota5h']]) {
    const saved = normalizeWidgetConfig();
    saved.version = 6; // 固定 4.0.2 的布局版本，不能随未来的默认值递增
    saved.orderMini = orderMini;
    saved.modules.quota5h.span = 2;
    saved.modules.quotaMonth.span = 2;
    const next = normalizeWidgetConfig(structuredClone(saved));
    assert.deepEqual(next.orderMini, orderMini);
    assert.equal(next.modules.quota5h.span, 2);
    assert.equal(next.modules.quotaMonth.span, 2);
  }
});

test('生成速度按真实流式时间计算，展示继续取整数', () => {
  assert.equal(streamTokensPerSecond(171, 2500), 68.4);
  assert.equal(decodeSpeed(171, 2500), 68);
  assert.equal(streamTokensPerSecond(10, 49), null);
  assert.equal(streamTokensPerSecond(10, 50), 200);
});

test('隐藏后取消周期任务，恢复时只补一次过期刷新，销毁后无回调', t => {
  const page = new EventTarget();
  const real = globalThis.document;
  globalThis.document = page;
  t.after(() => { if (real) globalThis.document = real; else delete globalThis.document; });
  t.mock.timers.enable({ apis: ['Date','setInterval'], now: 1000 });
  let ticks = 0;
  const cancel = visibleInterval(() => { ticks++; }, REFRESH.slow);
  t.mock.timers.tick(60000);
  assert.equal(ticks,1);
  page.hidden = true;
  page.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(600000);
  assert.equal(ticks,1);
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(ticks,2);
  cancel();
  t.mock.timers.tick(60000);
  assert.equal(ticks,2);
});
