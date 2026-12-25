import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { weeklyWorkingDays } from '../../app/policy/working-days';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { lateWorkingDays } from '../../core/calendar/issue-work-date';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';

export interface InTransitQuery {
  plantId: number;
  fromWarehouseId?: number;
  toWarehouseId?: number;
  documentNo?: string;
  itemId?: number;
  lotId?: number;
  page?: number;
  size?: number;
}

interface Row {
  document_type_code: 'GOODS_ISSUE' | 'STOCK_TRANSFER';
  document_id: bigint;
  document_line_id: bigint;
  document_no: string;
  direction_code: 'ISSUE' | 'RETURN' | 'TRANSFER';
  business_date: Date;
  sent_at: Date;
  from_warehouse_id: bigint;
  from_warehouse_code: string;
  from_warehouse_name: string;
  to_warehouse_id: bigint;
  to_warehouse_code: string;
  to_warehouse_name: string;
  to_plant_id: bigint;
  to_timezone_code: string;
  item_id: bigint;
  item_code: string;
  item_name: string;
  lot_id: bigint;
  lot_no: string;
  uom_code: string;
  sent_qty: Prisma.Decimal;
  received_qty: Prisma.Decimal | null;
  in_transit_qty: Prisma.Decimal;
  pending_qty: Prisma.Decimal;
  version_no: number;
}

/**
 * 보낸 창고에서는 빠졌고 받을 창고는 아직 받지 않은 양 — 전표 줄마다(A6 · 사용자 결정 2026-12-20 · 2026-12-21).
 * 이동 중 = 보낸 − 받은(취소 안 된 수령 · 재고 이동 도착) − 처리 끝난 양. 결재 대기 처리는 아직 이동 중이다(결재가 끝나야 원장이 움직인다).
 * 보충 출고는 이동 중으로 보낸 것(`in_transit`)만 싣는다 — 켜기 전 출고는 확정 때 이미 받을 창고에 섰다.
 */
const LINES = Prisma.sql`
  WITH resolved AS (
    SELECT goods_issue_line_id, stock_transfer_line_id,
           COALESCE(SUM(qty) FILTER (WHERE status_code = 'DONE'), 0) AS done_qty,
           COALESCE(SUM(qty) FILTER (WHERE status_code = 'PENDING_APPROVAL'), 0) AS pending_qty
      FROM logistics.in_transit_resolution
     GROUP BY goods_issue_line_id, stock_transfer_line_id
  ), sent AS (
    SELECT 'GOODS_ISSUE' AS document_type_code, gi.goods_issue_id AS document_id, gil.goods_issue_line_id AS document_line_id,
           gi.goods_issue_no AS document_no, 'ISSUE' AS direction_code, tl.business_date, gi.issued_at AS sent_at,
           tl.from_warehouse_id, tl.to_warehouse_id, gil.item_id, gil.lot_id, gil.line_no, gil.issue_qty AS sent_qty,
           (SELECT SUM(srl.received_qty)
              FROM logistics.shopfloor_receipt_line srl
              JOIN logistics.shopfloor_receipt sr ON sr.shopfloor_receipt_id = srl.shopfloor_receipt_id
             WHERE srl.goods_issue_line_id = gil.goods_issue_line_id AND sr.status_code <> 'CANCELLED') AS received_qty,
           COALESCE(r.done_qty, 0) AS done_qty, COALESCE(r.pending_qty, 0) AS pending_qty, gi.version_no
      FROM logistics.goods_issue gi
      JOIN logistics.goods_issue_line gil ON gil.goods_issue_id = gi.goods_issue_id
      JOIN inventory.inventory_transaction_line tl ON tl.inventory_transaction_line_id = gil.inventory_transaction_line_id
      LEFT JOIN resolved r ON r.goods_issue_line_id = gil.goods_issue_line_id
     WHERE gi.in_transit AND gi.status_code = 'POSTED' AND gi.cancelled_at IS NULL
    UNION ALL
    SELECT 'STOCK_TRANSFER', st.stock_transfer_id, stl.stock_transfer_line_id, st.stock_transfer_no,
           CASE WHEN fw.warehouse_type_code = 'PRODUCTION' AND tw.warehouse_type_code = 'MATERIAL' THEN 'RETURN' ELSE 'TRANSFER' END,
           tl.business_date, COALESCE(st.shipped_at, tl.created_at), st.from_warehouse_id, st.to_warehouse_id,
           stl.item_id, stl.lot_id, stl.line_no, stl.shipped_qty, NULLIF(stl.received_qty, 0),
           COALESCE(r.done_qty, 0), COALESCE(r.pending_qty, 0), st.version_no
      FROM logistics.stock_transfer st
      JOIN logistics.stock_transfer_line stl ON stl.stock_transfer_id = st.stock_transfer_id
      JOIN inventory.inventory_transaction_line tl ON tl.inventory_transaction_line_id = stl.issue_transaction_line_id
      JOIN mdm.warehouse fw ON fw.warehouse_id = st.from_warehouse_id
      JOIN mdm.warehouse tw ON tw.warehouse_id = st.to_warehouse_id
      LEFT JOIN resolved r ON r.stock_transfer_line_id = stl.stock_transfer_line_id
     WHERE st.status_code <> 'CANCELLED'
  )`;

function filtersOf(query: InTransitQuery): Prisma.Sql {
  const and: Prisma.Sql[] = [
    Prisma.sql`s.sent_qty - COALESCE(s.received_qty, 0) - s.done_qty > 0`,
    Prisma.sql`(fw.plant_id = ${BigInt(query.plantId)} OR tw.plant_id = ${BigInt(query.plantId)})`,
  ];
  if (query.fromWarehouseId !== undefined) and.push(Prisma.sql`s.from_warehouse_id = ${BigInt(query.fromWarehouseId)}`);
  if (query.toWarehouseId !== undefined) and.push(Prisma.sql`s.to_warehouse_id = ${BigInt(query.toWarehouseId)}`);
  if (query.documentNo !== undefined && query.documentNo !== '') and.push(Prisma.sql`starts_with(s.document_no, ${query.documentNo})`);
  if (query.itemId !== undefined) and.push(Prisma.sql`s.item_id = ${BigInt(query.itemId)}`);
  if (query.lotId !== undefined) and.push(Prisma.sql`s.lot_id = ${BigInt(query.lotId)}`);
  return Prisma.join(and, ' AND ');
}

const FROM = Prisma.sql`
  FROM sent s
  JOIN mdm.warehouse fw ON fw.warehouse_id = s.from_warehouse_id
  JOIN mdm.warehouse tw ON tw.warehouse_id = s.to_warehouse_id`;

@Injectable()
export class InTransitService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: InTransitQuery): Promise<PagedResponse<unknown>> {
    const page = pageRequest(query);
    const where = filtersOf(query);
    const [rows, [{ total }]] = await Promise.all([
      this.prisma.$queryRaw<Row[]>`${LINES}
        SELECT s.*, s.sent_qty - COALESCE(s.received_qty, 0) - s.done_qty AS in_transit_qty,
               fw.warehouse_code AS from_warehouse_code, fw.warehouse_name AS from_warehouse_name,
               tw.warehouse_code AS to_warehouse_code, tw.warehouse_name AS to_warehouse_name,
               tw.plant_id AS to_plant_id, p.timezone_code AS to_timezone_code,
               i.item_code, i.item_name, l.lot_no, u.uom_code
          ${FROM}
          JOIN mdm.plant p ON p.plant_id = tw.plant_id
          JOIN mdm.item i ON i.item_id = s.item_id
          JOIN mdm.uom u ON u.uom_id = i.base_uom_id
          JOIN trace.lot l ON l.lot_id = s.lot_id
         WHERE ${where}
         ORDER BY s.business_date, s.document_no, s.document_type_code, s.line_no, s.document_line_id
         LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.$queryRaw<{ total: bigint }[]>`${LINES} SELECT COUNT(*) AS total ${FROM} WHERE ${where}`,
    ]);
    const late = await this.lateOf(rows);
    return pagedResponse(rows.map((row) => ({
      documentTypeCode: row.document_type_code,
      documentId: Number(row.document_id),
      documentLineId: Number(row.document_line_id),
      documentNo: row.document_no,
      directionCode: row.direction_code,
      businessDate: row.business_date.toISOString().slice(0, 10),
      sentAt: row.sent_at.toISOString(),
      fromWarehouseId: Number(row.from_warehouse_id),
      fromWarehouseCode: row.from_warehouse_code,
      fromWarehouseName: row.from_warehouse_name,
      toWarehouseId: Number(row.to_warehouse_id),
      toWarehouseCode: row.to_warehouse_code,
      toWarehouseName: row.to_warehouse_name,
      itemId: Number(row.item_id),
      itemCode: row.item_code,
      itemName: row.item_name,
      lotId: Number(row.lot_id),
      lotNo: row.lot_no,
      uomCode: row.uom_code,
      sentQty: Number(row.sent_qty),
      receivedQty: row.received_qty === null ? null : Number(row.received_qty),
      inTransitQty: Number(row.in_transit_qty),
      pendingResolutionQty: Number(row.pending_qty),
      lateDays: late(row),
      versionNo: row.version_no,
    })), Number(total), page);
  }

  /** 받을 창고 공장의 현지 오늘 · 주간 근무일로 센다 — 받을 쪽이 늦은 것이다. */
  private async lateOf(rows: Row[]): Promise<(row: Row) => number> {
    const plants = new Map<bigint, { today: string; days: 5 | 6 }>();
    for (const row of rows) {
      if (plants.has(row.to_plant_id)) continue;
      const today = localDate(new Date(), row.to_timezone_code);
      plants.set(row.to_plant_id, { today, days: await weeklyWorkingDays(this.prisma, row.to_plant_id, today) });
    }
    return (row) => {
      const plant = plants.get(row.to_plant_id) as { today: string; days: 5 | 6 };
      return lateWorkingDays(row.business_date.toISOString().slice(0, 10), plant.today, plant.days);
    };
  }
}
