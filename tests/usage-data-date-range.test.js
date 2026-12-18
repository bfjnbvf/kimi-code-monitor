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

test('listDayKeysBetween：年份 99/100 边界不触发 Date.UTC 映射，输出严格 4 位年份', () => {
  assert.deepEqual(listDayKeysBetween('0099-12-31', '0100-01-02'), [
    '0099-12-31',
    '0100-01-01',
    '0100-01-02'
  ]);
  assert.deepEqual(listDayKeysBetween('0001-01-01', '0001-01-02'), ['0001-01-01', '0001-01-02']);
  // 0004 是闰年、0099 是平年
  assert.deepEqual(listDayKeysBetween('0004-02-28', '0004-03-01'), [
    '0004-02-28',
    '0004-02-29',
    '0004-03-01'
  ]);
  assert.equal(listDayKeysBetween('0099-01-01', '0100-01-01').length, MAX_DAY_RANGE);
  assert.deepEqual(listDayKeysBetween('0099-01-01', '0101-01-01'), []);

  for (const key of listDayKeysBetween('0099-12-30', '0100-01-02')) {
    assert.match(key, /^\d{4}-\d{2}-\d{2}$/);
  }
  const earlyDate = new Date(0);
  earlyDate.setHours(12, 0, 0, 0);
  earlyDate.setFullYear(99, 0, 5);
  assert.equal(usageDayKey(earlyDate), '0099-01-05');

  const series = buildBarSeries({}, '0099-12-31', '0100-01-02');
  assert.deepEqual(series.items.map((item) => item.key), ['0099-12-31', '0100-01-01', '0100-01-02']);
});

test('listDayKeysBetween：跨 99/100 年的超限历史范围同样立即拒绝', () => {
  const startedAt = performance.now();
  assert.deepEqual(listDayKeysBetween('0099-01-01', '1899-12-31'), []);
  assert.deepEqual(listDayKeysBetween('0001-01-01', '0100-01-01'), []);
  assert.ok(performance.now() - startedAt < 100, '超限历史范围应立即被拒绝');
});

test('公历日枚举不受本地时区跳日影响（Pacific/Apia 2011-12-30），热力图日期唯一', () => {
  assert.deepEqual(listDayKeysBetween('2011-12-29', '2011-12-31'), [
    '2011-12-29',
    '2011-12-30',
    '2011-12-31'
  ]);
  assert.deepEqual(listDayKeysBetween('2011-12-30', '2011-12-30'), ['2011-12-30']);

  const apia = buildHeatmapData({
    '2011-12-29': { input: 10, output: 1, cacheRead: 0 },
    '2011-12-30': { input: 20, output: 2, cacheRead: 0 },
    '2011-12-31': { input: 30, output: 3, cacheRead: 0 }
  }, '2011-12-31', 3);
  const apiaCells = apia.weeks.flat();
  assert.deepEqual(apiaCells.map((c) => c.key), ['2011-12-29', '2011-12-30', '2011-12-31']);
  assert.equal(new Set(apiaCells.map((c) => c.key)).size, 3);
  assert.deepEqual(apiaCells.map((c) => c.total), [11, 22, 33]);
  // 2011-12-29（周四）.. 2011-12-31（周六）同属一个周一起头的列
  assert.deepEqual(apia.weeks.map((w) => w.length), [3]);

  const leap = buildHeatmapData({}, '2024-03-01', 3);
  assert.deepEqual(leap.weeks.flat().map((c) => c.key), ['2024-02-28', '2024-02-29', '2024-03-01']);
  assert.deepEqual(leap.weeks.map((w) => w.length), [3]);

  // 跨周日→周一开新列：2011-12-29..2012-01-02（周四..周一）分为 4 + 1 两列
  const acrossWeek = buildHeatmapData({}, '2012-01-02', 5);
  assert.deepEqual(acrossWeek.weeks.map((w) => w.map((c) => c.key)), [
    ['2011-12-29', '2011-12-30', '2011-12-31', '2012-01-01'],
    ['2012-01-02']
  ]);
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
