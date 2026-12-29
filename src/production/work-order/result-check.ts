import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { reconcileRows } from '../../core/lot';
import { remainingQty, usableQty } from './close-adjustment/close-adjustment-rules';
import { converter } from './final-close-sources';
import { closeTolerancePct } from './close-tolerance';
import { CompletionJudgment, judgeCompletion } from './completion';
import { FinalCloseFacts, loadFinalCloseFacts, reconcileLots } from './final-close-load';
import { isTrackingWorkOrder } from './tracking-work-order';
import { WipReconcileOf, wipReconcileOf } from './wip-reconcile-load';
import { ACTIVE_RESULT_WHERE, CANCELLED_RESULT_MESSAGE, isCancelledResult } from './work-order-progress';

export interface ResultCheck {
  orderQty: number;
  goodQty: number;
  projectedGoodQty: number;
  overQty: number;
  completionJudgmentCode: CompletionJudgment;
  materialShortage: { basis: 'INPUT_SCAN' | 'HELD'; items: MaterialShortageItem[] } | null;
  wipReconcile: ResultCheckWip | null;
}

interface MaterialShortageItem {
  itemId: number;
  itemCode: string;
  itemName: string;
  uomId: number;
  uomCode: string;
  requiredQty: number;
  heldQty: number;
  shortageQty: number;
}

/** 저장하면 반제품 투입보다 실적이 많아지나(결함 9) — 최종 마감 반제품 대조와 같은 셈. W/O 단위. */
export interface ResultCheckWip {
  wipInputQty: number;
  producedQty: number;
  projectedProducedQty: number;
  shortageQty: number;
}

type Db = Prisma.TransactionClient;

/**
 * 실적 저장 전 초과 확인(사용자 결정 2026-12-21) — 이 양품을 저장하면 W/O 양품 누계가 얼마가 되고 지시를 얼마나 넘는지.
 * 저장하지 않고, 넘어도 등록을 막지 않는다(POP 이 묻고 저장한다). 누계·판정은 W/O 진척(`progressOf`)과 같은 셈이다.
 * `replacedResultId` 는 정정할 실적 — 그 실적의 양품(반제품·자재 셈은 양품·불량)을 빼고 새 값을 더한다. 정정 저장과 같이 이미 정정된 실적은 받지 않는다.
 * 반제품이 모자라면 POP 이 저장하지 않는다(결함 9 · 사용자 결정 2026-12-22). 서버는 실적 등록을 막지 않는다 — 오프라인에 모은 실적이 버려진다.
 */
export async function checkResult(db: Db, workOrderId: bigint, quantities: { goodQty: number; defectQty: number }, replacedResultId?: bigint, purpose?: 'START'): Promise<ResultCheck> {
  const order = await db.work_order.findUnique({ where: { work_order_id: workOrderId }, select: {
    order_qty: true, work_order_type_code: true, routing_operation: { select: { process: { select: { material_ready_required: true } } } },
    production_plan: { select: { bom_id: true, created_automatically: true } },
  } });
  if (order === null) throw new NotFoundException('없는 MES W/O 입니다.');
  const plan = order.production_plan;
  const checkMaterial = order.routing_operation.process.material_ready_required && plan?.bom_id != null && !isTrackingWorkOrder(order);
  const [{ _sum }, replaced, wip] = await Promise.all([
    db.production_result.aggregate({ where: { work_order_id: workOrderId, ...ACTIVE_RESULT_WHERE }, _sum: { good_qty: true } }),
    replacedResultId === undefined ? null : replacedQuantities(db, workOrderId, replacedResultId),
    checkMaterial ? null : wipReconcileOf(db, workOrderId),
  ]);
  const { goodQty, defectQty } = quantities;
  const delta = new Prisma.Decimal(goodQty).plus(defectQty).minus(replaced?.good_qty ?? 0).minus(replaced?.defect_qty ?? 0);
  const facts = checkMaterial ? await loadFinalCloseFacts(db, workOrderId, delta) : null;
  const current = new Prisma.Decimal(_sum.good_qty ?? 0);
  const projected = current.minus(replaced?.good_qty ?? 0).plus(goodQty);
  return {
    orderQty: order.order_qty.toNumber(),
    goodQty: current.toNumber(),
    projectedGoodQty: projected.toNumber(),
    overQty: Prisma.Decimal.max(projected.minus(order.order_qty), 0).toNumber(),
    completionJudgmentCode: judgeCompletion(projected, order.order_qty, await closeTolerancePct(db, workOrderId)),
    wipReconcile: wipCheck(facts === null ? wip : facts.wipReconcile, delta),
    materialShortage: facts === null ? null : await materialShortage(db, facts, purpose),
  };
}

/** 같은 품목의 다른 LOT 에 초과 스캔을 돌리지 않도록 LOT 별로 먼저 제한한다. */
function inputScanRows(facts: FinalCloseFacts) {
  const convert = converter(facts.table);
  const scanned = new Map<bigint, Prisma.Decimal>();
  const zero = new Prisma.Decimal(0);
  for (const input of facts.inputs) {
    const qty = convert(input.itemId, input.qty, input.uomId, input.lotUomId);
    if (qty !== null) scanned.set(input.lotId, (scanned.get(input.lotId) ?? zero).plus(qty));
  }
  const lots = reconcileLots(facts.issuedLots, ({ lotId, tally }) => {
    const remaining = remainingQty(tally);
    if (tally.confirmed && !tally.scanned) return remaining;
    return Prisma.Decimal.min(remaining, scanned.get(lotId) ?? zero);
  });
  return reconcileRows(new Map(facts.reconcile.rows.map((row) => [row.itemId, row.expectedQty])), lots);
}

/** 가진 양 기준 대조 — 투입 전 불량은 쓸 수 없어 뺀다(omf-all-around#540). 최종 마감 대조는 실물 그대로다. */
function heldRows(facts: FinalCloseFacts) {
  if (!facts.issuedLots.lots.some(({ tally }) => tally.openDefect?.greaterThan(0))) return facts.reconcile.rows;
  return reconcileRows(new Map(facts.reconcile.rows.map((row) => [row.itemId, row.expectedQty])), reconcileLots(facts.issuedLots, ({ tally }) => usableQty(tally)));
}

/** 부족 품목 — 단위는 최종 마감 미리보기와 같은 순서(출고 LOT 단위 → 재고 단위 → 기본 단위)로 고른다. */
async function materialShortage(db: Db, facts: FinalCloseFacts, purpose?: 'START'): Promise<NonNullable<ResultCheck['materialShortage']>> {
  const basis = facts.inputScan && purpose !== 'START' ? 'INPUT_SCAN' : 'HELD';
  const source = basis === 'INPUT_SCAN' ? inputScanRows(facts) : heldRows(facts);
  let rows = source.filter((row) => row.judgement === 'SHORTAGE' && row.expectedQty !== null && row.diffQty !== null);
  if (!rows.length) return { basis, items: [] };
  // 작업 시작 때는 출고 전이라도 같은 공장 재공에서 바로 투입할 반제품이 있으면 부족으로 싣지 않는다(사용자 결정 2026-12-24).
  if (purpose === 'START' && facts.plantId !== null) {
    const stocked = await db.item.findMany({
      where: {
        item_id: { in: rows.map((row) => row.itemId) }, item_type_code: 'SEMI_FINISHED',
        inventory_balance: { some: {
          available_qty: { gt: 0 }, inventory_status_code: { not: 'IN_TRANSIT' },
          warehouse: { plant_id: facts.plantId, warehouse_type_code: IN_PROCESS_WAREHOUSE, is_active: true },
        } },
      },
      select: { item_id: true },
    });
    const stockedIds = new Set(stocked.map((item) => item.item_id));
    rows = rows.filter((row) => !stockedIds.has(row.itemId));
    if (!rows.length) return { basis, items: [] };
  }
  const items = new Map((await db.item.findMany({
    where: { item_id: { in: rows.map((row) => row.itemId) } },
    select: { item_id: true, item_code: true, item_name: true, base_uom_id: true },
  })).map((item) => [item.item_id, item]));
  const lotUom = new Map(facts.issuedLots.lots.map((lot) => [lot.itemId, lot.uomId]));
  const uomOf = (itemId: bigint) => lotUom.get(itemId) ?? facts.table.stockUomOf.get(itemId) ?? items.get(itemId)?.base_uom_id ?? null;
  const uomIds = rows.map((row) => uomOf(row.itemId)).filter((uom): uom is bigint => uom !== null);
  const uomCodes = new Map((await db.uom.findMany({ where: { uom_id: { in: uomIds } }, select: { uom_id: true, uom_code: true } }))
    .map((uom) => [uom.uom_id, uom.uom_code]));
  return { basis, items: rows.map((row) => {
    const item = items.get(row.itemId);
    const uomId = uomOf(row.itemId);
    return {
      itemId: Number(row.itemId), itemCode: item?.item_code ?? '', itemName: item?.item_name ?? '',
      uomId: uomId === null ? 0 : Number(uomId), uomCode: uomId === null ? '' : uomCodes.get(uomId) ?? '',
      requiredQty: (row.expectedQty as Prisma.Decimal).toNumber(), heldQty: row.actualQty.toNumber(),
      shortageQty: (row.diffQty as Prisma.Decimal).abs().toNumber(),
    };
  }) };
}

type Replaced = { good_qty: Prisma.Decimal; defect_qty: Prisma.Decimal };

/** 실적 합 = 양품 + 불량·보류·폐기·재작업(최종 마감과 같음). 정정은 고칠 실적의 양품·불량만 바꾼다 — POP 정정이 그 둘만 고친다. */
function wipCheck(wip: WipReconcileOf | null, delta: Prisma.Decimal): ResultCheckWip | null {
  // 대조 대상이 아니면 최종 마감도 막지 않고, 단위를 바꿀 수 없으면 기준정보 문제라 최종 마감이 막는다 — 둘 다 POP 이 막지 않는다.
  if (wip === null || !wip.target || wip.unconvertible) return null;
  const projected = wip.producedQty.plus(delta);
  return {
    wipInputQty: wip.wipInputQty.toNumber(),
    producedQty: wip.producedQty.toNumber(),
    projectedProducedQty: projected.toNumber(),
    shortageQty: Prisma.Decimal.max(projected.minus(wip.wipInputQty), 0).toNumber(),
  };
}

async function replacedQuantities(db: Db, workOrderId: bigint, resultId: bigint): Promise<Replaced> {
  const row = await db.production_result.findUnique({
    where: { production_result_id: resultId },
    select: {
      work_order_id: true, corrects_production_result_id: true, good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true,
      _count: { select: { corrected_by_production_results: true } },
    },
  });
  if (row === null || row.work_order_id !== workOrderId) {
    throw one(field('productionResultId', ERROR_CODE.INVALID, '이 W/O 의 실적이 아닙니다.'));
  }
  if (row._count.corrected_by_production_results > 0) {
    throw one(field('productionResultId', ERROR_CODE.STATE_LOCKED, '이미 정정된 실적입니다. 최신 정정본을 정정하십시오.'));
  }
  if (isCancelledResult(row)) throw one(field('productionResultId', ERROR_CODE.STATE_LOCKED, CANCELLED_RESULT_MESSAGE));
  return row;
}
