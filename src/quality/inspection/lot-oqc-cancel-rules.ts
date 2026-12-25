import { Prisma } from '@prisma/client';

import { OQC_REMOVAL_SPLIT_SOURCE } from '../../core/lot/lot-source';
import { LOT_EXCHANGE_TRANSACTION } from '../../core/lot';
import { lastLotOqcSql } from './lot-oqc-judgment';

/** 계약 `LotOqcJudgment.cancelBlockedCode` · 취소 409 의 code. */
export type LotOqcCancelBlockedCode =
  | 'ALREADY_CANCELLED' | 'NOT_POP_RESULT' | 'NOT_LAST_JUDGMENT' | 'LOT_SPLIT' | 'REFILL_GIVEN' | 'LOT_ALREADY_PICKED'
  | 'DISPOSITION_STARTED' | 'LOT_STATUS_CHANGED' | 'STOCK_MOVED';

export const LOT_OQC_CANCEL_BLOCKED_MESSAGE: Readonly<Record<LotOqcCancelBlockedCode, string>> = {
  ALREADY_CANCELLED: '이미 취소된 판정입니다.',
  NOT_POP_RESULT: 'POP 에서 저장한 판정만 취소할 수 있습니다.',
  NOT_LAST_JUDGMENT: '이 LOT 은 그 뒤에 다시 판정했습니다. 마지막 판정만 취소할 수 있습니다.',
  LOT_SPLIT: '판정한 뒤에 나눈 LOT 이라 판정을 취소할 수 없습니다.',
  REFILL_GIVEN: '이 LOT 에서 다른 LOT 으로 제품을 채워 줬습니다. 제품을 받은 LOT 의 판정을 먼저 취소하세요.',
  LOT_ALREADY_PICKED: '출하로 피킹된 LOT 이라 판정을 취소할 수 없습니다. 피킹을 먼저 취소하세요.',
  DISPOSITION_STARTED: '불량 처리가 시작된 LOT 이라 판정을 취소할 수 없습니다.',
  LOT_STATUS_CHANGED: '판정한 뒤에 LOT 상태가 바뀌어 판정을 취소할 수 없습니다.',
  STOCK_MOVED: '판정한 뒤에 재고를 옮겼거나 출고 요청이 있어 판정을 취소할 수 없습니다.',
};

type Facts = Record<LotOqcCancelBlockedCode, boolean> & { givenToLotId: bigint | null };

export interface LotOqcCancelBlocked {
  code: LotOqcCancelBlockedCode;
  /** REFILL_GIVEN 일 때 제품을 받은 LOT — 여럿이면 가장 나중 것. */
  givenToLotId: bigint | null;
}

/** 위에서부터 처음 맞는 이유 하나. */
const ORDER: readonly LotOqcCancelBlockedCode[] = [
  'ALREADY_CANCELLED', 'NOT_POP_RESULT', 'NOT_LAST_JUDGMENT', 'LOT_SPLIT', 'REFILL_GIVEN', 'LOT_ALREADY_PICKED',
  'DISPOSITION_STARTED', 'LOT_STATUS_CHANGED', 'STOCK_MOVED',
];

/**
 * 생산 창고 OQC 판정 하나를 취소할 수 없는 이유 — 스캔 조회와 취소가 같은 함수를 쓴다. 취소할 수 있으면 null.
 * 「판정 뒤」는 서버가 적은 생성 시각끼리 견준다 — 검사 시각은 단말 시계다.
 * ⭐ STOCK_MOVED 는 취소하면 LOT 이 합격 · 미검사가 «아닌» 상태로 돌아가거나 불합격 · 보류를 취소할 때만 본다. 처음부터 합격 · 미검사였던
 *    LOT 은 제품 입고도 이동도 막지 않으므로, 합격만 거두면 재고가 어디 있든 어긋나지 않는다.
 * ⭐ LOT 상태는 «취소되지 않은» 마지막 이력이 이 판정의 것이어야 한다 — 뒤 판정을 취소한 뒤 앞 판정도 취소할 수 있게 취소한 판정의 이력은 건너뛴다.
 * ⭐ 불량을 빼거나 채운 판정은 관련 LOT(판정한 LOT · 불량 LOT · 제품을 준 LOT) 가운데 하나라도 움직였으면 막는다(사용자 결정 2026-12-25).
 *    불량 LOT 에는 여러 판정이 뺀 불량이 모인다 — 부적합을 다른 판정이 열었어도 처분 · 특채를 시작했는지만 본다(사용자 결정 2026-12-26).
 *    다만 채우기끼리의 이동(LOT_EXCHANGE)은 세지 않는다 — 한 LOT 이 여러 판정에 제품을 주는 것이 보통이고, 되돌려도 서로 어긋나지 않는다.
 */
export async function lotOqcCancelBlocked(db: Pick<Prisma.TransactionClient, '$queryRaw'>, inspectionResultId: bigint): Promise<LotOqcCancelBlocked | null> {
  const [facts] = await db.$queryRaw<Facts[]>`
    WITH r AS (
      SELECT res.inspection_result_id AS id, res.inspection_request_id, res.inspection_round, res.status_code, res.terminal_id, res.created_at,
             req.lot_id, res.overall_judgment_code <> 'ACCEPTED' OR before.status_code <> 'NORMAL'
               OR COALESCE(prev.overall_judgment_code, inherited.judgment_code, 'ACCEPTED') <> 'ACCEPTED' AS stock_matters
        FROM quality.inspection_result res
        JOIN quality.inspection_request req ON req.inspection_request_id = res.inspection_request_id
        JOIN trace.lot lot ON lot.lot_id = req.lot_id
        LEFT JOIN quality.inspection_result prev ON prev.inspection_result_id = res.previous_result_id
        LEFT JOIN LATERAL ${Prisma.raw(lastLotOqcSql('lot.parent_lot_id'))} inherited ON TRUE
        LEFT JOIN LATERAL (SELECT e.previous_status_code AS status_code FROM trace.lot_status_event e
                            WHERE e.lot_id = req.lot_id AND e.source_document_type_code = 'INSPECTION_RESULT' AND e.source_document_id = res.inspection_result_id
                            ORDER BY e.lot_status_event_id LIMIT 1) before ON TRUE
       WHERE res.inspection_result_id = ${inspectionResultId}
    ), removal AS (
      SELECT m.lot_oqc_removal_id, m.defect_lot_id FROM quality.lot_oqc_removal m JOIN r ON m.inspection_result_id = r.id
    ), donor AS (
      SELECT DISTINCT f.source_lot_id AS lot_id FROM quality.lot_oqc_refill f JOIN removal USING (lot_oqc_removal_id)
    ), related AS (
      SELECT lot_id FROM r UNION SELECT defect_lot_id FROM removal UNION SELECT lot_id FROM donor
    ), given AS (
      SELECT m.lot_id FROM r JOIN quality.lot_oqc_refill f ON f.source_lot_id = r.lot_id JOIN quality.lot_oqc_removal m USING (lot_oqc_removal_id)
        JOIN quality.inspection_result g ON g.inspection_result_id = m.inspection_result_id
       WHERE g.status_code <> 'CANCELLED' AND g.created_at > r.created_at ORDER BY g.inspection_result_id DESC LIMIT 1
    )
    SELECT r.status_code = 'CANCELLED' AS "ALREADY_CANCELLED",
           r.terminal_id IS NULL AS "NOT_POP_RESULT",
           EXISTS (SELECT 1 FROM quality.inspection_result n WHERE n.inspection_request_id = r.inspection_request_id
                      AND n.inspection_round > r.inspection_round AND n.status_code <> 'CANCELLED') AS "NOT_LAST_JUDGMENT",
           EXISTS (SELECT 1 FROM trace.lot_relation sp JOIN trace.lot c ON c.lot_id = sp.target_lot_id
                    WHERE sp.source_lot_id = r.lot_id AND sp.relation_type_code = 'SPLIT' AND c.created_at > r.created_at
                      AND c.source_type_code <> ${OQC_REMOVAL_SPLIT_SOURCE}) AS "LOT_SPLIT",
           EXISTS (SELECT 1 FROM given) AS "REFILL_GIVEN", (SELECT lot_id FROM given) AS "givenToLotId",
           EXISTS (SELECT 1 FROM logistics.shipment_request_lot x WHERE x.lot_id IN (SELECT lot_id FROM related)
                      AND (x.status_code = 'PICKED' OR (x.status_code = 'SHIPPED' AND x.created_at > r.created_at))) AS "LOT_ALREADY_PICKED",
           EXISTS (SELECT 1 FROM quality.nonconformance_lot nl JOIN quality.nonconformance nc ON nc.nonconformance_id = nl.nonconformance_id
                    WHERE nc.status_code <> 'CANCELLED'
                      AND ((nl.lot_id = r.lot_id AND nc.created_at > r.created_at) OR nl.lot_id IN (SELECT defect_lot_id FROM removal))
                      AND ((nl.lot_id = r.lot_id AND nc.inspection_result_id IS DISTINCT FROM r.id) OR nc.status_code <> 'PENDING_DECISION'
                           OR EXISTS (SELECT 1 FROM quality.disposition_decision d WHERE d.nonconformance_id = nc.nonconformance_id)
                           OR EXISTS (SELECT 1 FROM quality.concession k WHERE k.nonconformance_id = nc.nonconformance_id AND k.status_code <> 'REJECTED')))
             OR EXISTS (SELECT 1 FROM quality.defect_record dr WHERE dr.inspection_result_id = r.id
                           AND (EXISTS (SELECT 1 FROM quality.repair_result a WHERE a.defect_record_id = dr.defect_record_id)
                                OR EXISTS (SELECT 1 FROM production.repair_execution b WHERE b.defect_record_id = dr.defect_record_id))) AS "DISPOSITION_STARTED",
           COALESCE((SELECT e.source_document_type_code IS DISTINCT FROM 'INSPECTION_RESULT' OR e.source_document_id IS DISTINCT FROM r.id
                       FROM trace.lot_status_event e
                      WHERE e.lot_id = r.lot_id
                        AND NOT EXISTS (SELECT 1 FROM quality.inspection_result c WHERE e.source_document_type_code = 'INSPECTION_RESULT'
                                           AND c.inspection_result_id = e.source_document_id AND c.status_code = 'CANCELLED')
                      ORDER BY e.lot_status_event_id DESC LIMIT 1), TRUE)
             OR EXISTS (SELECT 1 FROM trace.lot x WHERE (x.lot_id IN (SELECT lot_id FROM donor) AND x.status_code <> 'NORMAL')
                                                     OR (x.lot_id IN (SELECT defect_lot_id FROM removal) AND x.status_code <> 'DEFECTIVE')) AS "LOT_STATUS_CHANGED",
           (r.stock_matters OR EXISTS (SELECT 1 FROM removal)) AND (
             EXISTS (SELECT 1 FROM inventory.inventory_transaction_line t
                       JOIN inventory.inventory_transaction h ON h.inventory_transaction_id = t.inventory_transaction_id AND h.business_date = t.business_date
                      WHERE t.lot_id IN (SELECT lot_id FROM related) AND t.created_at > r.created_at AND h.transaction_type_code <> ${LOT_EXCHANGE_TRANSACTION})
             OR EXISTS (SELECT 1 FROM logistics.goods_issue_line gl JOIN logistics.goods_issue gi ON gi.goods_issue_id = gl.goods_issue_id
                          LEFT JOIN app.approval_request ar ON ar.approval_request_id = gi.approval_request_id
                         WHERE gl.lot_id IN (SELECT lot_id FROM related) AND gi.status_code = 'REGISTERED' AND ar.status_code IS DISTINCT FROM 'REJECTED')) AS "STOCK_MOVED"
      FROM r`;
  const code = ORDER.find((candidate) => facts[candidate]);
  return code === undefined ? null : { code, givenToLotId: code === 'REFILL_GIVEN' ? facts.givenToLotId : null };
}
