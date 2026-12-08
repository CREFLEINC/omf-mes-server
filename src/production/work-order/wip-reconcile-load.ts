import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { loadStockUomTable } from '../../core/bom';
import { WIP_LOT_TYPE, WipReconcileFacts, isWipReconcileTarget, wipReconcileOfInputs } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';
import { converter } from './final-close-sources';
import { isTrackingSystemWorkOrder } from './tracking-work-order';
import { WipSourceOperation, wipSourceOperations } from './wip-source-operation';
import { countedConsumption } from '../../core/lot/counted-consumption';

type Db = Prisma.TransactionClient;

/** W/O 하나의 반제품 대조 — 앞 공정이 없으면(첫 공정·외주) 대조 줄 자체가 없다. */
export interface WipReconcileOf extends WipReconcileFacts {
  target: boolean;
  sourceOperation: WipSourceOperation;
  itemId: bigint;
  uomId: bigint;
}

/**
 * 반제품 대조 셈 하나(피처 018 R-3·R-11) — 최종 마감(미리보기·`:finalize`·러너·목록 칩)과 W/O 단건 `withWipReconcile`(POP 마감 안내)이 함께 쓴다.
 * 실적 합 = 020 `producedTotal`(정정 반영 잎 실적의 양품 + 불량·보류·폐기·재작업), 반제품 투입 합 = 살아 있는 반제품 투입(길 상관없음)을 W/O 단위로.
 */
export async function wipReconcileOf(db: Db, workOrderId: bigint): Promise<WipReconcileOf | null> {
  const wo = await db.work_order.findUnique({
    where: { work_order_id: workOrderId },
    select: {
      wip_reconcile: true, routing_operation_id: true, item_id: true, uom_id: true,
      production_plan: { select: { production_order: { select: { plant: { select: { timezone_code: true } } } } } },
    },
  });
  if (wo === null) throw new NotFoundException('없는 MES W/O 입니다.');
  const sourceOperation = (await wipSourceOperations(db, [wo.routing_operation_id])).get(wo.routing_operation_id) ?? null;
  if (sourceOperation === null) return null;
  const [trackingSystem, produced, inputs] = await Promise.all([
    isTrackingSystemWorkOrder(db, workOrderId),
    db.$queryRaw<{ qty: Prisma.Decimal | null }[]>`
      SELECT SUM(pr.good_qty + pr.defect_qty + pr.hold_qty + pr.scrap_qty + pr.rework_qty) AS qty
        FROM production.production_result pr
       WHERE pr.work_order_id = ${workOrderId}
         AND NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = pr.production_result_id)`,
    db.$queryRaw<{ item_id: bigint; qty: Prisma.Decimal; uom_id: bigint }[]>`
      SELECT mc.item_id, mc.input_qty AS qty, mc.uom_id
        FROM production.material_consumption mc JOIN trace.lot l ON l.lot_id = mc.lot_id
       WHERE mc.work_order_id = ${workOrderId} AND l.lot_type_code = ${WIP_LOT_TYPE}
         AND NOT EXISTS (SELECT 1 FROM production.material_consumption cx WHERE cx.corrects_consumption_id = mc.material_consumption_id) AND ${countedConsumption('mc')}`,
  ]);
  // 반제품은 W/O 와 같은 품목이라 단위도 보통 같다 — 다를 때만 환산표를 읽는다.
  const convert = inputs.some((row) => row.uom_id !== wo.uom_id)
    ? converter(await loadStockUomTable(db, [wo.item_id], localDate(new Date(), wo.production_plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh')))
    : null;
  const facts = wipReconcileOfInputs(new Prisma.Decimal(produced[0]?.qty ?? 0), inputs.map((row) => {
    const qty = new Prisma.Decimal(row.qty);
    return row.uom_id === wo.uom_id || convert === null ? qty : convert(row.item_id, qty, row.uom_id, wo.uom_id);
  }));
  const target = isWipReconcileTarget({ wipReconcile: wo.wip_reconcile, trackingSystem, hasSourceOperation: true });
  return { ...facts, target, sourceOperation, itemId: wo.item_id, uomId: wo.uom_id };
}

/** 계약 `WipReconcile`(미리보기 §4 · W/O 단건 §6 같은 모양). 숫자는 W/O 단위. */
export async function wipReconcileView(db: Pick<Db, 'item' | 'uom'>, facts: WipReconcileOf | null) {
  if (facts === null) return null;
  const [item, uom] = await Promise.all([
    db.item.findUnique({ where: { item_id: facts.itemId }, select: { item_code: true, item_name: true } }),
    db.uom.findUnique({ where: { uom_id: facts.uomId }, select: { uom_code: true } }),
  ]);
  return {
    target: facts.target,
    sourceOperation: { operationSeq: facts.sourceOperation.operationSeq, processCode: facts.sourceOperation.processCode, processName: facts.sourceOperation.processName },
    itemId: Number(facts.itemId), itemCode: item?.item_code ?? '', itemName: item?.item_name ?? '',
    uomId: Number(facts.uomId), uomCode: uom?.uom_code ?? '',
    producedQty: facts.producedQty.toNumber(), wipInputQty: facts.wipInputQty.toNumber(), shortageQty: facts.shortageQty.toNumber(),
    ...(facts.unconvertible ? { uomUnconvertible: true } : {}),
  };
}
