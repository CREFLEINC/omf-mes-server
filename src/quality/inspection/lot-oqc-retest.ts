import { Prisma } from '@prisma/client';

import { ERROR_CODE, one } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { LotQualityStatusService } from '../../core/lot';

/** 부적합의 조치 내용 — 처분 판정 줄은 계정만 남길 수 있어(`decided_by`) 단말 작업자의 재검은 여기에 적는다. */
export const RETEST_ACTION = '재작업 창고에서 재작업한 뒤 OQC 재검';

/**
 * 재작업 창고에서 바로 재검할 수 있는 불합격 LOT 의 부적합(omf-all-around#528 · 사용자 결정 2026-12-23). 아니면 null.
 * 재고가 모두 재작업 창고에 있고, 그 LOT 하나의 생산 창고 OQC 부적합이 처분 없이 열려 있어야 한다. 반려되지 않은 출고 요청
 * (폐기 등)이 걸려 있으면 재검하지 않는다 — 합격한 뒤에 폐기된다.
 */
export async function retestableNonconformanceId(db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotId: bigint): Promise<bigint | null> {
  const [row] = await db.$queryRaw<{ nonconformance_id: bigint }[]>`
    SELECT nc.nonconformance_id
      FROM quality.nonconformance_lot nl
      JOIN quality.nonconformance nc ON nc.nonconformance_id = nl.nonconformance_id
      JOIN quality.inspection_request q ON q.inspection_request_id = nc.inspection_request_id
       AND q.inspection_type_code = 'OQC' AND q.target_type_code = 'LOT' AND q.lot_id = nl.lot_id
     WHERE nl.lot_id = ${lotId} AND nc.closed_at IS NULL AND nc.status_code = 'PENDING_DECISION'
       AND NOT EXISTS (SELECT 1 FROM quality.nonconformance_lot o WHERE o.nonconformance_id = nc.nonconformance_id AND o.lot_id <> nl.lot_id)
       AND NOT EXISTS (SELECT 1 FROM quality.nonconformance_lot o JOIN quality.nonconformance onc ON onc.nonconformance_id = o.nonconformance_id
                        WHERE o.lot_id = nl.lot_id AND onc.closed_at IS NULL AND onc.nonconformance_id <> nc.nonconformance_id)
       AND NOT EXISTS (SELECT 1 FROM quality.disposition_decision d WHERE d.nonconformance_id = nc.nonconformance_id)
       AND EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id = nl.lot_id AND b.on_hand_qty > 0)
       AND NOT EXISTS (SELECT 1 FROM inventory.inventory_balance b JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
                        WHERE b.lot_id = nl.lot_id AND b.on_hand_qty > 0
                          AND (w.warehouse_type_code <> 'REWORK' OR w.is_defect OR b.inventory_status_code = 'IN_TRANSIT'))
       AND NOT EXISTS (SELECT 1 FROM logistics.goods_issue_line gl JOIN logistics.goods_issue gi ON gi.goods_issue_id = gl.goods_issue_id
                         LEFT JOIN app.approval_request ar ON ar.approval_request_id = gi.approval_request_id
                        WHERE gl.lot_id = nl.lot_id AND gi.status_code = 'REGISTERED' AND ar.status_code IS DISTINCT FROM 'REJECTED')`;
  return row?.nonconformance_id ?? null;
}

/**
 * 재검 저장과 같은 트랜잭션에서 이전 부적합을 재작업으로 종결하고 LOT 을 검사 대기로 되돌린다 — 그래야 이번 판정이 LOT 을
 * 정상·불량으로 옮기고, 다시 불합격이면 새 부적합이 선다. LOT 행은 부르는 쪽이 이미 잠갔다.
 */
export async function closeForRetestWithin(
  tx: Prisma.TransactionClient,
  deps: { states: DocumentStateService; lots: LotQualityStatusService },
  input: { nonconformanceId: bigint; lotId: bigint; resultId: bigint; actor: { workerId: bigint; appUserId?: number }; at: Date },
): Promise<void> {
  const [locked] = await tx.$queryRaw<{ status_code: string }[]>`
    SELECT status_code FROM quality.nonconformance WHERE nonconformance_id = ${input.nonconformanceId} FOR UPDATE`;
  const { to } = deps.states.assertTransition('quality.nonconformance.status_code', 'nonconformance-decide', locked.status_code);
  const by = input.actor.appUserId === undefined ? null : BigInt(input.actor.appUserId);
  await tx.nonconformance.update({
    where: { nonconformance_id: input.nonconformanceId },
    data: {
      status_code: to, closed_at: input.at, action_description: RETEST_ACTION, action_completed_at: input.at,
      updated_by: by, updated_at: input.at, version_no: { increment: 1 },
    },
  });
  const { movedLotIds } = await deps.lots.moveWithin(tx, [input.lotId], 'disposition-rework', {
    ...(by === null ? { changedWorkerId: input.actor.workerId } : { changedBy: by }),
    changedAt: input.at, sourceDocumentTypeCode: 'INSPECTION_RESULT', sourceDocumentId: input.resultId, reason: RETEST_ACTION,
  });
  if (movedLotIds.length === 0) {
    throw one({ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '지금 LOT 상태에서는 재검할 수 없습니다.' });
  }
}
