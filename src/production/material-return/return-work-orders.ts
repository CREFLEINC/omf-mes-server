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
 *    `issued_at`·`issue_qty` 는 가지게 된 시각·가진 양, 반납 가능 양은 가진 양 − 그 W/O 귀속 반납(최종 마감 W/O 들은 귀속 없음 반납을 순서대로 나눠 진다)이다.
 *    LOT 라인 남은 양으로 줄마다 자르는 상한이라 등록(`holdingCaps`)보다 클 수 있다 — 품목 여지로 자르는 서비스가 이 값을 상한으로만 쓴다.
 */
type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

export interface OpenReturnLot {
  lot_id: bigint; goods_issue_line_id: bigint; work_order_id: bigint; issued_at: Date;
  issue_qty: Prisma.Decimal; returnable: Prisma.Decimal;
  /** LOT 의 자재 품목 — W/O 로 찾기 목록의 「나간 자재」 요약에 쓴다. */
  material_item_id: bigint; material_item_code: string; material_item_name: string;
}

/** 「그 창고에서 나간 LOT 만」 — 넘긴 LOT 도 나온 창고는 귀속 출고의 것 그대로다(사용자 승인 2026-12-26). */
const fromWarehouse = (issueWarehouseId: bigint | undefined): Prisma.Sql =>
  (issueWarehouseId === undefined ? Prisma.sql`true` : Prisma.sql`o.issue_warehouse_id = ${issueWarehouseId}`);

/**
 * 볼 W/O 가 정해져 있으면(`only` — `work_order_id` 를 내는 문장) 그 W/O 가 가질 수 있는 LOT 만 읽는다. 없으면 공장의 출고 LOT 을 전부 읽는다.
 * W/O 가 LOT 을 가지는 길은 출고와 넘겨받기 둘뿐이다. 귀속은 그 LOT 의 «모든» 출고에서 다시 고르므로 넉넉히 골라도 답이 같다.
 */
const lotsHeldBy = (only: Prisma.Sql): Prisma.Sql => Prisma.sql`gil.lot_id = ANY(ARRAY(
      SELECT gil.lot_id FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
       WHERE ${WORK_ORDER_ISSUE_POSTED} AND mir.work_order_id IN (${only})
      UNION
      SELECT t.lot_id FROM production.work_order_close_adjustment t
       WHERE t.kind_code = 'TRANSFER' AND t.cancelled_at IS NULL AND t.to_work_order_id IN (${only})))`;

/** 반납 가능 양 > 0 인 LOT 과 그 귀속 출고 — `where` 는 `o`(이 CTE 의 줄)에 거는 조건, `only` 는 볼 W/O(`lotsHeldBy`). */
function openLotsSql(plantId: bigint | null, where: Prisma.Sql, only?: Prisma.Sql): Prisma.Sql {
  // 그 출고 «등록» 뒤의 살아 있는 넘김(`issueCandidates` 와 같은 조건).
  const transferred = Prisma.sql`t.lot_id = latest.lot_id AND t.kind_code = 'TRANSFER' AND t.cancelled_at IS NULL AND t.created_at > latest.issue_created_at`;
  return Prisma.sql`
    WITH latest AS (
      SELECT DISTINCT ON (gil.lot_id) gil.lot_id, gil.goods_issue_line_id, gil.issue_qty, gi.issued_at, gi.created_at AS issue_created_at, mir.work_order_id, gi.source_warehouse_id AS issue_warehouse_id,
             mi.item_id AS material_item_id, mi.item_code AS material_item_code, mi.item_name AS material_item_name
        FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
        JOIN trace.lot l ON l.lot_id = gil.lot_id
        JOIN mdm.item mi ON mi.item_id = l.item_id
       WHERE ${WORK_ORDER_ISSUE_POSTED}
         AND l.lot_type_code IN ('MATERIAL', 'PRODUCTION') AND l.status_code IN ('NORMAL', 'DEFECTIVE')
         ${plantId === null ? Prisma.empty : Prisma.sql`AND l.plant_id = ${plantId}`}
         ${only === undefined ? Prisma.empty : Prisma.sql`AND ${lotsHeldBy(only)}`}
       ORDER BY gil.lot_id, gi.issued_at DESC, gil.goods_issue_line_id DESC
    ), held AS (
      SELECT latest.lot_id, latest.goods_issue_line_id, latest.issue_qty AS line_qty, h.work_order_id, h.issued_at, h.issue_qty, latest.issue_warehouse_id,
             latest.material_item_id, latest.material_item_code, latest.material_item_name,
             (h.work_order_id = latest.work_order_id) AS issuer,
             EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = h.work_order_id) AS finalized,
             COALESCE((SELECT SUM(r.return_qty) FROM production.material_return_line r
                        WHERE r.goods_issue_line_id = latest.goods_issue_line_id AND r.work_order_id = h.work_order_id), 0) AS own_returned,
             COALESCE((SELECT SUM(r.return_qty) FROM production.material_return_line r
                        WHERE r.goods_issue_line_id = latest.goods_issue_line_id AND r.work_order_id IS NULL), 0) AS unattributed,
             COALESCE((SELECT SUM(r.return_qty) FROM production.material_return_line r
                        WHERE r.goods_issue_line_id = latest.goods_issue_line_id), 0) AS line_returned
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
    ), shared AS (
      -- 귀속 없음 반납(최종 마감 뒤)은 마감 W/O 들이 「가장 늦게 받은 W/O 먼저 · 출고 W/O 마지막」 순서로 나눠 진다(holdingCaps 와 같다).
      SELECT held.*, CASE WHEN finalized THEN GREATEST(issue_qty - own_returned, 0) ELSE 0 END AS absorbable,
             COALESCE(SUM(CASE WHEN finalized THEN GREATEST(issue_qty - own_returned, 0) ELSE 0 END)
               OVER (PARTITION BY lot_id ORDER BY issuer, issued_at DESC, work_order_id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS absorbed_before
        FROM held
    ), open AS (
      SELECT shared.lot_id, shared.goods_issue_line_id, shared.work_order_id, shared.issued_at, shared.issue_qty, shared.issue_warehouse_id,
             shared.material_item_id, shared.material_item_code, shared.material_item_name,
             -- 줄마다 LOT 라인 남은 양으로만 자른다 — 가진 W/O 들의 합을 순서대로 자르는 것(holdingCaps 의 left)은 등록이 한다.
             LEAST(
               shared.issue_qty - shared.own_returned - LEAST(shared.absorbable, GREATEST(shared.unattributed - shared.absorbed_before, 0)),
               shared.line_qty - shared.line_returned
             ) AS returnable
        FROM shared
    )
    SELECT o.* FROM open o WHERE o.returnable > 0 AND ${where}
      ${only === undefined ? Prisma.empty : Prisma.sql`AND o.work_order_id IN (${only})`}`;
}

/** 목록 조건 가운데 W/O 를 먼저 좁힐 수 있는 것 — 없으면 `undefined`. */
export interface ReturnWorkOrderScope { q?: string; issueWarehouseId?: bigint; scope?: 'fieldReturn'; issuedFrom?: string; issuedTo?: string }

function workOrdersOf({ q, scope, issuedFrom, issuedTo }: ReturnWorkOrderScope): Prisma.Sql | undefined {
  const sets: Prisma.Sql[] = [];
  if (q !== undefined && q !== '') {
    sets.push(Prisma.sql`SELECT qw.work_order_id FROM production.work_order qw WHERE qw.work_order_no ILIKE ${`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}`);
  }
  if (scope === 'fieldReturn') {
    sets.push(Prisma.sql`SELECT f.work_order_id FROM production.work_order_close_adjustment f WHERE f.kind_code = 'FIELD_RETURN' AND f.cancelled_at IS NULL`);
  }
  if (issuedFrom !== undefined || issuedTo !== undefined) {
    // 가지게 된 시각은 출고 아니면 넘겨받은 시각이다. 공장 현지 날짜로 자르는 것은 서비스가 하므로 앞뒤로 하루씩 넉넉히 읽는다.
    const within = (at: Prisma.Sql) => Prisma.join([
      ...(issuedFrom === undefined ? [] : [Prisma.sql`${at} >= ${issuedFrom}::date - 1`]),
      ...(issuedTo === undefined ? [] : [Prisma.sql`${at} < ${issuedTo}::date + 2`]),
    ], ' AND ');
    sets.push(Prisma.sql`(SELECT mir.work_order_id FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
       WHERE ${WORK_ORDER_ISSUE_POSTED} AND ${within(Prisma.sql`gi.issued_at`)}
      UNION SELECT t.to_work_order_id FROM production.work_order_close_adjustment t
       WHERE t.kind_code = 'TRANSFER' AND t.cancelled_at IS NULL AND ${within(Prisma.sql`t.created_at`)})`);
  }
  return sets.length === 0 ? undefined : Prisma.join(sets, ' INTERSECT ');
}

export interface WorkOrderRow {
  work_order_id: bigint; work_order_no: string; item_id: bigint; item_code: string; item_name: string;
  process_name: string | null; line_name: string | null;
  process_name_vi: string | null; line_name_vi: string | null;
}

/**
 * §2 — 반납 남은 LOT 이 있는 W/O 후보와 그 LOT 전부, 미발행 LOT. `q` 는 W/O 번호 일부.
 * LOT 상한만 본 후보다 — 실적으로 다 쓴 W/O·LOT 은 서비스가 품목 여지로 한 번 더 거르고, 그 뒤에 줄 세우고 자른다(#489).
 */
export async function returnWorkOrders(
  db: Db, plantId: bigint | null, only: ReturnWorkOrderScope,
): Promise<{ rows: WorkOrderRow[]; lots: OpenReturnLot[]; unprinted: Set<bigint> }> {
  // 현장 반납을 기다리는 LOT 만 볼 때는 그 기록이 있는 LOT 만 읽는다 — 이미 받은 것은 서비스(`fieldReturnPending`)가 뺀다.
  const fieldReturned = only.scope !== 'fieldReturn' ? Prisma.sql`true` : Prisma.sql`EXISTS (SELECT 1 FROM production.work_order_close_adjustment f
      WHERE f.work_order_id = o.work_order_id AND f.lot_id = o.lot_id AND f.kind_code = 'FIELD_RETURN' AND f.cancelled_at IS NULL)`;
  const lots = await db.$queryRaw<OpenReturnLot[]>`${openLotsSql(plantId, Prisma.sql`${fromWarehouse(only.issueWarehouseId)} AND ${fieldReturned}`, workOrdersOf(only))}`;
  const ids = [...new Set(lots.map((lot) => lot.work_order_id))];
  const rows = ids.length === 0 ? [] : await db.$queryRaw<WorkOrderRow[]>`
    SELECT w.work_order_id, w.work_order_no, i.item_id, i.item_code, i.item_name, p.process_name, ln.line_name,
           p.name_vi AS process_name_vi, ln.name_vi AS line_name_vi
      FROM production.work_order w
      JOIN mdm.item i ON i.item_id = w.item_id
      LEFT JOIN planning.routing_operation ro ON ro.routing_operation_id = w.routing_operation_id
      LEFT JOIN mdm.process p ON p.process_id = ro.process_id
      LEFT JOIN mdm.production_line ln ON ln.production_line_id = w.production_line_id
     WHERE w.work_order_id = ANY(${ids}::bigint[])`;
  return { rows, lots, unprinted: await unprintedSplitLotIds(db, lots.map((lot) => lot.lot_id)) };
}

/** §3 — 그 W/O 가 지금 가진(가장 최근 출고 · 넘겼으면 보낸 W/O 와 받은 W/O 모두) 반납 가능 LOT. 미발행 먼저, 그 안에서 출고(넘김) 시각·LOT id 순. */
export async function returnWorkOrderLots(
  db: Db, plantId: bigint | null, workOrderId: bigint, issueWarehouseId?: bigint,
): Promise<{ lots: OpenReturnLot[]; unprinted: Set<bigint> }> {
  const lots = await db.$queryRaw<OpenReturnLot[]>`${openLotsSql(plantId, fromWarehouse(issueWarehouseId), Prisma.sql`${workOrderId}::bigint`)}`;
  const unprinted = await unprintedSplitLotIds(db, lots.map((lot) => lot.lot_id));
  return { lots: unprintedFirst(lots, unprinted), unprinted };
}

/** 미발행 먼저, 그 안에서 출고(넘김) 시각·LOT id 순 — 목록이 싣는 LOT(`withLots`)도 이 순서다. */
export function unprintedFirst(lots: readonly OpenReturnLot[], unprinted: ReadonlySet<bigint>): OpenReturnLot[] {
  const rank = (lot: OpenReturnLot) => (unprinted.has(lot.lot_id) ? 0 : 1);
  return [...lots].sort((a, b) => rank(a) - rank(b) || a.issued_at.getTime() - b.issued_at.getTime() || (a.lot_id < b.lot_id ? -1 : 1));
}
