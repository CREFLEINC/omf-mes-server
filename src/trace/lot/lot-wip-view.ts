import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { STOCK_DIRECT_REGISTRATION_SOURCE, WIP_LOT_TYPE, WORK_ORDER_LOT_SOURCE, wipQuantities, wipRemaining } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import { countedConsumption } from '../../core/lot/counted-consumption';

/** 반제품 LOT 의 생산 공정 — LOT 에 복사하지 않고 원천 W/O 에서 읽는다(피처 016 R-1). */
export interface ProducedOperationView {
  workOrderId: number;
  /** 만든 W/O 번호(피처 018 이야기 1-4 · analyze A8). */
  workOrderNo: string;
  operationSeq: number;
  processCode: string;
  processName: string;
}

/** 계약 `Lot` 의 반제품 칸 셋 — 반제품(WIP)만 채우고 나머지는 null 이다. */
export interface WipLotView {
  producedOperation: ProducedOperationView | null;
  /** 실적 배분 합 — POP 투입 줄의 「실적」. */
  wipProducedQty: number | null;
  /** 실적 − 투입(0 아래 없음) — 투입량 처음 값. 「투입」은 두 값의 차다. */
  wipRemainingQty: number | null;
}

/** 반제품 수량을 세는 원천 — W/O 가 만든 것과 재고 직접 등록(omf-all-around#376 · 만든 W/O 가 없어 생산 공정은 null). */
const WIP_SOURCES: readonly string[] = [WORK_ORDER_LOT_SOURCE, STOCK_DIRECT_REGISTRATION_SOURCE];

export const NOT_WIP: WipLotView = { producedOperation: null, wipProducedQty: null, wipRemainingQty: null };

interface WipLotRow {
  lot_id: bigint;
  lot_type_code: string;
  source_type_code: string;
  source_id: bigint;
}

/** 목록·단건이 LOT 들을 한 번에 — W/O → 공정 → 공정 마스터 한 질의, 실적·투입 합 한 질의. 반제품이 아니면 키가 없다. */
export async function wipLotViews(prisma: PrismaService, rows: readonly WipLotRow[]): Promise<Map<bigint, WipLotView>> {
  const wips = rows.filter((row) => row.lot_type_code === WIP_LOT_TYPE && WIP_SOURCES.includes(row.source_type_code));
  if (wips.length === 0) return new Map();
  const [workOrders, quantities] = await Promise.all([
    prisma.work_order.findMany({
      where: { work_order_id: { in: [...new Set(wips.filter((row) => row.source_type_code === WORK_ORDER_LOT_SOURCE).map((row) => row.source_id))] } },
      select: {
        work_order_id: true,
        work_order_no: true,
        routing_operation: { select: { operation_seq: true, process: { select: { process_code: true, process_name: true } } } },
      },
    }),
    wipQuantities(prisma, wips.map((row) => row.lot_id)),
  ]);
  const byWorkOrder = new Map(workOrders.map((row) => [row.work_order_id, row]));
  return new Map(wips.map((row) => {
    const workOrder = row.source_type_code === WORK_ORDER_LOT_SOURCE ? byWorkOrder.get(row.source_id) : undefined;
    const quantity = quantities.get(row.lot_id);
    return [row.lot_id, {
      producedOperation: workOrder === undefined ? null : {
        workOrderId: Number(workOrder.work_order_id),
        workOrderNo: workOrder.work_order_no,
        operationSeq: workOrder.routing_operation.operation_seq,
        processCode: workOrder.routing_operation.process.process_code,
        processName: workOrder.routing_operation.process.process_name,
      },
      wipProducedQty: quantity === undefined ? 0 : quantity.produced.toNumber(),
      wipRemainingQty: quantity === undefined ? 0 : wipRemaining(quantity).toNumber(),
    }];
  }));
}

/** 반제품 LOT 상세의 수량 내역(피처 018 FR-019) — 단건 조회만 싣는다. 투입은 길별, LEGACY = 길 없는 018 전 투입·백플러시. */
export interface WipLotDetailView {
  wipInputQty: number;
  wipInputByPath: { SCAN: number; LIST: number; ADMIN_CONFIRM: number; LEGACY: number };
  wipChainedQty: number;
  wipAdjustedQty: number;
  /** 생산일 — 첫 실적 배분일(공장 현지). 실적이 없으면 null. */
  producedOn: string | null;
}

export async function wipLotDetail(prisma: PrismaService, row: WipLotRow & { plant_id: bigint }): Promise<WipLotDetailView | null> {
  if (row.lot_type_code !== WIP_LOT_TYPE || !WIP_SOURCES.includes(row.source_type_code)) return null;
  const [quantity, paths, first, plant] = await Promise.all([
    wipQuantities(prisma, [row.lot_id]).then((map) => map.get(row.lot_id)),
    prisma.$queryRaw<{ path: string | null; qty: Prisma.Decimal }[]>`
      SELECT mc.input_path_code AS path, SUM(mc.input_qty) AS qty FROM production.material_consumption mc
       WHERE mc.lot_id = ${row.lot_id}
         AND NOT EXISTS (SELECT 1 FROM production.material_consumption cx WHERE cx.corrects_consumption_id = mc.material_consumption_id) AND ${countedConsumption('mc')}
       GROUP BY mc.input_path_code`,
    prisma.$queryRaw<{ at: Date | null }[]>`
      SELECT MIN(pr.occurred_at) AS at FROM production.production_result_lot_allocation a
        JOIN production.production_result pr ON pr.production_result_id = a.production_result_id WHERE a.lot_id = ${row.lot_id}`,
    prisma.plant.findUnique({ where: { plant_id: row.plant_id }, select: { timezone_code: true } }),
  ]);
  const byPath = { SCAN: 0, LIST: 0, ADMIN_CONFIRM: 0, LEGACY: 0 };
  for (const entry of paths) {
    const key = entry.path === 'SCAN' || entry.path === 'LIST' || entry.path === 'ADMIN_CONFIRM' ? entry.path : 'LEGACY';
    byPath[key] += new Prisma.Decimal(entry.qty).toNumber();
  }
  const at = first[0]?.at ?? null;
  return {
    wipInputQty: quantity?.consumed.toNumber() ?? 0, wipInputByPath: byPath,
    wipChainedQty: quantity?.chained.toNumber() ?? 0, wipAdjustedQty: quantity?.adjusted.toNumber() ?? 0,
    producedOn: at === null ? null : localDate(at, plant?.timezone_code ?? 'Asia/Ho_Chi_Minh'),
  };
}
