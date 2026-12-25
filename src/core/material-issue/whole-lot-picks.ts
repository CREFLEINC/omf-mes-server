import { Prisma } from '@prisma/client';

import { pickBalances, type PickMove } from '../inventory-posting/reservation-qty';
import { PICKING_SPLIT_SOURCE } from '../lot/lot-source';
import { PICKING_LINE_ISSUED_SQL } from './issued-out';

const ZERO = new Prisma.Decimal(0);

/**
 * 집은 줄을 되돌린다 — 잔액의 picked 와 줄의 picked 를 `picked_qty` 만큼 내린다(통째 R-5 집기 취소 · R-9 닫힘 · 소포장 빼기 ·
 * 닫힘 때 집힘 풀기 · 사용자 결정 2026-12-21). 통째 집기는 위치마다 집을 수 있는 잔액 행을 모두 집어 줄 하나(합계)로 두므로(정상·검사
 * 대기 두 행일 수 있다) 줄 양을 그 위치의 집은 행들에 걸쳐 id 순으로 되돌린다.
 */
export interface PickedLine {
  picking_line_id: bigint;
  /** 되돌릴 양 — 집었지만 아직 출고되지 않은 양. */
  item_id: bigint;
  lot_id: bigint;
  location_id: bigint;
  picked_qty: Prisma.Decimal;
  warehouse_id: bigint;
}

interface Row {
  legal_entity_id: bigint; business_unit_id: bigint; plant_id: bigint; warehouse_id: bigint; location_id: bigint; item_id: bigint;
  lot_id: bigint; quality_status_code: string; inventory_status_code: string; ownership_type_code: string; owner_partner_id: bigint | null;
  picked_qty: Prisma.Decimal;
}

/**
 * `lenient` — 닫힘(W/O 취소·마감)은 잔액의 집힘이 모자라도 막지 않고 있는 만큼만 푼다. 옛 자료가 어긋나 500 이 되면 현장이 W/O 를
 * 닫을 길이 없다. 줄의 집은 양은 어쨌든 안 나간 양만큼 내린다.
 */
export async function releasePickedLines(
  tx: Prisma.TransactionClient, lines: readonly PickedLine[], options: { lenient?: boolean } = {},
): Promise<void> {
  const picked = lines.filter((line) => line.picked_qty.gt(0));
  if (picked.length === 0) return;
  // 한 문장·id 순으로 잠근다 — 출고·피킹의 잔액 잠금과 같은 순서(balance-lock.ts).
  const keys = picked.map((l) => Prisma.sql`(${l.warehouse_id}::bigint, ${l.location_id}::bigint, ${l.item_id}::bigint, ${l.lot_id}::bigint)`);
  const rows = await tx.$queryRaw<Row[]>`
    SELECT legal_entity_id, business_unit_id, plant_id, warehouse_id, location_id, item_id, lot_id,
           quality_status_code, inventory_status_code, ownership_type_code, owner_partner_id, picked_qty
      FROM inventory.inventory_balance
     WHERE (warehouse_id, location_id, item_id, lot_id) IN (VALUES ${Prisma.join(keys)})
     ORDER BY inventory_balance_id
       FOR UPDATE`;
  const moves: PickMove[] = [];
  const byLine = new Map<bigint, Prisma.Decimal>();
  for (const line of picked) {
    let left = line.picked_qty;
    for (const row of rows) {
      if (left.lte(0)) break;
      if (row.warehouse_id !== line.warehouse_id || row.location_id !== line.location_id || row.item_id !== line.item_id || row.lot_id !== line.lot_id) continue;
      const take = Prisma.Decimal.min(left, new Prisma.Decimal(row.picked_qty));
      if (take.lte(0)) continue;
      row.picked_qty = new Prisma.Decimal(row.picked_qty).minus(take);
      left = left.minus(take);
      moves.push({
        dimension: {
          legalEntityId: row.legal_entity_id, businessUnitId: row.business_unit_id, plantId: row.plant_id, warehouseId: row.warehouse_id,
          locationId: row.location_id, itemId: row.item_id, lotId: row.lot_id, qualityStatusCode: row.quality_status_code,
          inventoryStatusCode: row.inventory_status_code, ownershipTypeCode: row.ownership_type_code, ownerPartnerId: row.owner_partner_id,
        },
        delta: take.negated(),
        inventoryReservationId: null,
        field: 'lotId',
      });
    }
    if (left.gt(0) && options.lenient !== true) throw new Error(`집은 잔액 행을 찾지 못했다: 피킹 줄 ${line.picking_line_id}`);
    byLine.set(line.picking_line_id, (byLine.get(line.picking_line_id) ?? ZERO).plus(line.picked_qty));
  }
  // 되돌릴 것마다 왕복하면 봉지 2,000개 빼기가 문장 6,000개다 — 잔액은 한 문장으로, 피킹 줄은 줄마다 한 번에 내린다.
  await pickBalances(tx, moves);
  for (const [pickingLineId, qty] of byLine) {
    await tx.picking_line.update({
      where: { picking_line_id: pickingLineId },
      data: { picked_qty: { decrement: qty }, version_no: { increment: 1 }, updated_at: new Date() },
    });
  }
}

/**
 * 요청의 열린 지시서에서 집었지만 출고 안 한 양 — LOT·위치마다(닫힘 · 통째 요청 R-9 · I-5 · 사용자 결정 2026-12-21).
 * 피킹 때 나눈 소포장은 소포장 LOT 그대로 풀어 선반 재고로 둔다 — 라벨을 붙인 실물이라 원래 LOT 으로 합치지 않는다.
 * 라인 LOT 몫 = 집은 양 − 나간 양 − 아직 집힌 소포장 − 등록만 된 출고가 가리키는 양. 등록만 된 출고에 든 소포장도 그 출고가 쓴다.
 */
export async function openPickedLines(tx: Prisma.TransactionClient, requestId: bigint): Promise<PickedLine[]> {
  const lines = await tx.$queryRaw<(PickedLine & { open_qty: Prisma.Decimal })[]>`
    SELECT pl.picking_line_id, pl.item_id, pl.lot_id, pl.location_id, po.warehouse_id, pl.picked_qty,
           pl.picked_qty - ${PICKING_LINE_ISSUED_SQL} AS open_qty
      FROM logistics.picking_line pl
      JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
     WHERE po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND po.source_document_id = ${requestId}
       AND po.status_code = 'REGISTERED' AND pl.picked_qty > 0
     ORDER BY pl.picking_line_id`;
  if (lines.length === 0) return [];
  const lineIds = lines.map((line) => line.picking_line_id);
  const [bags, pending] = await Promise.all([
    tx.$queryRaw<{ picking_line_id: bigint; lot_id: bigint; location_id: bigint; picked_qty: Prisma.Decimal }[]>`
      SELECT l.source_id AS picking_line_id, l.lot_id, b.location_id, SUM(b.picked_qty) AS picked_qty
        FROM trace.lot l JOIN inventory.inventory_balance b ON b.lot_id = l.lot_id
       WHERE l.source_type_code = ${PICKING_SPLIT_SOURCE} AND l.source_id = ANY(${lineIds}::bigint[]) AND b.picked_qty > 0
       GROUP BY l.source_id, l.lot_id, b.location_id
       ORDER BY l.lot_id, b.location_id`,
    tx.goods_issue_line.groupBy({
      by: ['picking_line_id', 'lot_id'], where: { picking_line_id: { in: lineIds }, goods_issue: { status_code: 'REGISTERED' } }, _sum: { issue_qty: true },
    }),
  ]);
  const open: PickedLine[] = [];
  for (const line of lines) {
    const own = bags.filter((bag) => bag.picking_line_id === line.picking_line_id);
    const held = new Map(pending.filter((row) => row.picking_line_id === line.picking_line_id).map((row) => [row.lot_id, row._sum.issue_qty ?? ZERO]));
    const bagIds = new Set(own.map((bag) => bag.lot_id));
    let box = new Prisma.Decimal(line.open_qty);
    for (const bag of own) {
      box = box.minus(bag.picked_qty);
      if (!held.has(bag.lot_id)) open.push({ ...line, lot_id: bag.lot_id, location_id: bag.location_id, picked_qty: new Prisma.Decimal(bag.picked_qty) });
    }
    for (const [lotId, qty] of held) if (!bagIds.has(lotId as bigint)) box = box.minus(qty);
    if (box.greaterThan(0)) open.push({ ...line, picked_qty: box });
  }
  return open.map(({ picking_line_id, item_id, lot_id, location_id, picked_qty, warehouse_id }) =>
    ({ picking_line_id, item_id, lot_id, location_id, picked_qty, warehouse_id }));
}
