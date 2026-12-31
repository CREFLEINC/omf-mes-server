import assert from 'node:assert/strict';
import test from 'node:test';
import { recordFailure } from './day-errors.mjs';
import { judgeRounds } from './soak-lib.mjs';

const counts = () => ({ errors: {}, handled: { skippedPicks: 0, recompleted: 0 } });
const pick = 'POST /logistics/picking-orders/:id:pick-lot';
const complete = 'POST /logistics/picking-orders/:id:complete';
const changed = JSON.stringify({ code: 'COMPLETION_CHANGED', preview: { token: 'next' } });

test('피킹 409는 건너뛰고 회차 오류에서 제외한다', () => {
  const summary = counts();
  recordFailure(summary, pick, 409, '충돌', 'skipPick');
  assert.deepEqual(summary, { errors: {}, handled: { skippedPicks: 1, recompleted: 0 } });
  assert.deepEqual(judgeRounds([{ round: 1, exitCode: 0, summary: { ...summary, ok: true } }]).errorRounds, []);
});

test('목록 변경 409는 최초 완료 때만 받아 넘기고 재시도 실패는 기록한다', () => {
  const summary = counts();
  const action = recordFailure(summary, complete, 409, changed, 'retryComplete');
  assert.equal(action.preview.token, 'next');
  assert.deepEqual(summary, { errors: {}, handled: { skippedPicks: 0, recompleted: 1 } });
  recordFailure(summary, complete, 409, changed);
  assert.deepEqual(summary, { errors: { [complete]: 1 }, handled: { skippedPicks: 0, recompleted: 1 } });
});

test('다른 완료 코드, 다른 상태, 처리 대상 밖의 409는 오류로 남긴다', () => {
  for (const args of [
    [complete, 409, '{"code":"OTHER"}', 'retryComplete'],
    [complete, 409, '잘못된 응답', 'retryComplete'],
    [complete, 400, changed, 'retryComplete'],
    [pick, 500, '', 'skipPick'],
    ['POST /trace/lots/:id:complete', 409, changed],
  ]) {
    const summary = counts();
    recordFailure(summary, ...args);
    assert.deepEqual(summary, { errors: { [args[0]]: 1 }, handled: { skippedPicks: 0, recompleted: 0 } });
  }
});
