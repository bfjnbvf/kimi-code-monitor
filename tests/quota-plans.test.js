import test from 'node:test';
import assert from 'node:assert/strict';
import { monthlyQuota, monthlyTotalQuota, isMonthlyPlan, weeklyQuota } from '../src/quota-plans.js';

const monthTotal = { usedRatio: 0.4988, resetAt: '2026-11-26T00:00:00Z' };
const monthCode = { usedRatio: 0.4046, resetAt: '2026-11-26T00:00:00Z' };

test('新套餐真实形状：monthTotal 优先，缺少周字段时判为月套餐', () => {
  const usages = {
    limit5h: { usedRatio: 0.128, resetAt: '2026-11-06T01:57:26Z' },
    monthTotal,
    monthCode
  };
  assert.deepEqual(monthlyQuota(usages), monthTotal);
  assert.equal(isMonthlyPlan(usages), true);
});

test('缺少 monthTotal 时 monthlyQuota 回退 monthCode（供 HUD 兼容）', () => {
  assert.deepEqual(monthlyQuota({ monthCode }), monthCode);
  assert.equal(isMonthlyPlan({ monthCode }), true);
});

test('旧套餐、月周并存、缺月字段和无效月比例都不会误判成新套餐', () => {
  assert.equal(isMonthlyPlan({ limit5h: {}, limit7d: { usedRatio: 0.2 } }), false);
  assert.equal(isMonthlyPlan({ limit7d: {}, monthTotal }), false);
  assert.equal(isMonthlyPlan({ limit_7d: {}, monthTotal }), false);
  assert.equal(isMonthlyPlan({ usage: {}, monthTotal }), false);
  assert.equal(isMonthlyPlan({ limit5h: {} }), false);
  for (const usedRatio of [undefined, '', 'invalid', -1]) {
    assert.equal(isMonthlyPlan({ monthTotal: { usedRatio } }), false);
  }
});

test('weeklyQuota 兼容 camelCase、snake_case 与旧式 usage，非法值返回 null', () => {
  const resetAt = '2026-11-26T00:00:00Z';
  assert.deepEqual(weeklyQuota({ limit7d: { usedRatio: 0.392, resetAt } }), { usedRatio: 0.392, resetAt });
  assert.deepEqual(weeklyQuota({ limit_7d: { used_ratio: 0.0357, reset_time: resetAt } }), { usedRatio: 0.0357, resetAt });
  assert.deepEqual(weeklyQuota({ usage: { used: 39.2, limit: 100, resetTime: resetAt } }), { usedRatio: 0.392, resetAt });
  assert.equal(weeklyQuota({ limit_7d: { used_ratio: '' } }), null);
  assert.equal(weeklyQuota({}), null);
});

test('weeklyQuota 有月额度时不回退旧式 usage 占位，无月额度才兼容旧 usage', () => {
  const reset_time = '2026-12-30T09:45:43Z';
  const placeholder = { limit: '100', remaining: '100', resetTime: reset_time };
  assert.equal(weeklyQuota({ monthTotal, usage: placeholder }), null);
  assert.equal(weeklyQuota({ limit_month_total: { used_ratio: 0.4924, reset_time }, usage: placeholder }), null);
  assert.deepEqual(weeklyQuota({ limit_7d: { used_ratio: 0.12, reset_time }, limit_month_total: { used_ratio: 0.5, reset_time } }), { usedRatio: 0.12, resetAt: reset_time });
});

test('monthlyTotalQuota 只取月总额（camelCase 或 snake_case），绝不回退到 monthCode', () => {
  const reset_time = '2026-12-30T09:45:43Z';
  const snake = {
    limit_month_total: { used_ratio: 0.6164, reset_time },
    limit_month_code: { used_ratio: 0.5088, reset_time }
  };
  assert.deepEqual(monthlyTotalQuota(snake), { usedRatio: 0.6164, resetAt: reset_time });
  assert.deepEqual(monthlyTotalQuota({ monthTotal }), monthTotal);
  assert.equal(monthlyTotalQuota({ monthCode }), null);
  assert.equal(monthlyTotalQuota({ limit_month_code: { used_ratio: 0.5088 } }), null);
  assert.equal(monthlyTotalQuota({ limit_month_total: { used_ratio: '' } }), null);
  assert.equal(monthlyTotalQuota({ limit_month_total: { used_ratio: -0.1 } }), null);
});
