import { Prisma } from '@prisma/client';

import { localDate } from '../../planning/production-plan/plan-window';
import { backflushDemands } from './backflush-demand';
import { plannedLines } from './planned-stock';

/**
 * 생산 창고 채우기의 출고 예정(사용자 결정 2026-12-09) — 그 생산 창고가 출발지인 W/O 출고 요청 줄의 미피킹 양 가운데
 * 생산일(W/O 계획 시작의 공장 현지 날짜)이 `until` 이하인 것만 품목마다 합친다. 계획 시작이 없는 W/O 는 오늘 생산으로 보아 넣는다.
 * 반제품·제품은 채우기 대상이 아니다 — 재공에서 투입 스캔으로 받는다.
 * 추적 시스템 W/O 는 요청 줄이 없어 남은 BOM 소요를 같은 생산일 기준으로 더한다(사용자 결정 2026-12-21).
 */

const IN_PROCESS_ITEM_TYPES = ['SEMI_FINISHED', 'FINISHED'];
const ZERO = new Prisma.Decimal(0);

export async function plannedDemand(
  tx: Prisma.TransactionClient,
  input: { warehouseId: bigint; until: string; timezone: string },
): Promise<Map<bigint, Prisma.Decimal>> {
  const demand = await flushedDemand(tx, input);
  const lines = await plannedLines(tx, { warehouseIds: [input.warehouseId] });
  if (lines.length === 0) return demand;
  const [requests, excluded] = await Promise.all([
    tx.material_issue_request.findMany({
      where: { material_issue_request_id: { in: [...new Set(lines.map((l) => l.requestId))] }, work_order_id: { not: null } },
      select: { material_issue_request_id: true, work_order: { select: { planned_start_at: true } } },
    }),
    tx.item.findMany({
      where: { item_id: { in: [...new Set(lines.map((l) => l.itemId))] }, item_type_code: { in: IN_PROCESS_ITEM_TYPES } },
      select: { item_id: true },
    }),
  ]);
  const within = new Set(
    requests
      .filter((r) => r.work_order?.planned_start_at == null || localDate(r.work_order.planned_start_at, input.timezone) <= input.until)
      .map((r) => r.material_issue_request_id),
  );
  const skip = new Set(excluded.map((row) => row.item_id));
  for (const line of lines) {
    if (!within.has(line.requestId) || skip.has(line.itemId)) continue;
    demand.set(line.itemId, (demand.get(line.itemId) ?? ZERO).plus(line.plannedQty));
  }
  return demand;
}

async function flushedDemand(
  tx: Prisma.TransactionClient,
  input: { warehouseId: bigint; until: string; timezone: string },
): Promise<Map<bigint, Prisma.Decimal>> {
  const demand = new Map<bigint, Prisma.Decimal>();
  const warehouse = await tx.warehouse.findUnique({ where: { warehouse_id: input.warehouseId }, select: { plant_id: true } });
  if (warehouse === null) return demand;
  for (const line of await backflushDemands(tx, { plantId: warehouse.plant_id, timezone: input.timezone })) {
    if (line.warehouseId !== input.warehouseId || line.productionDate > input.until) continue;
    demand.set(line.itemId, (demand.get(line.itemId) ?? ZERO).plus(line.qty));
  }
  return demand;
}
