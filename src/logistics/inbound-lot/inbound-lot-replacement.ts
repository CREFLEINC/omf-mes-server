import { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

const ZERO = new Prisma.Decimal(0);

/**
 * 이 반품 출고가 나갈 때 P/O 자리를 비웠는가 — `returnedQtyByInboundLot` 이 세는 반품과 같은 조건이다(반품 처분으로 낸 것 · 돌아온
 * 불량이 아님 · 새 흐름 입하 LOT). 비우지 않은 반품(입고 마감 뒤 하자 · 돌아온 불량 · 이전 데이터)은 ERP 가 그 수량을 이미 받은
 * 것으로 안다 — 그 교환품은 P/O 배정 없이 받아 구매입고로 두 번 올라가지 않게 한다.
 */
const RELEASES_PO = Prisma.sql`(
  gi.source_document_type_code = 'DISPOSITION_DECISION'
  AND EXISTS (SELECT 1 FROM quality.disposition_decision d JOIN quality.nonconformance nc ON nc.nonconformance_id = d.nonconformance_id
               WHERE d.disposition_decision_id = gi.source_document_id AND nc.return_stock_transfer_id IS NULL)
  AND NOT EXISTS (SELECT 1 FROM logistics.goods_issue_line rl JOIN trace.lot rlot ON rlot.lot_id = rl.lot_id
                    LEFT JOIN trace.inbound_lot ril ON ril.inbound_lot_id = rlot.inbound_lot_id
                   WHERE rl.goods_issue_id = gi.goods_issue_id AND ril.erp_send_mode_code IS DISTINCT FROM 'ON_FINALIZE'))`;

export interface ReplacementLink {
  inboundLotId: bigint;
  goodsIssueId: bigint;
  qty: Prisma.Decimal;
  auto: boolean;
  /** 원래 반품이 P/O 자리를 비우지 않았다 — 이 수량은 P/O 에 배정하지 않는다. */
  withoutPo: boolean;
}

/** 입하 LOT 에 이어진 교환품 표시. */
export async function replacementLinksOf(db: Db, inboundLotIds: readonly bigint[]): Promise<ReplacementLink[]> {
  if (inboundLotIds.length === 0) return [];
  const rows = await db.$queryRaw<{ inbound_lot_id: bigint; goods_issue_id: bigint; replaced_qty: Prisma.Decimal; linked_automatically: boolean; without_po: boolean }[]>`
    SELECT r.inbound_lot_id, r.goods_issue_id, r.replaced_qty, r.linked_automatically, NOT ${RELEASES_PO} AS without_po
      FROM logistics.inbound_lot_replacement r
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = r.goods_issue_id
     WHERE r.inbound_lot_id IN (${Prisma.join(inboundLotIds)})
     ORDER BY r.inbound_lot_replacement_id`;
  return rows.map((row) => ({
    inboundLotId: row.inbound_lot_id, goodsIssueId: row.goods_issue_id, qty: new Prisma.Decimal(row.replaced_qty),
    auto: row.linked_automatically, withoutPo: row.without_po,
  }));
}

/** 입하 LOT 마다 P/O 배정 없이 받는 교환 수량. */
export async function withoutPoQtyByInboundLot(db: Db, inboundLotIds: readonly bigint[]): Promise<Map<bigint, Prisma.Decimal>> {
  const sums = new Map<bigint, Prisma.Decimal>();
  for (const link of await replacementLinksOf(db, inboundLotIds)) {
    if (link.withoutPo) sums.set(link.inboundLotId, (sums.get(link.inboundLotId) ?? ZERO).plus(link.qty));
  }
  return sums;
}

export interface ReplacementTarget {
  inbound_lot_id: bigint;
  plant_id: bigint;
  supplier_id: bigint;
  item_id: bigint;
  uom_id: bigint;
}

/**
 * 입하 마감 때 부른다 — 같은 공장 · 공급사 · 품목으로 나간 「교환 대기」 반품 출고(전기완료 · `replacement_expected`)를 오래된 것부터
 * 찾아 이 입하 수량만큼 교환품으로 표시한다(사용자 결정 2026-12-25 「지난번 반품의 교환품으로 표기」). 반품보다 많이 온 양은 표시 없이
 * 평소 입하다. 표시가 틀리면 입고 마감 화면에서 사람이 고친다.
 * ⛔ P/O 부모를 잠그기 «앞»에 부른다 — 반품 출고 취소가 출고 → 입하 LOT → P/O 순으로 잠근다.
 */
export async function linkAwaitingReturns(
  tx: Prisma.TransactionClient, target: ReplacementTarget, receivedQty: Prisma.Decimal, by: bigint | null,
): Promise<ReplacementLink[]> {
  // 취소 실행과 줄을 선다 — 취소가 먼저면 그 출고는 전기완료가 아니라 아래 조회에 안 잡힌다.
  await tx.$queryRaw`
    SELECT gi.goods_issue_id FROM logistics.goods_issue gi
     WHERE gi.issue_type_code = 'SUPPLIER_RETURN' AND gi.status_code = 'POSTED' AND gi.replacement_expected
       AND gi.source_warehouse_id IN (SELECT w.warehouse_id FROM mdm.warehouse w WHERE w.plant_id = ${target.plant_id})
     ORDER BY gi.goods_issue_id FOR UPDATE`;
  const waiting = await tx.$queryRaw<{ goods_issue_id: bigint; open_qty: Prisma.Decimal; without_po: boolean }[]>`
    SELECT gi.goods_issue_id, NOT ${RELEASES_PO} AS without_po,
           sum(gl.issue_qty) - COALESCE((SELECT sum(r.replaced_qty) FROM logistics.inbound_lot_replacement r
                                           JOIN trace.inbound_lot tl ON tl.inbound_lot_id = r.inbound_lot_id
                                          WHERE r.goods_issue_id = gi.goods_issue_id AND tl.item_id = ${target.item_id}), 0) AS open_qty
      FROM logistics.goods_issue gi
      JOIN mdm.warehouse w ON w.warehouse_id = gi.source_warehouse_id AND w.plant_id = ${target.plant_id}
      JOIN logistics.goods_issue_line gl ON gl.goods_issue_id = gi.goods_issue_id AND gl.item_id = ${target.item_id} AND gl.uom_id = ${target.uom_id}
      JOIN trace.lot l ON l.lot_id = gl.lot_id AND l.inbound_lot_id IS DISTINCT FROM ${target.inbound_lot_id}
      LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = l.inbound_lot_id
     WHERE gi.issue_type_code = 'SUPPLIER_RETURN' AND gi.status_code = 'POSTED' AND gi.replacement_expected
       AND COALESCE(CASE WHEN gi.destination_type_code = 'PARTNER' THEN gi.destination_id END, il.supplier_id) = ${target.supplier_id}
     GROUP BY gi.goods_issue_id, gi.issued_at, gi.source_document_type_code, gi.source_document_id
     ORDER BY gi.issued_at, gi.goods_issue_id`;
  const links: ReplacementLink[] = [];
  let left = receivedQty;
  for (const row of waiting) {
    const qty = Prisma.Decimal.min(left, new Prisma.Decimal(row.open_qty));
    if (qty.lessThanOrEqualTo(0)) continue;
    left = left.minus(qty);
    await tx.inbound_lot_replacement.create({
      data: { inbound_lot_id: target.inbound_lot_id, goods_issue_id: row.goods_issue_id, replaced_qty: qty, linked_automatically: true, created_by: by },
    });
    links.push({ inboundLotId: target.inbound_lot_id, goodsIssueId: row.goods_issue_id, qty, auto: true, withoutPo: row.without_po });
  }
  return links;
}

export function withoutPoQtyOf(links: readonly ReplacementLink[]): Prisma.Decimal {
  return links.reduce((sum, link) => (link.withoutPo ? sum.plus(link.qty) : sum), ZERO);
}
