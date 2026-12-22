import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { lastLotOqcSql, lotOqcJudgments } from '../../quality/inspection/lot-oqc-judgment';
import { OQC, SHIPMENT_REQUEST_TARGET } from '../../quality/inspection/oqc-lot-result';

/** LOT 자신의 OQC 의뢰가 끝난 상태 — 이 밖이면 판정을 기다린다. */
const CLOSED_REQUEST_STATUSES = ['COMPLETED', 'SKIPPED', 'CANCELLED'];

/**
 * OQC 에 합격한 LOT 만 피킹한다(omf-all-around#518 · 사용자 결정 2026-12-22) — 「자동 의뢰」를 끈 품목도 같다(POP 에서 LOT 을 스캔해 먼저 검사한다).
 * 예외는 검사 불필요 줄과 OQC 생략(그 지시서·품목의 헤더 의뢰가 SKIPPED)뿐이다. 생략이어도 LOT 자신의 OQC 의뢰가 판정을 기다리거나
 * 마지막 판정이 불합격·보류면 막는다 — 지시서를 만든 뒤 생략이 풀린 품목이다.
 * LOT 을 잠그지 않는다 — 같은 순간의 불합격은 출하 완료 관문이 같은 판정으로 다시 막는다.
 */
export async function assertLotOqcBeforePick(
  tx: Prisma.TransactionClient,
  line: { shipment_request_id: bigint; item_id: bigint; shipping_inspection_required: boolean },
  lotId: bigint,
): Promise<void> {
  if (!line.shipping_inspection_required) return;
  const judgment = (await lotOqcJudgments(tx, [lotId])).get(lotId)?.judgmentCode;
  if (judgment === 'ACCEPTED') return;
  const skipped = await tx.inspection_request.count({
    where: {
      inspection_type_code: OQC, target_type_code: SHIPMENT_REQUEST_TARGET, lot_id: null,
      target_id: line.shipment_request_id, item_id: line.item_id, status_code: 'SKIPPED',
    },
  });
  const open = await tx.inspection_request.count({
    where: { inspection_type_code: OQC, target_type_code: 'LOT', lot_id: lotId, status_code: { notIn: CLOSED_REQUEST_STATUSES } },
  });
  if (judgment === undefined && skipped > 0 && open === 0) return;
  throw new ConflictException('user', 'OQC 합격 전인 LOT 은 피킹할 수 없습니다. OQC 판정을 먼저 하세요.', { code: 'LOT_OQC_NOT_PASSED' });
}

/**
 * SQL — PDA 피킹 목록에 보일 줄(별칭 `line` · 지시서 `request`): OQC 전이라 집을 LOT 이 없는 줄을 뺀다(사용자 결정 2026-12-22).
 * 검사 불필요 줄이거나, 이미 피킹한 LOT 이 있거나(교체·빼기·요청서 코드), 줄 창고에 OQC 에 합격한 가용 LOT 이 있어야 한다.
 * OQC 생략 줄은 줄 창고의 가용 LOT 이 «모두» 판정을 기다리거나 불합격·보류일 때만 뺀다(재고가 없으면 보인다).
 * ⚠ 위 관문의 둘째 벌이다 — 고치면 둘을 함께 고친다.
 */
export function lineOqcPickableSql(line: string, request: string): string {
  const availableLot = (condition: string): string => `EXISTS (SELECT 1 FROM inventory.inventory_balance ob
                     JOIN mdm.warehouse ow ON ow.warehouse_id = ob.warehouse_id AND NOT ow.is_defect
                     JOIN trace.lot ot ON ot.lot_id = ob.lot_id AND ot.status_code = 'NORMAL'
                    WHERE ob.item_id = ${line}.item_id AND ob.available_qty > 0 AND ob.inventory_status_code <> 'IN_TRANSIT'
                      AND (ob.warehouse_id = ${line}.warehouse_id
                           OR (${line}.warehouse_id IS NULL AND ob.plant_id = ${request}.fulfillment_plant_id))
                      AND NOT EXISTS (SELECT 1 FROM trace.lot_hold oh WHERE oh.lot_id = ob.lot_id AND oh.released_at IS NULL)
                      AND ${condition})`;
  const last = `(SELECT oj.judgment_code FROM ${lastLotOqcSql('ob.lot_id')} oj)`;
  const blocked = `(coalesce(${last}, 'ACCEPTED') <> 'ACCEPTED' OR EXISTS (SELECT 1 FROM quality.inspection_request ol
                    WHERE ol.inspection_type_code = '${OQC}' AND ol.target_type_code = 'LOT' AND ol.lot_id = ob.lot_id
                      AND ol.status_code NOT IN (${CLOSED_REQUEST_STATUSES.map((status) => `'${status}'`).join(', ')})))`;
  const skipped = `EXISTS (SELECT 1 FROM quality.inspection_request oq
                    WHERE oq.inspection_type_code = '${OQC}' AND oq.target_type_code = '${SHIPMENT_REQUEST_TARGET}' AND oq.lot_id IS NULL
                      AND oq.target_id = ${line}.shipment_request_id AND oq.item_id = ${line}.item_id AND oq.status_code = 'SKIPPED')`;
  return `(NOT ${line}.shipping_inspection_required
        OR EXISTS (SELECT 1 FROM logistics.shipment_request_lot ox
                    WHERE ox.shipment_request_line_id = ${line}.shipment_request_line_id AND ox.status_code IN ('PICKED', 'SHIPPED'))
        OR ${availableLot(`${last} = 'ACCEPTED'`)}
        OR (${skipped} AND (NOT ${availableLot(blocked)} OR ${availableLot(`NOT ${blocked}`)})))`;
}
