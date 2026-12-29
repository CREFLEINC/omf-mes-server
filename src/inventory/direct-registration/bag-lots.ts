import { Prisma } from '@prisma/client';

import { ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';

/**
 * 생산창고 재고는 봉지 단위로 둔다(사용자 결정 2026-12-16) — 피킹 출고가 소포장 조각 LOT 으로 넣는 것(#1366)과 같은 모양이
 * 되도록, 생산창고에 넣는 자재 LOT 은 포장 수만큼 LOT 을 만든다. 조각마다 원장 · 검사 생략 기록 · 라벨이 따로 생겨
 * 한 반영의 작업량이 LOT 수에 비례한다 — 한 줄은 자재 LOT 만들기와 같은 200, 한 묶음은 5,000줄 반영 실측(#509)에 맞춘 5,000.
 */
export const BAG_LOT_LINE_MAX = 200;
export const BAG_LOT_BATCH_MAX = 5_000;

/** 한 등록이 만들 LOT 수 — 생산창고 · 자재 LOT · 포장을 넣은 줄만 포장 수, 나머지는 1. */
export function lotCountOf(lotTypeCode: string, warehouseTypeCode: string | null, packageCount: number | null): number {
  return lotTypeCode === 'MATERIAL' && warehouseTypeCode === PRODUCTION_WAREHOUSE && packageCount !== null ? packageCount : 1;
}

export function lineLotCountErrors(lotCount: number, fieldName: string, bySize = false): ErrorItem[] {
  if (lotCount <= BAG_LOT_LINE_MAX) return [];
  if (bySize) {
    return [field(fieldName, ERROR_CODE.RANGE, `박스마다 번호를 매기는 품목이라 LOT 이 ${lotCount.toLocaleString('en-US')}개입니다 — 한 줄은 ${String(BAG_LOT_LINE_MAX)}개까지입니다. 수량을 나눠 적으세요.`)];
  }
  return [field(fieldName, ERROR_CODE.RANGE, `생산창고에는 봉지마다 LOT 을 만듭니다 — 포장 수는 ${String(BAG_LOT_LINE_MAX)}까지입니다.`)];
}

export function batchLotCountErrors(lotCount: number): ErrorItem[] {
  if (lotCount <= BAG_LOT_BATCH_MAX) return [];
  return [field('lines', ERROR_CODE.RANGE,
    `이 묶음이 만들 LOT 이 ${lotCount.toLocaleString('en-US')}개입니다 — 한 묶음은 ${BAG_LOT_BATCH_MAX.toLocaleString('en-US')}개까지입니다. 묶음을 나눠 올리세요.`)];
}

export interface LotPiece {
  qty: Prisma.Decimal;
  packageUomId: bigint | null;
  packageCount: number | null;
  qtyPerPackage: Prisma.Decimal | null;
  /** 자재창고 줄만 — 나머지는 박스를 세지 않는다. */
  boxCount?: number;
  qtyPerBox?: Prisma.Decimal;
}

/** 반영이 만들 LOT 들 — 봉지로 나누는 줄은 「봉지 1 × 포장당 수량」 LOT 을 포장 수만큼, 나머지는 줄 그대로 하나. */
export function lotPiecesOf(line: LotPiece & { lotCount: number; pieces?: LotPiece[] | null }): LotPiece[] {
  // 자재창고는 품목의 박스당 수량으로 미리 정한 조각을 그대로 쓴다(`splitPiecesOf`).
  if (line.pieces != null) return line.pieces;
  if (line.lotCount === 1) {
    return [{ qty: line.qty, packageUomId: line.packageUomId, packageCount: line.packageCount, qtyPerPackage: line.qtyPerPackage }];
  }
  const bag = line.qtyPerPackage as Prisma.Decimal;
  return Array.from({ length: line.lotCount }, () => ({ qty: bag, packageUomId: line.packageUomId, packageCount: 1, qtyPerPackage: bag }));
}
