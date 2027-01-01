import assert from 'node:assert/strict';
import test from 'node:test';
import { completePicking, recordFailure } from './day-errors.mjs';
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

function simulateCompletion(conflicts) {
  const summary = counts();
  const tokens = [];
  const run = () => completePicking('t0', async (token, onConflict) => {
    tokens.push(token);
    if (tokens.length > conflicts) return { json: {} };
    const body = JSON.stringify({ code: 'COMPLETION_CHANGED', preview: { token: 't' + tokens.length } });
    const action = recordFailure(summary, complete, 409, body, onConflict);
    if (!action) throw new Error('완료 실패');
    return action;
  });
  return { run, summary, tokens };
}

test('목록이 연달아 바뀌면 매번 새 토큰으로 최대 다섯 번 다시 완료한다', async () => {
  for (const conflicts of [0, 2, 5]) {
    const { run, summary, tokens } = simulateCompletion(conflicts);
    await run();
    assert.deepEqual(tokens, Array.from({ length: conflicts + 1 }, (_, i) => 't' + i));
    assert.deepEqual(summary, { errors: {}, handled: { skippedPicks: 0, recompleted: conflicts } });
  }
});

test('다섯 번째 재시도에서도 목록이 바뀌면 오류 한 건을 남기고 중단한다', async () => {
  const { run, summary, tokens } = simulateCompletion(6);
  await assert.rejects(run, /완료 실패/);
  assert.deepEqual(tokens, ['t0', 't1', 't2', 't3', 't4', 't5']);
  assert.deepEqual(summary, { errors: { [complete]: 1 }, handled: { skippedPicks: 0, recompleted: 5 } });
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
