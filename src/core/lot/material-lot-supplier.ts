import { Prisma } from '@prisma/client';

import { inboundLineLotSql } from './inbound-lot';
import { MATERIAL_LOT_BATCH_SOURCE } from './lot-source';

export interface LotSupplier { id: number; code: string; name: string }

/**
 * 자재 LOT 의 공급사 — 원조 LOT(분할의 뿌리)에서 읽는다. 분할 LOT 은 입하 LOT 칸이 비어 있다(008 FR-003).
 * 원조의 입하 LOT 이 있으면 그 공급사, 없으면(옛 입하) 원조를 등록한 입하 줄의 공급사, 아직 입하 전이면 원조를 만든 발행 묶음의 공급사다.
 * 분할 LOT 라벨 목록(P-01-02)과 라벨 발행 이력(P-06-04)이 같은 값을 쓴다. 찾지 못한 LOT 은 빠진다.
 */
export async function materialLotSuppliers(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotIds: readonly bigint[],
): Promise<Map<bigint, LotSupplier>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ lot_id: bigint; partner_id: bigint; partner_code: string; partner_name: string }[]>`
    WITH RECURSIVE up(lot_id, ancestor_id) AS (
      SELECT l.lot_id, l.lot_id FROM trace.lot l WHERE l.lot_id = ANY(${[...lotIds]}::bigint[])
      UNION
      SELECT up.lot_id, a.parent_lot_id FROM up JOIN trace.lot a ON a.lot_id = up.ancestor_id WHERE a.parent_lot_id IS NOT NULL
    )
    SELECT DISTINCT ON (up.lot_id) up.lot_id, sp.partner_id, sp.partner_code, sp.partner_name
      FROM up
      JOIN trace.lot rt ON rt.lot_id = up.ancestor_id AND rt.parent_lot_id IS NULL
      LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = rt.inbound_lot_id
      LEFT JOIN LATERAL (
        SELECT ir.supplier_id FROM logistics.inbound_receipt_line irl
          JOIN logistics.inbound_receipt ir ON ir.inbound_receipt_id = irl.inbound_receipt_id
         WHERE ${Prisma.raw(inboundLineLotSql('rt', 'irl'))}
         ORDER BY ir.receipt_datetime, irl.inbound_receipt_line_id LIMIT 1
      ) ir ON true
      LEFT JOIN trace.material_lot_batch b ON rt.source_type_code = ${MATERIAL_LOT_BATCH_SOURCE} AND b.material_lot_batch_id = rt.source_id
      JOIN mdm.partner sp ON sp.partner_id = COALESCE(il.supplier_id, ir.supplier_id, b.supplier_id)
     ORDER BY up.lot_id`;
  return new Map(rows.map((row) => [row.lot_id, { id: Number(row.partner_id), code: row.partner_code, name: row.partner_name }]));
}
