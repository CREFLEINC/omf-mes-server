import test from 'node:test';
import assert from 'node:assert/strict';
import { shiftDate, shiftInstant, pathTemplate } from './day-dates.mjs';

test('연말과 윤일을 넘어 날짜를 옮기고 시각은 유지한다', () => {
  assert.equal(shiftDate('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftDate('2028-02-28', 1), '2028-02-29');
  assert.equal(shiftDate('2027-01-01', -1), '2026-12-31');
  assert.equal(shiftInstant('2026-12-31T23:30:00.000Z', 2), '2027-01-02T23:30:00.000Z');
});

test('질의를 빼고 숫자 ID만 묶는다', () => {
  assert.equal(pathTemplate('/production/work-orders/123:close?x=1'), '/production/work-orders/:id:close');
  assert.equal(pathTemplate('/v2/123a/4/lines/52:pick-lot'), '/v2/123a/:id/lines/:id:pick-lot');
});
