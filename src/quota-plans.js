import { quotaPercentage } from './metrics.js';

function parseRatioEntry(raw) {
  const rawRatio = raw?.usedRatio ?? raw?.used_ratio;
  if (rawRatio == null || rawRatio === '') return null;
  const usedRatio = Number(rawRatio);
  if (!Number.isFinite(usedRatio) || usedRatio < 0) return null;
  const resetAt = raw?.resetAt ?? raw?.reset_time;
  return {
    usedRatio,
    resetAt: typeof resetAt === 'string' ? resetAt : null
  };
}

export function monthlyQuota(usages) {
  return parseRatioEntry(usages?.monthTotal ?? usages?.limit_month_total)
    ?? parseRatioEntry(usages?.monthCode ?? usages?.limit_month_code);
}

export function monthlyTotalQuota(usages) {
  return parseRatioEntry(usages?.monthTotal ?? usages?.limit_month_total);
}

export function hasWeekQuota(usages) {
  return Boolean(usages?.limit7d || usages?.limit_7d || usages?.limitWeek || usages?.week || usages?.usage);
}

export function isMonthlyPlan(usages) {
  return Boolean(monthlyQuota(usages) && !hasWeekQuota(usages));
}

export function weeklyQuota(usages) {
  for (const raw of [usages?.limit7d, usages?.limit_7d, usages?.limitWeek, usages?.week]) {
    const entry = parseRatioEntry(raw);
    if (entry) return entry;
  }
  if (monthlyQuota(usages)) return null;
  const legacy = usages?.usage;
  const percentage = quotaPercentage(legacy);
  if (percentage == null) return null;
  return {
    usedRatio: percentage / 100,
    resetAt: typeof legacy?.resetTime === 'string' ? legacy.resetTime : null
  };
}
