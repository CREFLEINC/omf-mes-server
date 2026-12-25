import { Prisma } from '@prisma/client';

import { LOT_EXCHANGE_TRANSACTION, OQC_REMOVAL_SPLIT_SOURCE } from '../../core/lot';
import { lockBalancesByLots } from '../../core/inventory-posting/balance-lock';
import { lockDefectPoolWithin } from './lot-oqc-cancel-removal';

/** 불량을 더 담을 수 있는 불량 LOT 과 그 자리. */
export interface OpenDefectPool {
  locationId: bigint;
  lotId: bigint;
  lotNo: string;
  totalQty: Prisma.Decimal;
}

interface PoolKey {
  workOrderId: bigint;
  itemId: bigint;
  uomId: bigint;
}

/**
 * 같은 W/O 의 판정이 뺀 불량을 더 담을 수 있는 불량 LOT — 자리마다 하나, 여럿이면 나중 것(사용자 결정 2026-12-26).
 * 처분·특채를 시작했거나 재고가 움직였거나 출고 요청이 있으면 담지 않는다: 이미 정한 수량이나 옮긴 상자와 어긋난다.
 * ⭐ 부적합은 하나뿐이고 손대지 않은 것이어야 한다 — 재작업하다 전부 못 고친 불량 LOT 은 새 부적합이 처분 대기로 다시 서서, 지금 부적합만 보면 열려 보인다.
 */
export function openDefectPools(db: Pick<Prisma.TransactionClient, '$queryRaw'>, key: PoolKey, locationIds: readonly bigint[]): Promise<OpenDefectPool[]> {
  return db.$queryRaw<OpenDefectPool[]>`
    SELECT DISTINCT ON (m.location_id) m.location_id AS "locationId", l.lot_id AS "lotId", l.lot_no AS "lotNo", l.initial_qty AS "totalQty"
      FROM quality.lot_oqc_removal m
      JOIN quality.inspection_result r ON r.inspection_result_id = m.inspection_result_id AND r.status_code <> 'CANCELLED'
      JOIN trace.lot l ON l.lot_id = m.defect_lot_id
     WHERE m.location_id = ANY(${[...locationIds]}::bigint[])
       AND l.item_id = ${key.itemId} AND l.uom_id = ${key.uomId} AND l.source_type_code = ${OQC_REMOVAL_SPLIT_SOURCE}
       AND l.status_code = 'DEFECTIVE' AND l.lifecycle_status_code IS DISTINCT FROM 'VOIDED'
       AND EXISTS (SELECT 1 FROM quality.nonconformance_lot nl JOIN quality.nonconformance nc ON nc.nonconformance_id = nl.nonconformance_id
                    WHERE nl.lot_id = l.lot_id AND nc.work_order_id = ${key.workOrderId})
       AND NOT EXISTS (SELECT 1 FROM quality.nonconformance_lot nl JOIN quality.nonconformance nc ON nc.nonconformance_id = nl.nonconformance_id
                        WHERE nl.lot_id = l.lot_id
                          AND (nc.status_code <> 'PENDING_DECISION'
                               OR EXISTS (SELECT 1 FROM quality.disposition_decision d WHERE d.nonconformance_id = nc.nonconformance_id)
                               OR EXISTS (SELECT 1 FROM quality.concession k WHERE k.nonconformance_id = nc.nonconformance_id AND k.status_code <> 'REJECTED')))
       AND NOT EXISTS (SELECT 1 FROM inventory.inventory_transaction_line t
                         JOIN inventory.inventory_transaction h ON h.inventory_transaction_id = t.inventory_transaction_id AND h.business_date = t.business_date
                        WHERE t.lot_id = l.lot_id AND h.transaction_type_code <> ${LOT_EXCHANGE_TRANSACTION})
       AND NOT EXISTS (SELECT 1 FROM logistics.goods_issue_line gl JOIN logistics.goods_issue gi ON gi.goods_issue_id = gl.goods_issue_id
                         LEFT JOIN app.approval_request ar ON ar.approval_request_id = gi.approval_request_id
                        WHERE gl.lot_id = l.lot_id AND gi.status_code = 'REGISTERED' AND ar.status_code IS DISTINCT FROM 'REJECTED')
     ORDER BY m.location_id, l.lot_id DESC`;
}

/**
 * 뺀 불량을 담을 열린 불량 LOT 을 잠가 준다 — 없으면 null 이고 호출자가 새로 만든다.
 * W/O 자물쇠가 두 단말이 동시에 새 불량 LOT 을 만드는 것을 막는다. 그 LOT 을 잠근 뒤 다시 본다: 기다리는 사이 처분하거나 옮겼을 수 있다.
 * ⛔ 판정한 LOT 과 제품을 준 LOT 을 잠근 뒤에 부른다.
 */
export async function lockOpenDefectPoolWithin(tx: Prisma.TransactionClient, key: PoolKey, locationId: bigint): Promise<OpenDefectPool | null> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`lot-oqc-defect-pool:${key.workOrderId}`}, 0))::text`;
  const [found] = await openDefectPools(tx, key, [locationId]);
  if (found === undefined) return null;
  await lockDefectPoolWithin(tx, found.lotId);
  await lockBalancesByLots(tx, [found.lotId]);
  const [still] = await openDefectPools(tx, key, [locationId]);
  return still?.lotId === found.lotId ? still : null;
}
