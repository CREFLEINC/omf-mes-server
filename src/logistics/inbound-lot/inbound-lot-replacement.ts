import { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

const ZERO = new Prisma.Decimal(0);

/**
 * 이 반품 출고가 나갈 때 P/O 자리를 비웠는가 — `returnedQtyByInboundLot` 이 세는 반품과 같은 조건이다(반품 처분으로 낸 것 · 돌아온
 * 불량이 아님 · 새 흐름 입하 LOT). 비우지 않은 반품(입고 마감 뒤 하자 · 돌아온 불량 · 이전 데이터)은 ERP 가 그 수량을 이미 받은
 * 것으로 안다 — 그 교환품은 P/O 배정 없이 받아 구매입고로 두 번 올라가지 않게 한다.
 */
export const RELEASES_PO = Prisma.sql`(
  gi.source_document_type_code = 'DISPOSITION_DECISION'
  AND EXISTS (SELECT 1 FROM quality.disposition_decision d JOIN quality.nonconformance nc ON nc.nonconformance_id = d.nonconformance_id
               WHERE d.disposition_decision_id = gi.source_document_id AND nc.return_stock_transfer_id IS NULL)
  AND NOT EXISTS (SELECT 1 FROM logistics.goods_issue_line rl JOIN trace.lot rlot ON rlot.lot_id = rl.lot_id
                    LEFT JOIN trace.inbound_lot ril ON ril.inbound_lot_id = rlot.inbound_lot_id
                   WHERE rl.goods_issue_id = gi.goods_issue_id AND ril.erp_send_mode_code IS DISTINCT FROM 'ON_FINALIZE'))`;

export interface ReplacementLink {
  inboundLotId: bigint;
  goodsIssueId: bigint;
  goodsIssueNo: string;
  returnPlanCode: string | null;
  nonconformanceId: bigint | null;
  nonconformanceNo: string | null;
  qty: Prisma.Decimal;
  auto: boolean;
  /** 원래 반품이 P/O 자리를 비우지 않았다 — 이 수량은 P/O 에 배정하지 않는다. */
  withoutPo: boolean;
}

/** 입하 LOT 에 이어진 교환품 표시. */
export async function replacementLinksOf(db: Db, inboundLotIds: readonly bigint[]): Promise<ReplacementLink[]> {
  if (inboundLotIds.length === 0) return [];
  const rows = await db.$queryRaw<{
    inbound_lot_id: bigint; goods_issue_id: bigint; goods_issue_no: string; return_plan_code: string | null; nonconformance_id: bigint | null;
    nonconformance_no: string | null; replaced_qty: Prisma.Decimal; linked_automatically: boolean; without_po: boolean;
  }[]>`
    SELECT r.inbound_lot_id, r.goods_issue_id, gi.goods_issue_no, dd.return_plan_code, dnc.nonconformance_id, dnc.nonconformance_no,
           r.replaced_qty, r.linked_automatically, NOT ${RELEASES_PO} AS without_po
      FROM logistics.inbound_lot_replacement r
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = r.goods_issue_id
      LEFT JOIN quality.disposition_decision dd ON gi.source_document_type_code = 'DISPOSITION_DECISION' AND dd.disposition_decision_id = gi.source_document_id
      LEFT JOIN quality.nonconformance dnc ON dnc.nonconformance_id = dd.nonconformance_id
     WHERE r.inbound_lot_id IN (${Prisma.join(inboundLotIds)})
     ORDER BY r.inbound_lot_replacement_id`;
  return rows.map((row) => ({
    inboundLotId: row.inbound_lot_id, goodsIssueId: row.goods_issue_id, goodsIssueNo: row.goods_issue_no, returnPlanCode: row.return_plan_code,
    nonconformanceId: row.nonconformance_id, nonconformanceNo: row.nonconformance_no, qty: new Prisma.Decimal(row.replaced_qty),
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

/** 같은 공장 · 공급사 · 품목으로 나간 공급사 반품 출고(전기완료) 한 건 — 교환품을 이을 수 있는 상대. */
export interface ReturnCandidate {
  goodsIssueId: bigint;
  goodsIssueNo: string;
  issuedAt: Date;
  replacementExpected: boolean | null;
  returnPlanCode: string | null;
  nonconformanceId: bigint | null;
  nonconformanceNo: string | null;
  returnedQty: Prisma.Decimal;
  /** 이 입하 LOT 에 이어진 수량. */
  thisLotQty: Prisma.Decimal;
  /** 다른 입하 LOT 에 이미 이어진 수량. */
  elsewhereQty: Prisma.Decimal;
  withoutPo: boolean;
}

/**
 * 교환품 표시를 쓰기 전에 그 공장의 공급사 반품 출고를 잠근다 — 취소 실행과 줄을 선다(취소가 먼저면 전기완료가 아니라 후보에서 빠진다).
 * ⛔ P/O 부모를 잠그기 «앞»에 부른다 — 반품 출고 취소가 출고 → 입하 LOT → P/O 순으로 잠근다.
 */
export async function lockReturnIssues(tx: Prisma.TransactionClient, plantId: bigint): Promise<void> {
  await tx.$queryRaw`
    SELECT gi.goods_issue_id FROM logistics.goods_issue gi
     WHERE gi.issue_type_code = 'SUPPLIER_RETURN' AND gi.status_code = 'POSTED'
       AND gi.source_warehouse_id IN (SELECT w.warehouse_id FROM mdm.warehouse w WHERE w.plant_id = ${plantId})
     ORDER BY gi.goods_issue_id FOR UPDATE`;
}

/** 오래된 반품부터. 이 입하 LOT 에서 나간 반품은 후보가 아니다. */
export async function returnCandidatesOf(db: Db, target: ReplacementTarget): Promise<ReturnCandidate[]> {
  const rows = await db.$queryRaw<{
    goods_issue_id: bigint; goods_issue_no: string; issued_at: Date; replacement_expected: boolean | null; return_plan_code: string | null;
    nonconformance_id: bigint | null; nonconformance_no: string | null; returned_qty: Prisma.Decimal; this_qty: Prisma.Decimal;
    elsewhere_qty: Prisma.Decimal; without_po: boolean;
  }[]>`
    SELECT gi.goods_issue_id, gi.goods_issue_no, gi.issued_at, gi.replacement_expected, NOT ${RELEASES_PO} AS without_po,
           dd.return_plan_code, dnc.nonconformance_id, dnc.nonconformance_no, sum(gl.issue_qty) AS returned_qty,
           COALESCE((SELECT sum(r.replaced_qty) FROM logistics.inbound_lot_replacement r
                      WHERE r.goods_issue_id = gi.goods_issue_id AND r.inbound_lot_id = ${target.inbound_lot_id}), 0) AS this_qty,
           COALESCE((SELECT sum(r.replaced_qty) FROM logistics.inbound_lot_replacement r
                       JOIN trace.inbound_lot tl ON tl.inbound_lot_id = r.inbound_lot_id
                      WHERE r.goods_issue_id = gi.goods_issue_id AND tl.item_id = ${target.item_id}
                        AND r.inbound_lot_id <> ${target.inbound_lot_id}), 0) AS elsewhere_qty
      FROM logistics.goods_issue gi
      JOIN mdm.warehouse w ON w.warehouse_id = gi.source_warehouse_id AND w.plant_id = ${target.plant_id}
      JOIN logistics.goods_issue_line gl ON gl.goods_issue_id = gi.goods_issue_id AND gl.item_id = ${target.item_id} AND gl.uom_id = ${target.uom_id}
      JOIN trace.lot l ON l.lot_id = gl.lot_id AND l.inbound_lot_id IS DISTINCT FROM ${target.inbound_lot_id}
      LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = l.inbound_lot_id
      LEFT JOIN quality.disposition_decision dd ON gi.source_document_type_code = 'DISPOSITION_DECISION' AND dd.disposition_decision_id = gi.source_document_id
      LEFT JOIN quality.nonconformance dnc ON dnc.nonconformance_id = dd.nonconformance_id
     WHERE gi.issue_type_code = 'SUPPLIER_RETURN' AND gi.status_code = 'POSTED'
       AND COALESCE(CASE WHEN gi.destination_type_code = 'PARTNER' THEN gi.destination_id END, il.supplier_id) = ${target.supplier_id}
     GROUP BY gi.goods_issue_id, gi.goods_issue_no, gi.issued_at, gi.replacement_expected, gi.source_document_type_code, gi.source_document_id,
              dd.return_plan_code, dnc.nonconformance_id, dnc.nonconformance_no
     ORDER BY gi.issued_at, gi.goods_issue_id`;
  return rows.map((row) => ({
    goodsIssueId: row.goods_issue_id, goodsIssueNo: row.goods_issue_no, issuedAt: row.issued_at, replacementExpected: row.replacement_expected,
    returnPlanCode: row.return_plan_code, nonconformanceId: row.nonconformance_id, nonconformanceNo: row.nonconformance_no,
    returnedQty: new Prisma.Decimal(row.returned_qty), thisLotQty: new Prisma.Decimal(row.this_qty),
    elsewhereQty: new Prisma.Decimal(row.elsewhere_qty), withoutPo: row.without_po,
  }));
}

/**
 * 입하 마감 때 부른다 — 「교환 대기」 반품 출고(`replacement_expected`)를 오래된 것부터 찾아 이 입하 수량만큼 교환품으로 표시한다
 * (사용자 결정 2026-12-25 「지난번 반품의 교환품으로 표기」). 반품보다 많이 온 양은 표시 없이 평소 입하다. 표시가 틀리면 입고 마감
 * 화면에서 사람이 고친다.
 */
export async function linkAwaitingReturns(
  tx: Prisma.TransactionClient, target: ReplacementTarget, receivedQty: Prisma.Decimal, by: bigint | null,
): Promise<ReplacementLink[]> {
  await lockReturnIssues(tx, target.plant_id);
  const links: ReplacementLink[] = [];
  let left = receivedQty;
  for (const row of await returnCandidatesOf(tx, target)) {
    if (row.replacementExpected !== true) continue;
    const qty = Prisma.Decimal.min(left, row.returnedQty.minus(row.elsewhereQty).minus(row.thisLotQty));
    if (qty.lessThanOrEqualTo(0)) continue;
    left = left.minus(qty);
    await tx.inbound_lot_replacement.create({
      data: { inbound_lot_id: target.inbound_lot_id, goods_issue_id: row.goodsIssueId, replaced_qty: qty, linked_automatically: true, created_by: by },
    });
    links.push({
      inboundLotId: target.inbound_lot_id, goodsIssueId: row.goodsIssueId, goodsIssueNo: row.goodsIssueNo, returnPlanCode: row.returnPlanCode,
      nonconformanceId: row.nonconformanceId, nonconformanceNo: row.nonconformanceNo, qty, auto: true, withoutPo: row.withoutPo,
    });
  }
  return links;
}

export function withoutPoQtyOf(links: readonly ReplacementLink[]): Prisma.Decimal {
  return links.reduce((sum, link) => (link.withoutPo ? sum.plus(link.qty) : sum), ZERO);
}
