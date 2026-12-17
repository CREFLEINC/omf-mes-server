import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { InventoryPostingService, PostingLine } from '../../core/inventory-posting';
import { LockedBalanceRow, lockBalancesByItemLot } from '../../core/inventory-posting/balance-lock';
import { LotQualityStatusService, REWORK_SPLIT_SOURCE, Tx, splitLotWithin } from '../../core/lot';
import { localDate } from '../../planning/production-plan/plan-window';

/** 분리 원장의 거래 유형 — 제품 분리(P-04-08)와 같은 값이다. */
const LOT_SPLIT_TRANSACTION = 'LOT_SPLIT';
const RESULT_DOCUMENT = 'PRODUCTION_RESULT';
const DEFECTIVE = 'DEFECTIVE';
const SPLIT_LOCKED = '원래 LOT 의 재고가 이동 중이라 불량 수량을 나눌 수 없습니다. 재고 이동을 끝낸 뒤 다시 등록하세요.';
const SPLIT_DONE = '불량 수량을 새 LOT 으로 나눈 재작업 실적은 정정할 수 없습니다. 나눈 LOT 은 부적합 처분에서 처리하세요.';
const JUDGED = 'OQC 를 다시 판정한 LOT 의 재작업 실적은 정정할 수 없습니다.';

/** 계약 `ProductionResult.reworkSplit`. */
export interface ReworkSplitView {
  lotId: number;
  lotNo: string;
  qty: number;
  nonconformanceNo: string;
}

export interface ReworkDefect {
  workOrderId: bigint;
  productionResultId: bigint;
  productionResultNo: string;
  qty: Prisma.Decimal;
  /** 트랜잭션 밖에서 받은 부적합 번호. */
  nonconformanceNo: string;
  occurredAt: Date;
  businessDate: string | undefined;
  workerId: bigint;
  appUserId: number | undefined;
}

/** 재작업으로 못 고친 수량 — 불량 · 보류 · 폐기. */
export function unrepairedQty(quantities: Record<string, number>): Prisma.Decimal {
  return new Prisma.Decimal(quantities.defect_qty).plus(quantities.hold_qty).plus(quantities.scrap_qty);
}

/**
 * 원래 LOT 을 쓰는 재작업의 실적에서 못 고친 수량을 새 불량 LOT 으로 나누고, 처분을 기다리는 부적합을 세운다(사용자 결정 2026-12-17).
 * 남은 LOT 은 고친 제품만 담아 OQC 를 다시 받는다. 부적합은 원래 부적합의 OQC 의뢰와 W/O 를 이어, 나눈 LOT 도 같은 방식으로 재작업한다.
 * ⭐ LOT 에 남은 전량을 못 고쳤으면 나누지 않고 그 LOT 을 불량으로 돌린다 — 나누면 빈 LOT 만 남고 라벨을 모두 바꿔 붙여야 한다.
 * ⛔ 제품 분리 기록(`trace.product_lot_split`)을 남기지 않는다 — 원래 LOT 마다 확인 전 분리가 하나뿐이라, 실적을 나눠 등록하면 둘째 실적이 막힌다.
 */
export async function splitReworkDefect(
  tx: Tx, deps: { posting: InventoryPostingService; qualities: LotQualityStatusService }, defect: ReworkDefect,
): Promise<ReworkSplitView> {
  const workOrder = await tx.work_order.findUniqueOrThrow({
    where: { work_order_id: defect.workOrderId },
    select: {
      work_order_no: true, rework_source_lot_id: true,
      nonconformance_work_order_rework_source_nonconformance_idTononconformance: { select: { work_order_id: true, inspection_request_id: true } },
    },
  });
  const source = workOrder.nonconformance_work_order_rework_source_nonconformance_idTononconformance;
  if (source === null || workOrder.rework_source_lot_id === null) throw new Error(`재작업 원천이 없는 W/O 다: ${defect.workOrderId}`);
  const lotId = workOrder.rework_source_lot_id;
  await lockLot(tx, lotId);
  const lot = await tx.lot.findUniqueOrThrow({
    where: { lot_id: lotId },
    select: { lot_id: true, lot_no: true, item_id: true, uom_id: true, status_code: true, plant: { select: { plant_id: true, timezone_code: true } } },
  });
  const stocks = (await lockBalancesByItemLot(tx, lot.item_id, lotId)).filter((row) => new Prisma.Decimal(row.on_hand_qty).greaterThan(0));
  const onHand = stocks.reduce((sum, row) => sum.plus(row.on_hand_qty), new Prisma.Decimal(0));
  const target = defect.qty.lessThan(onHand)
    ? await splitOff(tx, deps.posting, defect, lot, stocks)
    : { lotId, lotNo: lot.lot_no };

  const nonconformance = await openNonconformance(tx, defect, {
    lotId: target.lotId, itemId: lot.item_id, uomId: lot.uom_id, workOrderId: source.work_order_id,
    inspectionRequestId: source.inspection_request_id, before: lot.status_code, reworkNo: workOrder.work_order_no,
  });
  // 나눈 LOT 은 원래 LOT 의 상태(검사 대기)로 태어난다 — 불량으로 옮겨야 처분 전에 쓰이지 않는다.
  await deps.qualities.moveWithin(tx, [target.lotId], 'disposition-sort-defect', {
    ...(defect.appUserId === undefined ? { changedWorkerId: defect.workerId } : { changedBy: BigInt(defect.appUserId) }),
    changedAt: defect.occurredAt, sourceDocumentTypeCode: 'NONCONFORMANCE', sourceDocumentId: nonconformance.id,
  });
  return { lotId: Number(target.lotId), lotNo: target.lotNo, qty: defect.qty.toNumber(), nonconformanceNo: nonconformance.no };
}

/** 나눈 불량 LOT 이 있거나 OQC 를 다시 판정했으면 정정을 받지 않는다 — 이미 갈라진 재고와 판정이 옛 수량을 딛고 있다. */
export async function assertReworkCorrectable(tx: Tx, original: { work_order_id: bigint; defect_qty: Prisma.Decimal; hold_qty: Prisma.Decimal; scrap_qty: Prisma.Decimal }): Promise<void> {
  if (original.defect_qty.plus(original.hold_qty).plus(original.scrap_qty).greaterThan(0)) throw locked(SPLIT_DONE);
  const workOrder = await tx.work_order.findUniqueOrThrow({
    where: { work_order_id: original.work_order_id }, select: { rework_source_lot_id: true, created_at: true },
  });
  // OQC 판정도 LOT 을 잠그고 쓴다 — 같은 자물쇠라 판정과 정정이 엇갈리지 않는다.
  await lockLot(tx, workOrder.rework_source_lot_id as bigint);
  const judged = await tx.inspection_result.count({
    where: {
      status_code: 'CONFIRMED', created_at: { gt: workOrder.created_at },
      inspection_request: { inspection_type_code: 'OQC', target_type_code: 'LOT', lot_id: workOrder.rework_source_lot_id },
    },
  });
  if (judged > 0) throw locked(JUDGED);
}

type SourceLot = { lot_id: bigint; item_id: bigint; uom_id: bigint; plant: { plant_id: bigint; timezone_code: string } };

/** 자식 LOT 과 분리 원장. 재고가 여러 자리에 있으면 앞자리부터 던다. */
async function splitOff(tx: Tx, posting: InventoryPostingService, defect: ReworkDefect, lot: SourceLot, stocks: LockedBalanceRow[]) {
  const takes: { row: LockedBalanceRow; qty: Prisma.Decimal }[] = [];
  let left = defect.qty;
  for (const row of stocks.filter((stock) => stock.inventory_status_code !== 'IN_TRANSIT')) {
    const qty = Prisma.Decimal.min(left, row.on_hand_qty);
    if (qty.greaterThan(0)) takes.push({ row, qty });
    left = left.minus(qty);
  }
  if (left.greaterThan(0)) throw locked(SPLIT_LOCKED);

  const child = await splitLotWithin(tx, {
    parentLotId: lot.lot_id, qty: defect.qty, sourceTypeCode: REWORK_SPLIT_SOURCE, sourceId: defect.productionResultId,
    sourceEventTypeCode: RESULT_DOCUMENT, sourceEventId: defect.productionResultId, occurredAt: defect.occurredAt,
    createdBy: defect.appUserId === undefined ? null : BigInt(defect.appUserId),
  });
  const transactionNo = `${defect.productionResultNo}-S`;
  const posted = await posting.post(tx, {
    businessDate: defect.businessDate ?? localDate(defect.occurredAt, lot.plant.timezone_code),
    occurredAt: defect.occurredAt, transactionTypeCode: LOT_SPLIT_TRANSACTION, transactionNo, statusCode: 'POSTED',
    plantId: Number(lot.plant.plant_id), sourceDocumentTypeCode: RESULT_DOCUMENT, sourceDocumentId: Number(defect.productionResultId),
    idempotencyKey: `${LOT_SPLIT_TRANSACTION}:${transactionNo}`, ...(defect.appUserId === undefined ? {} : { createdBy: defect.appUserId }),
    lines: takes.flatMap(({ row, qty }) => splitLines(lot, child.lotId, row, qty)),
  });
  if (posted.alreadyPosted) throw new Error(`분리 원장이 이미 있다: ${transactionNo}`);
  return child;
}

function splitLines(lot: SourceLot, childLotId: bigint, row: LockedBalanceRow, qty: Prisma.Decimal): PostingLine[] {
  const at = {
    warehouseId: Number(row.warehouseId), locationId: Number(row.locationId),
    qualityStatusCode: row.quality_status_code, inventoryStatusCode: row.inventory_status_code,
  };
  const common = {
    itemId: Number(lot.item_id), qty: qty.toNumber(), uomId: Number(lot.uom_id), ownershipTypeCode: row.ownership_type_code,
    ...(row.owner_partner_id === null ? {} : { ownerPartnerId: Number(row.owner_partner_id) }),
  };
  return [{ ...common, lotId: Number(lot.lot_id), from: at }, { ...common, lotId: Number(childLotId), to: at }];
}

/** 처분 대기 부적합. LOT 에 열린 부적합이 이미 있으면(처분을 덜 정한 원래 LOT) 그것을 쓴다 — LOT 마다 열린 부적합은 하나다. */
async function openNonconformance(
  tx: Tx, defect: ReworkDefect,
  at: { lotId: bigint; itemId: bigint; uomId: bigint; workOrderId: bigint | null; inspectionRequestId: bigint | null; before: string; reworkNo: string },
): Promise<{ id: bigint; no: string }> {
  const open = await tx.nonconformance.findFirst({
    where: { closed_at: null, nonconformance_lot: { some: { lot_id: at.lotId } } }, select: { nonconformance_id: true, nonconformance_no: true },
  });
  if (open !== null) return { id: open.nonconformance_id, no: open.nonconformance_no };
  const by = defect.appUserId === undefined ? null : BigInt(defect.appUserId);
  const created = await tx.nonconformance.create({
    data: {
      nonconformance_no: defect.nonconformanceNo, item_id: at.itemId, work_order_id: at.workOrderId, inspection_request_id: at.inspectionRequestId,
      severity_code: 'MAJOR', description: `재작업 뒤 불량 — W/O ${at.reworkNo}`, status_code: 'PENDING_DECISION', opened_at: new Date(),
      created_by: by, updated_by: by,
      nonconformance_lot: { create: {
        lot_id: at.lotId, affected_qty: defect.qty, uom_id: at.uomId, quality_status_before_code: at.before, quality_status_after_code: DEFECTIVE, created_by: by,
      } },
    },
    select: { nonconformance_id: true },
  });
  return { id: created.nonconformance_id, no: defect.nonconformanceNo };
}

async function lockLot(tx: Tx, lotId: bigint): Promise<void> {
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lotId} FOR UPDATE`;
}

function locked(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}
