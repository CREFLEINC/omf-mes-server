import { Prisma } from '@prisma/client';

import type { ReconcileBlocker } from '../../core/lot';
import { attemptOfError, reasonCodesOf } from './auto-finalize-attempt';
import { assertNoOpenSession } from './work-order-close.service';
import { finalCloseBlocked } from './work-order-finalize.service';

const D = (value: number) => new Prisma.Decimal(value);

describe('자동 최종 마감이 안 된 이유 (사용자 결정 2026-12-22)', () => {
  it('자재 불일치를 품목 판정으로 남음·모자람·환산 불가로 나눈다 — 막힘 순서 · 겹치면 하나', () => {
    const blockers: ReconcileBlocker[] = [
      { code: 'ISSUE_CANCEL_PENDING', lotNos: ['L0'] },
      { code: 'CONSUMPTION_MISMATCH', items: [
        { itemId: 1n, diffQty: D(30), judgement: 'SURPLUS' }, { itemId: 2n, diffQty: D(-50), judgement: 'SHORTAGE' },
        { itemId: 3n, diffQty: null, judgement: 'UOM_UNCONVERTIBLE' }, { itemId: 4n, diffQty: D(5), judgement: 'SURPLUS' },
      ] },
      { code: 'INPUT_UNCONFIRMED', lotNos: ['L1'] },
    ];
    expect(reasonCodesOf(blockers)).toEqual(['ISSUE_CANCEL_PENDING', 'CONSUMPTION_SURPLUS', 'CONSUMPTION_SHORTAGE', 'UOM_UNCONVERTIBLE', 'INPUT_UNCONFIRMED']);
  });

  it('최종 마감 막힘(409) → BLOCKED 와 이유 코드 — 오류 문구는 남기지 않는다', () => {
    const error = finalCloseBlocked([
      { code: 'CONSUMPTION_MISMATCH', items: [{ itemId: 1n, diffQty: D(30), judgement: 'SURPLUS' }] },
      { code: 'RETURN_NOT_RECEIVED', lotNos: ['L2'] },
      { code: 'WIP_INPUT_SHORTAGE', producedQty: D(100), wipInputQty: D(90), shortageQty: D(10), unconvertible: false },
    ]);
    expect(attemptOfError(error)).toEqual({
      resultCode: 'BLOCKED', reasonCodes: ['CONSUMPTION_SURPLUS', 'RETURN_NOT_RECEIVED', 'WIP_INPUT_SHORTAGE'], errorMessage: null,
    });
  });

  it('열린 작업 세션 → BLOCKED · OPEN_SESSION', async () => {
    const tx = { work_session: { findMany: jest.fn().mockResolvedValue([{
      work_session_id: 1n, terminal_id: 2n, terminal: { terminal_code: 'INJ-28' }, work_session_worker: [],
      started_at: new Date('2026-12-21T01:00:00.000Z'), status_code: 'RUNNING',
    }]) } };
    const error = await assertNoOpenSession(tx as never, 11).catch((caught: unknown) => caught);
    expect(attemptOfError(error)).toEqual({ resultCode: 'BLOCKED', reasonCodes: ['OPEN_SESSION'], errorMessage: null });
  });

  it('그 밖의 예외 → ERROR · 문구는 500자까지', () => {
    expect(attemptOfError(new Error('x'.repeat(600)))).toEqual({ resultCode: 'ERROR', reasonCodes: [], errorMessage: 'x'.repeat(500) });
  });
});
