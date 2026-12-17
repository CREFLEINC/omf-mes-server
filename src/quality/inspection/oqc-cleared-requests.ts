import { Prisma } from '@prisma/client';

import { lastLotOqcSql } from './lot-oqc-judgment';

/**
 * 생산 창고 OQC 합격만으로 검사할 것이 없어진 출하 OQC 의뢰(사용자 결정 2026-12-16) — 열려 있고, 이 의뢰의 결과가 없고, 그 품목 줄의
 * 피킹이 끝났고, 피킹 LOT 이 모두 미리 합격했다. 대기 목록(`pendingOnly`)이 뺀다.
 * ⛔ 이 의뢰의 결과로 모두 합격한 것은 넣지 않는다 — POP(P-04-06)이 대기 목록의 그 줄로 「판정 완료」 탭을 그린다.
 */
export async function oqcClearedRequestIds(db: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<bigint[]> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT q.inspection_request_id AS id
      FROM quality.inspection_request q
     WHERE q.inspection_type_code = 'OQC' AND q.target_type_code = 'SHIPMENT_REQUEST' AND q.lot_id IS NULL
       AND q.status_code IN ('REQUESTED', 'IN_PROGRESS')
       AND NOT EXISTS (SELECT 1 FROM quality.inspection_result r WHERE r.inspection_request_id = q.inspection_request_id)
       AND EXISTS (SELECT 1 FROM logistics.shipment_request_line l
                     JOIN logistics.shipment_request_lot x ON x.shipment_request_line_id = l.shipment_request_line_id AND x.status_code = 'PICKED'
                    WHERE l.shipment_request_id = q.target_id AND l.item_id = q.item_id)
       AND NOT EXISTS (SELECT 1 FROM logistics.shipment_request_line l
                        WHERE l.shipment_request_id = q.target_id AND l.item_id = q.item_id AND l.allocated_qty > 0
                          AND (SELECT coalesce(sum(res.reserved_qty - res.released_qty), 0)
                                 FROM inventory.inventory_reservation res
                                WHERE res.source_document_type_code = 'SHIPMENT_REQUEST_LINE'
                                  AND res.source_document_id = l.shipment_request_line_id) < l.allocated_qty)
       AND NOT EXISTS (SELECT 1 FROM logistics.shipment_request_line l
                         JOIN logistics.shipment_request_lot x ON x.shipment_request_line_id = l.shipment_request_line_id AND x.status_code = 'PICKED'
                        WHERE l.shipment_request_id = q.target_id AND l.item_id = q.item_id AND l.shipping_inspection_required
                          AND coalesce((SELECT j.judgment_code FROM ${Prisma.raw(lastLotOqcSql('x.lot_id'))} j), 'NONE') <> 'ACCEPTED')`;
  return rows.map((row) => row.id);
}
