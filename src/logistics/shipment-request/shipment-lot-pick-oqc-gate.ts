import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { lastLotOqcSql } from '../../quality/inspection/lot-oqc-judgment';
import { OQC, SHIPMENT_REQUEST_TARGET, preAcceptedLots } from '../../quality/inspection/oqc-lot-result';

/**
 * OQC 를 하지 않은 LOT 은 피킹하지 않는다(omf-all-around#518 · 사용자 결정 2026-12-22).
 * 그 지시서·품목에 살아 있는 헤더 OQC 의뢰가 있으면 막지 않는다 — 피킹한 뒤 출하 OQC 로 검사하거나(REQUESTED 등) 생략(SKIPPED)이다.
 * 의뢰가 없으면(생산 LOT OQC 를 받는 품목 · `item_oqc_setting`) 피킹한 뒤에는 판정할 길이 없어 마지막 LOT 판정이 합격이어야 한다.
 * LOT 을 잠그지 않는다 — 같은 순간의 불합격은 출하 완료 관문이 같은 판정으로 다시 막는다.
 */
export async function assertLotOqcBeforePick(
  tx: Prisma.TransactionClient,
  line: { shipment_request_id: bigint; item_id: bigint; shipping_inspection_required: boolean },
  lotId: bigint,
): Promise<void> {
  if (!line.shipping_inspection_required) return;
  const request = await tx.inspection_request.findFirst({
    where: {
      inspection_type_code: OQC, target_type_code: SHIPMENT_REQUEST_TARGET, lot_id: null,
      target_id: line.shipment_request_id, item_id: line.item_id, status_code: { not: 'CANCELLED' },
    },
    select: { inspection_request_id: true },
  });
  if (request !== null || (await preAcceptedLots(tx, [lotId])).has(lotId)) return;
  throw new ConflictException('user', 'OQC 합격 전인 LOT 은 피킹할 수 없습니다. OQC 판정을 먼저 하세요.', { code: 'LOT_OQC_NOT_PASSED' });
}

/**
 * SQL — PDA 피킹 목록에 보일 줄(별칭 `line` · 지시서 `request`): OQC 전이라 집을 LOT 이 없는 줄을 뺀다(사용자 결정 2026-12-22).
 * 위 관문이 막지 않는 줄(검사 불필요 · 헤더 의뢰 있음)이거나, 이미 피킹한 LOT 이 있거나(교체·빼기·요청서 코드), 줄 창고에 OQC 에 합격한
 * 가용 LOT 이 있어야 한다.
 * ⚠ 관문의 둘째 벌이다 — 고치면 둘을 함께 고친다.
 */
export function lineOqcPickableSql(line: string, request: string): string {
  return `(NOT ${line}.shipping_inspection_required
        OR EXISTS (SELECT 1 FROM quality.inspection_request oq
                    WHERE oq.inspection_type_code = '${OQC}' AND oq.target_type_code = '${SHIPMENT_REQUEST_TARGET}' AND oq.lot_id IS NULL
                      AND oq.target_id = ${line}.shipment_request_id AND oq.item_id = ${line}.item_id AND oq.status_code <> 'CANCELLED')
        OR EXISTS (SELECT 1 FROM logistics.shipment_request_lot ox
                    WHERE ox.shipment_request_line_id = ${line}.shipment_request_line_id AND ox.status_code IN ('PICKED', 'SHIPPED'))
        OR EXISTS (SELECT 1 FROM inventory.inventory_balance ob
                     JOIN mdm.warehouse ow ON ow.warehouse_id = ob.warehouse_id AND NOT ow.is_defect
                     JOIN trace.lot ot ON ot.lot_id = ob.lot_id AND ot.status_code = 'NORMAL'
                    WHERE ob.item_id = ${line}.item_id AND ob.available_qty > 0 AND ob.inventory_status_code <> 'IN_TRANSIT'
                      AND (ob.warehouse_id = ${line}.warehouse_id
                           OR (${line}.warehouse_id IS NULL AND ob.plant_id = ${request}.fulfillment_plant_id))
                      AND NOT EXISTS (SELECT 1 FROM trace.lot_hold oh WHERE oh.lot_id = ob.lot_id AND oh.released_at IS NULL)
                      AND (SELECT oj.judgment_code FROM ${lastLotOqcSql('ob.lot_id')} oj) = 'ACCEPTED'))`;
}
