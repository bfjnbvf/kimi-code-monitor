import test from 'node:test';
import assert from 'node:assert/strict';
import { monthlyQuota, monthlyTotalQuota } from '../src/quota-plans.js';

const monthTotal = { usedRatio: 0.4988, resetAt: '2026-11-26T00:00:00Z' };
const monthCode = { usedRatio: 0.4046, resetAt: '2026-11-26T00:00:00Z' };

test('新套餐真实形状：monthTotal 优先，缺少周字段时判为月套餐', () => {
  const usages = {
    limit5h: { usedRatio: 0.128, resetAt: '2026-11-06T01:57:26Z' },
    monthTotal,
    monthCode
  };
  assert.deepEqual(monthlyQuota(usages), monthTotal);
});

test('缺少 monthTotal 时 monthlyQuota 回退 monthCode（供 HUD 兼容）', () => {
  assert.deepEqual(monthlyQuota({ monthCode }), monthCode);
});

test('旧周窗口和 usage 占位不作为月额度', () => {
  assert.equal(monthlyQuota({ limit7d: { usedRatio: 0.8 }, usage: { used: 50, limit: 100 } }), null);
  for (const usedRatio of [undefined, '', 'invalid', -1]) {
    assert.equal(monthlyQuota({ monthTotal: { usedRatio } }), null);
  }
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
