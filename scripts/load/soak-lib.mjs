export function nextOffset(maxPlanDate, today) {
  if (!maxPlanDate) return 1;
  return Math.max(1, (Date.parse(maxPlanDate) - Date.parse(today)) / 86_400_000 + 1);
}

export function dayEnv(parent, planOffset) {
  const env = { ...parent, LOAD_PLAN_OFFSET_DAYS: String(planOffset), LOAD_SUMMARY_JSON: '1' };
  delete env.LOAD_DAY_OFFSET;
  return env;
}

export function judgeRounds(records) {
  const rounds = (predicate) => records.filter(predicate).map(({ round }) => round);
  const first = records[0]?.apiRssMb ?? null;
  const last = records.at(-1)?.apiRssMb ?? null;
  const monotonic = records.length > 1 && records.every(({ apiRssMb }, i) =>
    apiRssMb != null && (i === 0 || apiRssMb > records[i - 1].apiRssMb));
  return {
    slowRounds: rounds(({ seconds }) => seconds > records[0].seconds * 1.5),
    errorRounds: rounds(({ exitCode, summary }) =>
      exitCode !== 0 || !summary?.ok || Object.keys(summary.errors).length > 0),
    ledgerRounds: rounds(({ ledgerMismatch }) => ledgerMismatch > 0),
    negativeRounds: rounds(({ negativeBalances }) => negativeBalances > 0),
    memoryGrowth: { first, last, ratio: first > 0 && last != null ? last / first : null, monotonic },
  };
}
