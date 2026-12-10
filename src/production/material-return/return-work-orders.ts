import { Prisma } from '@prisma/client';

import { ISSUE_REQUEST_PATH, WORK_ORDER_ISSUE_POSTED } from '../../core/material-issue/work-order-issues';
import { unprintedSplitLotIds } from '../../logistics/split-material-lot/split-material-lot-query.service';

/**
 * 「W/O 로 찾기」(피처 019 FR-014·015 · 계약 §2·§3) — 반납 가능 양이 남은 LOT 을 W/O 별로 낸다.
 *
 * ⭐ LOT 하나의 판정(`return-attribution.ts` `latestWorkOrderIssues` · `return-lots.ts`)과 «같은 규칙»을 공장 전체에 SQL 로 건다:
 *    W/O 경로(출고 요청 WORK_ORDER) · 전기·취소 안 됨 · 출고 시각, 같으면 라인 id 가 가장 늦은 라인이 그 LOT 의 귀속 출고이고,
 *    반납 대상은 정상·불량 자재 LOT 이다. 한쪽을 바꾸면 다른 쪽도 바꾼다 — e2e 가 LOT 조회와 목록이 같은 W/O·양을 내는지 본다.
 *    그 출고 뒤에 넘긴 LOT 은 보낸 W/O 와 받은 W/O 가 함께 가진다(#489 · `holdingsOf` 와 같은 뜻) — 가진 W/O 마다 줄이 서고,
 *    `issued_at`·`issue_qty` 는 가지게 된 시각·가진 양, 반납 가능 양은 가진 양 − 그 W/O 귀속 반납(최종 마감 W/O 는 귀속 없음 반납도)이다.
 */
type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

export interface OpenReturnLot {
  lot_id: bigint; goods_issue_line_id: bigint; work_order_id: bigint; issued_at: Date;
  issue_qty: Prisma.Decimal; returnable: Prisma.Decimal;
  /** LOT 의 자재 품목 — W/O 로 찾기 목록의 「나간 자재」 요약에 쓴다. */
  material_item_id: bigint; material_item_code: string; material_item_name: string;
}

/** 반납 가능 양 > 0 인 LOT 과 그 귀속 출고 — `where` 는 `o`(이 CTE 의 줄)에 거는 조건. */
function openLotsSql(plantId: bigint | null, where: Prisma.Sql): Prisma.Sql {
  // 그 출고 «등록» 뒤의 살아 있는 넘김(`issueCandidates` 와 같은 조건).
  const transferred = Prisma.sql`t.lot_id = latest.lot_id AND t.kind_code = 'TRANSFER' AND t.cancelled_at IS NULL AND t.created_at > latest.issue_created_at`;
  return Prisma.sql`
    WITH latest AS (
      SELECT DISTINCT ON (gil.lot_id) gil.lot_id, gil.goods_issue_line_id, gil.issue_qty, gi.issued_at, gi.created_at AS issue_created_at, mir.work_order_id,
             mi.item_id AS material_item_id, mi.item_code AS material_item_code, mi.item_name AS material_item_name
        FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
        JOIN trace.lot l ON l.lot_id = gil.lot_id
        JOIN mdm.item mi ON mi.item_id = l.item_id
       WHERE ${WORK_ORDER_ISSUE_POSTED}
         AND l.lot_type_code = 'MATERIAL' AND l.status_code IN ('NORMAL', 'DEFECTIVE')
         ${plantId === null ? Prisma.empty : Prisma.sql`AND l.plant_id = ${plantId}`}
       ORDER BY gil.lot_id, gi.issued_at DESC, gil.goods_issue_line_id DESC
    ), held AS (
      SELECT latest.lot_id, latest.goods_issue_line_id, latest.issue_qty AS line_qty, h.work_order_id, h.issued_at, h.issue_qty,
             latest.material_item_id, latest.material_item_code, latest.material_item_name
        FROM latest
        CROSS JOIN LATERAL (
          SELECT x.work_order_id, MAX(x.at) AS issued_at, SUM(x.qty) AS issue_qty FROM (
            SELECT latest.work_order_id, latest.issued_at AS at, latest.issue_qty AS qty
            UNION ALL
            SELECT t.to_work_order_id, t.created_at, t.qty FROM production.work_order_close_adjustment t WHERE ${transferred}
            UNION ALL
            SELECT t.work_order_id, NULL, -t.qty FROM production.work_order_close_adjustment t WHERE ${transferred}
          ) x GROUP BY x.work_order_id
        ) h
       WHERE h.issue_qty > 0
    ), open AS (
      SELECT held.lot_id, held.goods_issue_line_id, held.work_order_id, held.issued_at, held.issue_qty,
             held.material_item_id, held.material_item_code, held.material_item_name,
             LEAST(
               held.issue_qty - COALESCE((SELECT SUM(r.return_qty) FROM production.material_return_line r
                 WHERE r.goods_issue_line_id = held.goods_issue_line_id
                   AND (r.work_order_id = held.work_order_id
                        OR (r.work_order_id IS NULL AND EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = held.work_order_id)))), 0),
               held.line_qty - COALESCE((SELECT SUM(r.return_qty) FROM production.material_return_line r WHERE r.goods_issue_line_id = held.goods_issue_line_id), 0)
             ) AS returnable
        FROM held
    )
    SELECT o.* FROM open o WHERE o.returnable > 0 AND ${where}`;
}

export interface WorkOrderRow {
  work_order_id: bigint; work_order_no: string; item_id: bigint; item_code: string; item_name: string;
  process_name: string | null; line_name: string | null; last_issued_at: Date; lot_count: bigint; total: bigint;
  process_name_vi: string | null; line_name_vi: string | null;
  /** 나간 자재 요약 — 가장 최근 출고 LOT 의 자재 품목(출고 시각이 같으면 품목 코드 오름차순 첫 품목)과 서로 다른 자재 품목 수. */
  material_item_id: bigint; material_item_code: string; material_item_name: string; material_item_count: bigint;
}

/**
 * §2 — 반납 남은 LOT 이 있는 W/O, 최근 출고 순(같으면 W/O id 역순). `q` 는 W/O 번호 일부.
 * LOT 상한만 본 후보다 — 실적으로 다 쓴 W/O 는 서비스가 품목 여지로 한 번 더 거른다(#489). `page` 가 null 이면 전부.
 */
export async function returnWorkOrders(
  db: Db, plantId: bigint | null, q: string | undefined, page: { skip: number; take: number } | null,
): Promise<{ rows: WorkOrderRow[]; unprinted: Map<bigint, number> }> {
  const rows = await db.$queryRaw<WorkOrderRow[]>`
    WITH o AS (${openLotsSql(plantId, Prisma.sql`true`)}),
         wo AS (SELECT work_order_id, MAX(issued_at) AS last_issued_at, COUNT(*) AS lot_count,
                       COUNT(DISTINCT material_item_id) AS material_item_count
                  FROM o GROUP BY work_order_id),
         -- 다 반납한 LOT 은 o 에 없다 ⇒ 대표 품목·품목 수에서 저절로 빠진다(2026-11-28 사용자 결정).
         top AS (SELECT DISTINCT ON (work_order_id) work_order_id, material_item_id, material_item_code, material_item_name
                   FROM o ORDER BY work_order_id, issued_at DESC, material_item_code ASC)
    SELECT wo.work_order_id, w.work_order_no, i.item_id, i.item_code, i.item_name, p.process_name, ln.line_name,
           p.name_vi AS process_name_vi, ln.name_vi AS line_name_vi,
           wo.last_issued_at, wo.lot_count, COUNT(*) OVER () AS total,
           top.material_item_id, top.material_item_code, top.material_item_name, wo.material_item_count
      FROM wo
      JOIN top ON top.work_order_id = wo.work_order_id
      JOIN production.work_order w ON w.work_order_id = wo.work_order_id
      JOIN mdm.item i ON i.item_id = w.item_id
      LEFT JOIN planning.routing_operation ro ON ro.routing_operation_id = w.routing_operation_id
      LEFT JOIN mdm.process p ON p.process_id = ro.process_id
      LEFT JOIN mdm.production_line ln ON ln.production_line_id = w.production_line_id
     WHERE ${q === undefined || q === '' ? Prisma.sql`true` : Prisma.sql`w.work_order_no ILIKE ${`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}`}
     ORDER BY wo.last_issued_at DESC, wo.work_order_id DESC
     ${page === null ? Prisma.empty : Prisma.sql`LIMIT ${page.take} OFFSET ${page.skip}`}`;
  const ids = rows.map((row) => row.work_order_id);
  const lots = ids.length === 0 ? [] : await db.$queryRaw<OpenReturnLot[]>`${openLotsSql(plantId, Prisma.sql`o.work_order_id = ANY(${ids}::bigint[])`)}`;
  const unprintedLots = await unprintedSplitLotIds(db, lots.map((lot) => lot.lot_id));
  const unprinted = new Map<bigint, number>();
  for (const lot of lots.filter((row) => unprintedLots.has(row.lot_id))) unprinted.set(lot.work_order_id, (unprinted.get(lot.work_order_id) ?? 0) + 1);
  return { rows, unprinted };
}

/** §3 — 그 W/O 가 지금 가진(가장 최근 출고 · 넘겼으면 보낸 W/O 와 받은 W/O 모두) 반납 가능 LOT. 미발행 먼저, 그 안에서 출고(넘김) 시각·LOT id 순. */
export async function returnWorkOrderLots(db: Db, plantId: bigint | null, workOrderId: bigint): Promise<{ lots: OpenReturnLot[]; unprinted: Set<bigint> }> {
  const lots = await db.$queryRaw<OpenReturnLot[]>`${openLotsSql(plantId, Prisma.sql`o.work_order_id = ${workOrderId}`)}`;
  const unprinted = await unprintedSplitLotIds(db, lots.map((lot) => lot.lot_id));
  const rank = (lot: OpenReturnLot) => (unprinted.has(lot.lot_id) ? 0 : 1);
  lots.sort((a, b) => rank(a) - rank(b) || a.issued_at.getTime() - b.issued_at.getTime() || (a.lot_id < b.lot_id ? -1 : 1));
  return { lots, unprinted };
}
