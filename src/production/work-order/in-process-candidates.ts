import { Prisma } from '@prisma/client';

import { HOLD_STATUS, PRODUCTION_LOT_TYPE, WORK_ORDER_LOT_SOURCE } from '../../core/lot';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { isTrackingSystemWorkOrder } from './tracking-work-order';
import type { WipCandidateQuery } from './wip-candidates';

const LOT_NORMAL = 'NORMAL';

export interface InProcessCandidateTarget {
  workOrderId: bigint;
  plantId: bigint;
  timezone: string;
  bomId: bigint | null;
  materialInputManaged: boolean;
  /** 최대 줄 — 앞 공정 반제품 후보와 같은 값을 넘긴다. */
  max: number;
}

/**
 * 재공에서 바로 투입할 수 있는 생산 LOT(사용자 결정 2026-12-12 — POP 「목록에서 고르기」에 재공 반제품도 띄운다).
 * 투입 판정(`material-consumption.service` resolve)과 같은 조건이다 — 그 W/O 계획 BOM 의 자재 품목 · 같은 공장 · 정상 · 보류 없음 ·
 * 재공창고에 쓸 수 있는 양. 투입 스캔 끔 공정(실적 때 자동 차감)과 추적 시스템 연동 W/O 는 재공 투입을 받지 않아 빈 목록이다.
 */
export async function inProcessCandidates(prisma: PrismaService, target: InProcessCandidateTarget, query: WipCandidateQuery) {
  if (target.bomId === null || !target.materialInputManaged) return { items: [], truncated: false };
  if (await isTrackingSystemWorkOrder(prisma, target.workOrderId)) return { items: [], truncated: false };
  const rows = await prisma.$queryRaw<{
    lot_id: bigint; lot_no: string; item_id: bigint; item_code: string; item_name: string; name_ko: string | null; name_vi: string | null;
    uom_id: bigint; uom_code: string; seq: number | null; work_order_id: bigint | null; work_order_no: string | null;
    remaining: Prisma.Decimal; first_at: Date;
  }[]>`
    SELECT l.lot_id, l.lot_no, i.item_id, i.item_code, i.item_name, i.name_ko, i.name_vi, l.uom_id, u.uom_code, l.work_order_lot_seq AS seq,
           wo.work_order_id, wo.work_order_no, s.remaining,
           COALESCE((SELECT MIN(pr.occurred_at) FROM production.production_result_lot_allocation a
              JOIN production.production_result pr ON pr.production_result_id = a.production_result_id WHERE a.lot_id = l.lot_id),
             l.manufactured_at, l.created_at) AS first_at
      FROM trace.lot l
      JOIN mdm.item i ON i.item_id = l.item_id
      JOIN mdm.uom u ON u.uom_id = l.uom_id
      LEFT JOIN production.work_order wo ON l.source_type_code = ${WORK_ORDER_LOT_SOURCE} AND wo.work_order_id = l.source_id
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(b.available_qty), 0) AS remaining
          FROM inventory.inventory_balance b JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
         WHERE b.lot_id = l.lot_id AND w.warehouse_type_code = ${IN_PROCESS_WAREHOUSE} AND b.available_qty > 0
           AND b.inventory_status_code <> 'IN_TRANSIT') s
     WHERE l.lot_type_code = ${PRODUCTION_LOT_TYPE} AND l.plant_id = ${target.plantId} AND l.status_code = ${LOT_NORMAL}
       AND s.remaining > 0
       AND l.item_id IN (SELECT c.component_item_id FROM planning.bom_component c WHERE c.bom_id = ${target.bomId})
       AND NOT EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = l.lot_id AND h.status_code = ${HOLD_STATUS})`;
  const direction = query.sort === 'asc' ? 1 : -1;
  const sorted = rows
    .map((row) => ({ row, producedOn: localDate(row.first_at, target.timezone) }))
    .filter(({ producedOn }) => query.producedOn === undefined || producedOn === query.producedOn)
    .sort((a, b) => direction * (a.producedOn.localeCompare(b.producedOn)
      || (a.row.seq ?? Number.MAX_SAFE_INTEGER) - (b.row.seq ?? Number.MAX_SAFE_INTEGER)
      || (a.row.lot_id < b.row.lot_id ? -1 : a.row.lot_id > b.row.lot_id ? 1 : 0)));
  return {
    items: sorted.slice(0, target.max).map(({ row, producedOn }) => ({
      lotId: Number(row.lot_id), lotNo: row.lot_no, itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name,
      itemNameKo: row.name_ko, itemNameVi: row.name_vi, producedOn,
      ...(row.work_order_id === null ? {} : { workOrderId: Number(row.work_order_id), workOrderNo: row.work_order_no }),
      remainingQty: new Prisma.Decimal(row.remaining).toNumber(), uomId: Number(row.uom_id), uomCode: row.uom_code,
    })),
    truncated: sorted.length > target.max,
  };
}
