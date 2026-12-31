import test from 'node:test';
import assert from 'node:assert/strict';
import { dayEnv, nextOffset, judgeRounds } from './soak-lib.mjs';

test('내일과 마지막 계획일 다음 날 중 늦은 날을 쓴다', () => {
  assert.equal(nextOffset(null, '2026-12-31'), 1);
  assert.equal(nextOffset('2027-01-05', '2026-12-31'), 6);
  assert.equal(nextOffset('2026-12-01', '2026-12-31'), 1);
});

test('반복 실행은 부모의 업무일 이동을 제거하고 계획일만 옮긴다', () => {
  const parent = { LOAD_DAY_OFFSET: '3', LOAD_PLAN_OFFSET_DAYS: '40', LOAD_WO: '1' };
  const planOffset = nextOffset('2027-01-05', '2026-12-31');
  assert.deepEqual(dayEnv(parent, planOffset), {
    LOAD_PLAN_OFFSET_DAYS: '6', LOAD_WO: '1', LOAD_SUMMARY_JSON: '1',
  });
  assert.equal(parent.LOAD_DAY_OFFSET, '3');
});

const record = (round, apiRssMb) => ({
  round, planOffset: round, seconds: 100, exitCode: 0, summary: { ok: true, errors: {} },
  apiRssMb, ledgerMismatch: 0, negativeBalances: 0,
});

test('1.5배 초과, 처리되지 않은 HTTP 오류, 중단, 장부 차이와 음수를 각각 센다', () => {
  assert.deepEqual(judgeRounds([
    record(1, 100),
    { ...record(2, 120), seconds: 150, summary: { ok: true, errors: { 'POST /a': 1 } }, ledgerMismatch: 1 },
    { ...record(3, 160), seconds: 151, exitCode: 1, summary: null, negativeBalances: 2 },
  ]), {
    slowRounds: [3], errorRounds: [2, 3], ledgerRounds: [2], negativeRounds: [3],
    memoryGrowth: { first: 100, last: 160, ratio: 1.6, monotonic: true },
  });
});

test('메모리가 누락되거나 감소하면 연속 증가로 보지 않는다', () => {
  assert.equal(judgeRounds([record(1, null), record(2, null)]).memoryGrowth.ratio, null);
  for (const middle of [null, 170]) {
    assert.equal(judgeRounds([record(1, 100), record(2, middle), record(3, 160)]).memoryGrowth.monotonic, false);
  }
});
