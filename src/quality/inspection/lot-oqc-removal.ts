import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException, ERROR_CODE, field, one } from '../../common/errors';
import type { InventoryPostingService } from '../../core/inventory-posting';
import { lockBalancesByLots } from '../../core/inventory-posting/balance-lock';
import { LotQualityStatusService, OQC_REMOVAL_SPLIT_SOURCE, exchangeLotStockWithin, splitLotWithin } from '../../core/lot';
import type { InspectionDefectInput } from '../defect/defect-record-write.service';
import { DEFECT_POOL_TITLE } from './lot-oqc-defect-pool';
import { LotOqcRefill, LotOqcRefillInput, lotOqcRefillsWithin } from './lot-oqc-refill';
import { openLotOqcNonconformanceWithin } from './lot-oqc-rejection';
import { LOT_OQC_REMOVAL_BLOCKED_MESSAGE, LotOqcLocation, lotOqcRemovalFacts } from './lot-oqc-removal-facts';

const RESULT_SOURCE = 'INSPECTION_RESULT';

/** 계약 `LotOqcInspectionCreate` 가운데 불량 빼기가 읽는 칸. */
export interface LotOqcRemovalBody {
  overallJudgmentCode: string;
  defects?: InspectionDefectInput[];
  removedQty?: number;
  removalLocationId?: number;
  refills?: LotOqcRefillInput[];
  businessDate?: string;
}

/** 뺄 수량 · 자리 · 영업일이 정해진 빼기 하나. */
export interface LotOqcRemoval {
  qty: Prisma.Decimal;
  locationId: bigint;
  refills: LotOqcRefill[];
  businessDate: string;
}

/** 계약 `LotOqcDefectLot`. */
export interface LotOqcDefectLotView {
  lotId: number;
  lotNo: string;
  qty: number;
  nonconformanceNo: string | null;
}

/** 본문만 보고 거른다. 빼지 않는 판정이면 null — 0 은 「빼지 않는다」다. */
export function lotOqcRemovedQty(body: LotOqcRemovalBody, byTerminal: boolean): Prisma.Decimal | null {
  if (body.removedQty === undefined) return null;
  if (!byTerminal) {
    throw new ContractException(HttpStatus.FORBIDDEN, [
      { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '불량 빼기는 POP 에서만 할 수 있습니다.' },
    ]);
  }
  const qty = new Prisma.Decimal(body.removedQty);
  if (qty.lte(0)) return null;
  if (body.overallJudgmentCode !== 'ACCEPTED') {
    throw one(field('removedQty', ERROR_CODE.INVALID, '불량은 합격으로 판정할 때만 뺄 수 있습니다.'));
  }
  if ((body.defects ?? []).length === 0) throw one(field('defects', ERROR_CODE.REQUIRED, '불량을 빼려면 불량 내역을 넣으세요.'));
  if (body.businessDate === undefined) throw one(field('businessDate', ERROR_CODE.REQUIRED, '불량을 빼려면 영업일이 필요합니다.'));
  const found = (body.defects ?? []).reduce((sum, row) => sum.plus(row.defectQty), new Prisma.Decimal(0));
  if (qty.gt(found)) throw one(field('removedQty', ERROR_CODE.RANGE, `뺄 수량은 불량 내역의 수량 합계(${found.toString()})를 넘을 수 없습니다.`));
  return qty;
}

/** 지금 재고로 다시 확인하고 뺄 자리를 정한다 — 스캔 조회와 같은 사실을 읽는다. ⛔ LOT 을 잠근 뒤에 부른다. */
export async function lotOqcRemovalWithin(
  tx: Prisma.TransactionClient,
  body: LotOqcRemovalBody,
  qty: Prisma.Decimal,
  at: { plantId: bigint; lot: Parameters<typeof lotOqcRemovalFacts>[2] & { item_id: bigint }; withDefect: boolean; inspectedQty: Prisma.Decimal },
): Promise<LotOqcRemoval> {
  // 잔액을 먼저 잠근다 — 확인한 뒤에 다른 출고가 그 자리의 수량을 집어 가지 못한다.
  const refills = body.refills ?? [];
  await lockBalancesByLots(tx, [at.lot.lot_id, ...refills.map((row) => BigInt(row.sourceLotId))]);
  const { blocked, locations } = await lotOqcRemovalFacts(tx, at, at.lot, at.withDefect);
  if (blocked !== null) throw new ConflictException('user', LOT_OQC_REMOVAL_BLOCKED_MESSAGE[blocked], { code: blocked });
  if (qty.gte(at.inspectedQty)) {
    throw one(field('removedQty', ERROR_CODE.RANGE, '뺄 수량은 검사 수량보다 적어야 합니다. 모두 불량이면 불합격으로 판정하세요.'));
  }
  const location = chosenLocation(locations, body.removalLocationId);
  if (qty.gt(location.availableQty)) {
    throw one(field('removedQty', ERROR_CODE.RANGE, `고른 자리에서 뺄 수 있는 수량은 ${location.availableQty.toString()} 입니다.`));
  }
  return {
    qty, locationId: location.locationId, businessDate: body.businessDate as string,
    refills: await lotOqcRefillsWithin(tx, { plantId: at.plantId, lotId: at.lot.lot_id, itemId: at.lot.item_id, location }, refills),
  };
}

/** 자리가 둘 이상이면 고른 자리가 있어야 한다. */
export function chosenLocation(locations: readonly LotOqcLocation[], chosen: number | undefined): LotOqcLocation {
  if (chosen === undefined) {
    if (locations.length > 1) throw one(field('removalLocationId', ERROR_CODE.REQUIRED, 'LOT 이 여러 자리에 있습니다. 불량을 뺄 자리를 고르세요.'));
    return locations[0];
  }
  const found = locations.find((row) => row.locationId === BigInt(chosen));
  if (found === undefined) throw one(field('removalLocationId', ERROR_CODE.INVALID, '이 LOT 에서 불량을 뺄 수 있는 자리가 아닙니다.'));
  return found;
}

/**
 * 뺀 수량을 새 불량 LOT 으로 만들고 처분 대기 부적합을 세운다. 다른 LOT 에서 가져온 제품은 그 자리에 채운다. 판정과 같은 트랜잭션이고, 불량 기록을 쓴 뒤다(부적합 설명이 읽는다).
 * W/O 의 실적과 LOT 배분은 그대로다 — 만든 수량이 바뀐 것이 아니다.
 */
export async function removeLotOqcDefectsWithin(
  tx: Prisma.TransactionClient,
  deps: { posting: InventoryPostingService; qualities: LotQualityStatusService },
  removal: LotOqcRemoval,
  at: {
    requestId: bigint; resultId: bigint; resultNo: string; nonconformanceNo: string; workerId: bigint; at: Date;
    lot: { lot_id: bigint; item_id: bigint; uom_id: bigint };
  },
): Promise<LotOqcDefectLotView> {
  const { lot } = at;
  const made = await splitLotWithin(tx, {
    parentLotId: lot.lot_id, qty: removal.qty, sourceTypeCode: OQC_REMOVAL_SPLIT_SOURCE, sourceId: at.resultId,
    sourceEventTypeCode: RESULT_SOURCE, sourceEventId: at.resultId, occurredAt: at.at, createdBy: null,
  });
  await exchangeLotStockWithin(tx, deps.posting, {
    lotId: lot.lot_id, locationId: removal.locationId, removedQty: removal.qty, defectLotId: made.lotId, refills: removal.refills, uomId: lot.uom_id,
    businessDate: removal.businessDate, occurredAt: at.at, sourceDocumentTypeCode: RESULT_SOURCE, sourceDocumentId: at.resultId,
    transactionNo: `${at.resultNo}-X`,
  });
  const nonconformanceId = await openLotOqcNonconformanceWithin(tx, {
    nonconformanceNo: at.nonconformanceNo, title: DEFECT_POOL_TITLE, requestId: at.requestId, resultId: at.resultId,
    lot: { ...lot, lot_id: made.lotId }, qty: removal.qty, at: at.at,
  });
  if (nonconformanceId === null) throw new Error(`새 불량 LOT 에 열린 부적합이 이미 있다: ${made.lotNo}`);
  // 나눈 LOT 은 원래 LOT 의 상태(정상)로 태어난다 — 불량으로 옮겨야 처분 전에 쓰이지 않는다.
  await deps.qualities.moveWithin(tx, [made.lotId], 'disposition-sort-defect', {
    changedWorkerId: at.workerId, changedAt: at.at, sourceDocumentTypeCode: 'NONCONFORMANCE', sourceDocumentId: nonconformanceId,
  });
  await tx.lot_oqc_removal.create({ data: {
    inspection_result_id: at.resultId, lot_id: lot.lot_id, location_id: removal.locationId, defect_lot_id: made.lotId,
    removed_qty: removal.qty, uom_id: lot.uom_id,
    lot_oqc_refill: { create: removal.refills.map((row) => ({ source_lot_id: row.lotId, source_location_id: row.locationId, refill_qty: row.qty })) },
  } });
  return { lotId: Number(made.lotId), lotNo: made.lotNo, qty: removal.qty.toNumber(), nonconformanceNo: at.nonconformanceNo };
}
