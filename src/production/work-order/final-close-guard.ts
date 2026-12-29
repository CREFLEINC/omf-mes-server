import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';

/** 최종 마감 뒤 막는 쓰기(피처 017 FR-012 · contracts §3). 정정 상신은 실적 정정과 같은 문구다. */
/** 소모 조정(피처 020 FR-025) — 현장 반납은 「반납 처리」, 나머지는 「처리」다(contracts §3). */
export type FinalizedWriteAction = 'INPUT' | 'RESULT' | 'CORRECT' | 'DEFECT' | 'ADJUST' | 'FIELD_RETURN' | 'CANCEL_INPUT' | 'PURGE' | 'CANCEL_PURGE';

export const FINALIZED_MESSAGES: Readonly<Record<FinalizedWriteAction, string>> = {
  INPUT: '자재 사용이 확정된 W/O라 투입할 수 없습니다',
  RESULT: '자재 사용이 확정된 W/O라 실적을 등록할 수 없습니다',
  CORRECT: '자재 사용이 확정된 W/O라 실적을 정정할 수 없습니다',
  DEFECT: '자재 사용이 확정된 W/O라 불량을 등록할 수 없습니다',
  ADJUST: '자재 사용이 확정된 W/O라 처리할 수 없습니다.',
  FIELD_RETURN: '자재 사용이 확정된 W/O라 반납 처리할 수 없습니다.',
  CANCEL_INPUT: '자재 사용이 확정된 W/O라 투입을 취소할 수 없습니다',
  PURGE: '자재 사용이 확정된 W/O라 퍼지를 기록할 수 없습니다.',
  CANCEL_PURGE: '자재 사용이 확정된 W/O라 퍼지를 취소할 수 없습니다.',
};

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * 최종 마감된 W/O 면 400 `STATE_LOCKED`(field=workOrderId). W/O 행을 `FOR SHARE` 로 읽는다 — 최종 마감은 그 행을
 * `FOR UPDATE` 로 잡으므로, 이 쓰기는 최종 마감 «앞»에 들어가 매칭 재료가 되거나 «뒤»에 와서 거절된다(R-3).
 * 이미 `FOR UPDATE` 로 잡은 트랜잭션(실적 등록·정정)에서 불러도 같다. 없는 W/O 는 호출자가 이미 거른다 — 통과시킨다.
 */
export async function assertNotFinalized(tx: Db, workOrderId: bigint, action: FinalizedWriteAction): Promise<void> {
  const rows = await tx.$queryRaw<{ finalized: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = w.work_order_id) AS finalized
      FROM production.work_order w
     WHERE w.work_order_id = ${workOrderId}
       FOR SHARE OF w`;
  if (rows[0]?.finalized === true) throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, FINALIZED_MESSAGES[action]));
}

/** 최종 마감된 W/O 들(배포 전 마감 LEGACY 포함). 잠그지 않는다 — 조회용이다. */
export async function finalizedWorkOrderIds(db: Db, workOrderIds: readonly bigint[]): Promise<Set<bigint>> {
  if (workOrderIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ work_order_id: bigint }[]>`
    SELECT work_order_id FROM production.work_order_final_close WHERE work_order_id = ANY(${[...new Set(workOrderIds)]}::bigint[])`;
  return new Set(rows.map((row) => row.work_order_id));
}
