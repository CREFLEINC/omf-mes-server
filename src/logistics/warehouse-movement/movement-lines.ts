import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';

/** 창고 간 수불 조건 — 공장 · 보낸 업무일 기간 · 창고. 품목은 부르는 쪽이 거른다. */
export interface MovementRange {
  plantId: number;
  dateFrom: string;
  dateTo: string;
  materialWarehouseId?: number;
  productionWarehouseId?: number;
}

const MAX_DAYS = 92;

export function assertMovementRange(query: MovementRange): void {
  const span = (Date.parse(`${query.dateTo}T00:00:00Z`) - Date.parse(`${query.dateFrom}T00:00:00Z`)) / 86_400_000;
  if (span < 0 || span >= MAX_DAYS) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [
      field('dateTo', ERROR_CODE.RANGE, `기간은 시작일보다 뒤여야 하고 ${MAX_DAYS}일을 넘을 수 없습니다.`),
    ]);
  }
}

/** 공장 현지 오늘 · 주간 근무일 — 지연을 센다. */
export async function movementCalendar(prisma: PrismaService, plantId: number): Promise<{ today: string; days: 5 | 6 }> {
  const plant = await prisma.plant.findUnique({ where: { plant_id: plantId }, select: { timezone_code: true } });
  if (plant === null) throw new ContractException(HttpStatus.BAD_REQUEST, [field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.')]);
  const today = localDate(new Date(), plant.timezone_code);
  return { today, days: await weeklyWorkingDays(prisma, BigInt(plantId), today) };
}

/**
 * 창고 간 수불의 전표 줄(B1 · 사용자 결정 2026-12-20 · 2026-12-21) — 자재 → 생산 보충 출고 · 재고 이동(ISSUE)과 생산 → 자재 재고 이동(반납 · RETURN).
 * 남은 양 = 보낸 − 받은 − 처리(끝난 것과 결재 대기). 받기 전이면 남은 양이 이동 중이고, 받은 뒤면 처리하지 않은 차이다.
 * 차이 = 파손 · 분실(결재 대기 포함) + 받은 뒤 남은 양 — 되돌림은 보낸 창고로 돌아가 차이가 아니다.
 * 적용 전 출고(`in_transit` 아님)는 확정 때 이미 생산 창고에 섰다 — 보낸 양을 받은 양으로 본다(사용자 결정 2026-12-21).
 * `late_before` 보다 먼저 보내고 받지 않았으면 지연이다(`lateWorkingDays` 를 날짜 하나로 바꾼 것 · 공장 근무일).
 * 재고 이동의 도착 확정은 한 번뿐이다 — 도착했으면 0 으로 받았거나 빠뜨린 줄도 받은 뒤다(더 받을 길이 없어 남은 양은 차이).
 * 줄 상태 — 받기 전에 남은 양이 있으면 이동 중 · 지연, 아니면 남은 양이나 분실이 있을 때 차이(다 처리한 받기 전 줄도).
 * 가장 최근 수령(`receipt_id` · `receipt_version_no` · `variance_reason_code`)은 줄마다 따로 찾아 비싸다 — 상세만 `withReceipt` 로 켠다.
 */
export function movementLines(range: MovementRange, lateBefore: string, { withReceipt = false } = {}): Prisma.Sql {
  const plantId = BigInt(range.plantId);
  const material = range.materialWarehouseId === undefined ? null : BigInt(range.materialWarehouseId);
  const production = range.productionWarehouseId === undefined ? null : BigInt(range.productionWarehouseId);
  const receiptColumns = withReceipt
    ? Prisma.sql`rc.shopfloor_receipt_id AS receipt_id, rc.version_no AS receipt_version_no, rc.variance_reason_code`
    : Prisma.sql`NULL::bigint AS receipt_id, NULL::integer AS receipt_version_no, NULL::text AS variance_reason_code`;
  const latestReceipt = withReceipt ? Prisma.sql`
        -- 가장 최근 수령 — 그 id · 버전과 그때 적은 차이 사유. 나머지까지 나눠 받은 수령 전부는 상세가 따로 싣는다.
        LEFT JOIN LATERAL (
          SELECT sr.shopfloor_receipt_id, sr.version_no, srl.variance_reason_code
            FROM logistics.shopfloor_receipt_line srl
            JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = srl.shopfloor_receipt_id
           WHERE srl.goods_issue_line_id = gil.goods_issue_line_id AND sr.status_code <> 'CANCELLED'
           ORDER BY sr.shopfloor_receipt_id DESC LIMIT 1
        ) rc ON TRUE` : Prisma.empty;
  return Prisma.sql`
    WITH resolved AS (
      SELECT goods_issue_line_id, stock_transfer_line_id,
             COALESCE(SUM(qty) FILTER (WHERE status_code IN ('DONE', 'PENDING_APPROVAL')), 0) AS handled_qty,
             COALESCE(SUM(qty) FILTER (WHERE resolution_code = 'LOST' AND status_code IN ('DONE', 'PENDING_APPROVAL')), 0) AS lost_qty,
             bool_or(status_code = 'PENDING_APPROVAL') AS approval_pending
        FROM logistics.in_transit_resolution
       GROUP BY goods_issue_line_id, stock_transfer_line_id
    ), sent AS (
      SELECT 'GOODS_ISSUE' AS document_type_code, gi.goods_issue_id AS document_id, gil.goods_issue_line_id AS document_line_id, 'ISSUE' AS direction_code,
             tl.business_date, gil.item_id, gil.issue_qty AS sent_qty, gi.goods_issue_no AS document_no, gil.line_no, gi.version_no,
             ${receiptColumns},
             CASE WHEN gi.in_transit THEN (
               SELECT SUM(srl.received_qty)
                 FROM logistics.shopfloor_receipt_line srl
                 JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = srl.shopfloor_receipt_id
                WHERE srl.goods_issue_line_id = gil.goods_issue_line_id AND sr.status_code <> 'CANCELLED'
             ) ELSE gil.issue_qty END AS received_qty,
             r.handled_qty, r.lost_qty, r.approval_pending, fw.warehouse_id AS from_warehouse_id, tw.warehouse_id AS to_warehouse_id
        FROM logistics.goods_issue gi
        JOIN logistics.goods_issue_line gil ON gil.goods_issue_id = gi.goods_issue_id
        -- 두 창고가 다르다는 조건은 색인(ix_inventory_line_between_warehouses)을 타려고 적는다 — 아래 창고 유형 조건이면 늘 참이다.
        JOIN inventory.inventory_transaction_line tl
          ON tl.inventory_transaction_line_id = gil.inventory_transaction_line_id AND tl.from_warehouse_id <> tl.to_warehouse_id
        JOIN mdm.warehouse fw ON fw.warehouse_id = tl.from_warehouse_id AND fw.warehouse_type_code = 'MATERIAL'
        JOIN mdm.warehouse tw ON tw.warehouse_id = tl.to_warehouse_id AND tw.warehouse_type_code = 'PRODUCTION'
        LEFT JOIN resolved r ON r.goods_issue_line_id = gil.goods_issue_line_id
        ${latestReceipt}
       WHERE gi.status_code = 'POSTED' AND gi.cancelled_at IS NULL AND tw.plant_id = ${plantId}
         AND (${material}::bigint IS NULL OR fw.warehouse_id = ${material})
         AND (${production}::bigint IS NULL OR tw.warehouse_id = ${production})
      UNION ALL
      SELECT 'STOCK_TRANSFER', st.stock_transfer_id, stl.stock_transfer_line_id, way.direction_code, tl.business_date, stl.item_id, stl.shipped_qty,
             st.stock_transfer_no, stl.line_no, st.version_no, NULL::bigint, NULL::integer, NULL::text,
             CASE WHEN st.received_at IS NOT NULL THEN stl.received_qty END, r.handled_qty, r.lost_qty, r.approval_pending, fw.warehouse_id, tw.warehouse_id
        FROM logistics.stock_transfer st
        JOIN logistics.stock_transfer_line stl ON stl.stock_transfer_id = st.stock_transfer_id
        JOIN inventory.inventory_transaction_line tl ON tl.inventory_transaction_line_id = stl.issue_transaction_line_id
        JOIN mdm.warehouse fw ON fw.warehouse_id = st.from_warehouse_id
        JOIN mdm.warehouse tw ON tw.warehouse_id = st.to_warehouse_id
        -- 공장이 다른 이동은 생산 창고 쪽 공장에서 본다.
        JOIN LATERAL (
          SELECT 'ISSUE' AS direction_code, fw.warehouse_id AS material_id, tw.warehouse_id AS production_id, tw.plant_id
           WHERE fw.warehouse_type_code = 'MATERIAL' AND tw.warehouse_type_code = 'PRODUCTION'
          UNION ALL
          SELECT 'RETURN', tw.warehouse_id, fw.warehouse_id, fw.plant_id
           WHERE fw.warehouse_type_code = 'PRODUCTION' AND tw.warehouse_type_code = 'MATERIAL'
        ) way ON TRUE
        LEFT JOIN resolved r ON r.stock_transfer_line_id = stl.stock_transfer_line_id
       WHERE way.plant_id = ${plantId} AND st.status_code <> 'CANCELLED'
         AND (${material}::bigint IS NULL OR way.material_id = ${material})
         AND (${production}::bigint IS NULL OR way.production_id = ${production})
    ), counted AS (
      SELECT s.*, s.sent_qty - COALESCE(s.received_qty, 0) - COALESCE(s.handled_qty, 0) AS left_qty
        FROM sent s
       WHERE s.business_date BETWEEN ${range.dateFrom}::date AND ${range.dateTo}::date
    ), lines AS (
      SELECT c.*,
             CASE WHEN c.received_qty IS NULL THEN c.left_qty ELSE 0 END AS in_transit_qty,
             CASE WHEN c.received_qty IS NULL THEN 0 ELSE c.left_qty END AS open_difference_qty,
             COALESCE(c.lost_qty, 0) + CASE WHEN c.received_qty IS NULL THEN 0 ELSE c.left_qty END AS difference_qty,
             c.received_qty IS NULL AND c.left_qty > 0 AND c.business_date < ${lateBefore}::date AS late,
             CASE WHEN c.received_qty IS NULL AND c.left_qty > 0
                    THEN CASE WHEN c.business_date < ${lateBefore}::date THEN 'LATE' ELSE 'IN_TRANSIT' END
                  WHEN c.left_qty > 0 OR COALESCE(c.lost_qty, 0) > 0 THEN 'DIFFERENCE'
                  ELSE 'RECEIVED' END AS status_code
        FROM counted c
    )`;
}
