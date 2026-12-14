import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import {
  HOLD_STATUS,
  STOCK_DIRECT_REGISTRATION_SOURCE,
  WIP_LOT_TYPE,
  WORK_ORDER_LOT_SOURCE,
  wipQuantitySql,
} from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { inProcessCandidates } from './in-process-candidates';
import { wipSourceOperations, wipSourceOperationView } from './wip-source-operation';

/** 후보 최대 줄 — 현장 반제품은 공정마다 수십 이하로 본다(R-6). */
export const MAX_CANDIDATES = 200;
const LOT_NORMAL = 'NORMAL';

export interface WipCandidateQuery {
  sort?: 'asc' | 'desc';
  /** 공장 현지 날짜 하나(YYYY-MM-DD). 비우면 전체. */
  producedOn?: string;
}

export interface CandidateRow {
  lotId: bigint;
  lotNo: string;
  /** 첫 실적 배분일(공장 현지). 재고 직접 등록 반제품은 생산일(없으면 등록 시각)이다. */
  producedOn: string;
  seq: number | null;
  /** 재고 직접 등록 반제품은 null(omf-all-around#376). */
  workOrderId: bigint | null;
  workOrderNo: string | null;
  productionPlanNo: string | null;
  remainingQty: number;
  uomId: bigint;
  uomCode: string;
}

const compare = (a: CandidateRow, b: CandidateRow): number =>
  a.producedOn.localeCompare(b.producedOn) || (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER) || (a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0);

/** 생산일 하루로 거르고 생산일 → 생산 순번 → LOT id 로 정렬, 방향만 바꾼다(기본 내림차순 — 방금 만든 앞 공정 LOT 이 위). */
export function orderCandidates(rows: readonly CandidateRow[], query: WipCandidateQuery): { items: CandidateRow[]; truncated: boolean } {
  const direction = query.sort === 'asc' ? 1 : -1;
  const sorted = rows.filter((row) => query.producedOn === undefined || row.producedOn === query.producedOn)
    .sort((a, b) => direction * compare(a, b));
  return { items: sorted.slice(0, MAX_CANDIDATES), truncated: sorted.length > MAX_CANDIDATES };
}

/**
 * `GET /production/work-orders/{workOrderId}/wip-candidates`(피처 018 contracts §2) — POP 「반제품 목록에서 고르기」와 관리웹 「반제품 투입 확인」이
 * 함께 쓰는 후보. 같은 공장·품목, 바로 앞 공정 공정 마스터에서 만든 반제품 LOT 전체(W/O·생산계획 상관없음), 정상 품질·미해제 보류 없음·남은 > 0.
 * `inProcessItems` 는 재공에서 바로 투입할 수 있는 생산 LOT 이다(`in-process-candidates.ts`) — 앞 공정이 없어도 따로 찬다.
 */
export async function wipCandidates(prisma: PrismaService, workOrderId: number, query: WipCandidateQuery) {
  const wo = await prisma.work_order.findUnique({
    where: { work_order_id: workOrderId },
    select: {
      item_id: true, routing_operation_id: true, production_line: { select: { plant_id: true, plant: { select: { timezone_code: true } } } },
      routing_operation: { select: { material_input_managed: true } },
      production_plan: { select: { bom_id: true, production_order: { select: { plant_id: true, plant: { select: { timezone_code: true } } } } } },
    },
  });
  if (wo === null) throw new NotFoundException('없는 MES W/O 입니다.');
  const source = (await wipSourceOperations(prisma, [wo.routing_operation_id])).get(wo.routing_operation_id) ?? null;
  const plant = wo.production_plan?.production_order ?? wo.production_line;
  const inProcess = plant === null || plant === undefined ? { items: [], truncated: false } : await inProcessCandidates(prisma, {
    workOrderId: BigInt(workOrderId), plantId: plant.plant_id, timezone: plant.plant.timezone_code, bomId: wo.production_plan?.bom_id ?? null,
    materialInputManaged: wo.routing_operation.material_input_managed, max: MAX_CANDIDATES,
  }, query);
  const empty = {
    workOrderId, sourceOperation: wipSourceOperationView(source), items: [], truncated: false,
    inProcessItems: inProcess.items, inProcessTruncated: inProcess.truncated,
  };
  if (source === null || plant === null || plant === undefined) return empty;
  const rows = await prisma.$queryRaw<{
    lot_id: bigint; lot_no: string; uom_id: bigint; uom_code: string; seq: number | null; work_order_id: bigint | null; work_order_no: string | null;
    plan_no: string | null; remaining: Prisma.Decimal; first_at: Date | null;
  }[]>`
    SELECT l.lot_id, l.lot_no, l.uom_id, u.uom_code, l.work_order_lot_seq AS seq, wo.work_order_id, wo.work_order_no, pp.plan_no, q.remaining,
           COALESCE((SELECT MIN(pr.occurred_at) FROM production.production_result_lot_allocation a
              JOIN production.production_result pr ON pr.production_result_id = a.production_result_id WHERE a.lot_id = l.lot_id),
             l.manufactured_at, l.created_at) AS first_at
      FROM trace.lot l
      LEFT JOIN production.work_order wo ON l.source_type_code = ${WORK_ORDER_LOT_SOURCE} AND wo.work_order_id = l.source_id
      LEFT JOIN planning.routing_operation ro ON ro.routing_operation_id = wo.routing_operation_id
      -- 재고 직접 등록 반제품(omf-all-around#376) — W/O 대신 등록 기록의 출처 공정을 본다.
      LEFT JOIN inventory.stock_direct_registration dr
             ON l.source_type_code = ${STOCK_DIRECT_REGISTRATION_SOURCE} AND dr.stock_direct_registration_id = l.source_id
      JOIN mdm.uom u ON u.uom_id = l.uom_id
      LEFT JOIN planning.production_plan pp ON pp.production_plan_id = wo.production_plan_id
      CROSS JOIN LATERAL (${wipQuantitySql(Prisma.sql`l.lot_id`)}) q
     WHERE l.source_type_code IN (${WORK_ORDER_LOT_SOURCE}, ${STOCK_DIRECT_REGISTRATION_SOURCE}) AND l.lot_type_code = ${WIP_LOT_TYPE}
       AND l.item_id = ${wo.item_id} AND l.plant_id = ${plant.plant_id} AND COALESCE(ro.process_id, dr.source_process_id) = ${source.processId}
       AND l.status_code = ${LOT_NORMAL} AND q.remaining > 0
       AND NOT EXISTS (SELECT 1 FROM trace.lot_hold h WHERE h.lot_id = l.lot_id AND h.status_code = ${HOLD_STATUS})`;
  const timezone = plant.plant.timezone_code;
  const { items, truncated } = orderCandidates(rows.map((row) => ({
    lotId: row.lot_id, lotNo: row.lot_no, producedOn: row.first_at === null ? '' : localDate(row.first_at, timezone), seq: row.seq,
    workOrderId: row.work_order_id, workOrderNo: row.work_order_no, productionPlanNo: row.plan_no,
    remainingQty: new Prisma.Decimal(row.remaining).toNumber(), uomId: row.uom_id, uomCode: row.uom_code,
  })), query);
  return {
    ...empty,
    items: items.map((item) => ({
      lotId: Number(item.lotId), lotNo: item.lotNo, producedOn: item.producedOn,
      // 재고 직접 등록 반제품은 만든 W/O 가 없어 두 키가 없다(omf-all-around#376).
      ...(item.workOrderId === null ? {} : { workOrderId: Number(item.workOrderId), workOrderNo: item.workOrderNo }),
      ...(item.productionPlanNo === null ? {} : { productionPlanNo: item.productionPlanNo }),
      remainingQty: item.remainingQty, uomId: Number(item.uomId), uomCode: item.uomCode,
    })),
    truncated,
  };
}
