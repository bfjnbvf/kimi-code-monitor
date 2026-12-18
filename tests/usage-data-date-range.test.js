import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildHeatmapData,
  listDayKeysBetween,
  MAX_DAY_RANGE,
  usageDayKey
} from '../src/metrics.js';
import { buildBarSeries, buildShareCardSvg } from '../src/share-card.js';

test('listDayKeysBetween：合法范围含端点，正确处理闰年、月末与跨年', () => {
  assert.deepEqual(listDayKeysBetween('2026-07-30', '2026-07-30'), ['2026-07-30']);
  assert.deepEqual(listDayKeysBetween('2024-02-28', '2024-03-01'), [
    '2024-02-28',
    '2024-02-29',
    '2024-03-01'
  ]);
  assert.deepEqual(listDayKeysBetween('2026-02-28', '2026-03-01'), [
    '2026-02-28',
    '2026-03-01'
  ]);
  assert.deepEqual(listDayKeysBetween('2026-12-31', '2027-01-02'), [
    '2026-12-31',
    '2027-01-01',
    '2027-01-02'
  ]);
});

test('listDayKeysBetween：严格拒绝非 YYYY-MM-DD 补零格式与非字符串输入', () => {
  const invalidKeys = [
    '',
    '   ',
    '2026-7-03',
    '2026-07-3',
    '26-07-03',
    '2026/07/03',
    '20260703',
    '2026-07-03T00:00:00',
    '2026-07-03 ',
    ' 2026-07-03',
    '2026-07-03extra',
    '__proto__',
    'constructor',
    'Not-a-Date',
    null,
    undefined,
    20260703,
    NaN,
    {},
    ['2026-07-03']
  ];
  for (const bad of invalidKeys) {
    assert.deepEqual(listDayKeysBetween(bad, '2026-07-05'), [], `start=${String(bad)}`);
    assert.deepEqual(listDayKeysBetween('2026-07-01', bad), [], `end=${String(bad)}`);
  }
});

test('listDayKeysBetween：拒绝不存在的日历日期（平年闰日、大小月、越界月日、0 年）', () => {
  for (const bad of [
    '2026-02-29',
    '2026-02-30',
    '2026-02-31',
    '2026-04-31',
    '2026-06-31',
    '2026-09-31',
    '2026-11-31',
    '2026-00-01',
    '2026-13-01',
    '2026-01-00',
    '2026-01-32',
    '0000-01-01',
    '0000-12-31'
  ]) {
    assert.deepEqual(listDayKeysBetween(bad, '2027-01-01'), [], `start=${bad}`);
    assert.deepEqual(listDayKeysBetween('2026-01-01', bad), [], `end=${bad}`);
  }
});

test('listDayKeysBetween：start > end 返回空数组', () => {
  assert.deepEqual(listDayKeysBetween('2026-08-01', '2026-07-31'), []);
  assert.deepEqual(listDayKeysBetween('2027-01-01', '2026-12-31'), []);
});

test('listDayKeysBetween：跨度上限 366 天（含端点），超出立即返回空数组', () => {
  const maxKeys = listDayKeysBetween('2024-01-01', '2024-12-31');
  assert.equal(maxKeys.length, MAX_DAY_RANGE);
  assert.equal(maxKeys[0], '2024-01-01');
  assert.equal(maxKeys.at(-1), '2024-12-31');

  assert.deepEqual(listDayKeysBetween('2024-01-01', '2025-01-01'), []);
  assert.equal(listDayKeysBetween('2023-01-01', '2024-01-01').length, MAX_DAY_RANGE);
  assert.deepEqual(listDayKeysBetween('2023-01-01', '2024-01-02'), []);

  // 极端跨度（约 365 万天）必须在常数时间内返回，不逐日推进耗尽内存
  const startedAt = performance.now();
  assert.deepEqual(listDayKeysBetween('0001-01-01', '9999-12-31'), []);
  assert.deepEqual(listDayKeysBetween('1970-01-01', '9999-12-31'), []);
  assert.ok(performance.now() - startedAt < 100, '极端日期范围应立即被拒绝');
});

test('buildHeatmapData：非法 endKey 与 0 / 超大窗口安全收敛', () => {
  assert.deepEqual(buildHeatmapData({}, '2026-02-30', 7), {
    weeks: [],
    maxTotal: 0,
    thresholds: [0, 0, 0, 0]
  });
  assert.deepEqual(buildHeatmapData({}, '__proto__', 7), {
    weeks: [],
    maxTotal: 0,
    thresholds: [0, 0, 0, 0]
  });
  assert.equal(buildHeatmapData({}, '2026-08-03', 0).weeks.length, 0);
  const huge = buildHeatmapData({}, '2026-08-03', 1e9);
  assert.equal(huge.weeks.flat().length, MAX_DAY_RANGE);
});

test('分享卡片：极端或非法日期范围快速产出合法 SVG，不出现 NaN/undefined', () => {
  const daily = {
    '2026-08-20': { input: 1000, output: 100, cacheRead: 500 },
    '__proto__': { input: 999999, output: 999999 }
  };
  for (const [startKey, endKey] of [
    ['0001-01-01', '9999-12-31'],
    ['2026-02-30', '2026-03-05'],
    ['2026-08-22', '2026-08-20'],
    ['__proto__', 'constructor'],
    [null, undefined]
  ]) {
    const series = buildBarSeries(daily, startKey, endKey);
    assert.deepEqual(series.items, []);
    const svg = buildShareCardSvg({ daily, startKey, endKey });
    assert.match(svg, /^<svg/);
    assert.doesNotMatch(svg, /NaN|undefined/);
    assert.match(svg, /0 \/ 0 天/);
  }

  // 正常范围不受原型键干扰
  const todayKey = usageDayKey(new Date('2026-08-20T12:00:00'));
  assert.equal(todayKey, '2026-08-20');
  const normal = buildShareCardSvg({ daily, startKey: '2026-08-20', endKey: '2026-08-20' });
  assert.match(normal, /1 \/ 1 天/);
  assert.match(normal, /1\.1k/);
});
