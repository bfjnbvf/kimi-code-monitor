function parseRatioEntry(raw) {
  const rawRatio = raw?.usedRatio ?? raw?.used_ratio;
  if (rawRatio == null || rawRatio === '') return null;
  const usedRatio = Number(rawRatio);
  if (!Number.isFinite(usedRatio) || usedRatio < 0) return null;
  const resetAt = raw?.resetAt ?? raw?.reset_time ?? raw?.resetTime;
  return {
    usedRatio,
    resetAt: resetAt ?? null
  };
}

export function monthlyQuota(usages) {
  return parseRatioEntry(usages?.monthTotal ?? usages?.limit_month_total)
    ?? parseRatioEntry(usages?.monthCode ?? usages?.limit_month_code);
}

export function monthlyTotalQuota(usages) {
  return parseRatioEntry(usages?.monthTotal ?? usages?.limit_month_total);
}
