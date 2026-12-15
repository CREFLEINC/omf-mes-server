import { Prisma } from '@prisma/client';

import { loadStockUomTable, materialRequirements, regrindOf, splitRegrindExpected, stockUomLines } from '../../core/bom';
import { expectedByItem } from '../../core/lot';
import { LotTally, remainingQty } from './close-adjustment/close-adjustment-rules';
import { bomComponents } from './release-plan';

/**
 * 기대 소모(피처 020 FR-002 · R-2) — 그 W/O 생산계획 BOM 의 그 공정 구성품마다 `required_qty × 실적 합 ÷ base_qty`(손실률 안 곱함)를
 * 재고 단위로 바꾸고(줄마다 재고 단위 자릿수 올림 — 배포 때 출고 요청과 같은 `stockUomLines`) 품목으로 합친다. 환산이 없는 품목은 `null`.
 * 최종 마감 때의 BOM 을 읽는다 — 생산 중 BOM 을 고치면 기대도 바뀐다(배포 공지).
 */
export async function expectedConsumption(
  db: Prisma.TransactionClient,
  input: { bomId: bigint | null; baseQty: Prisma.Decimal | null; workOrderTypeCode: string; routingOperationId: bigint; producedTotal: Prisma.Decimal; today: string },
): Promise<Map<bigint, Prisma.Decimal | null>> {
  if (input.bomId === null || input.baseQty === null) return new Map();
  const components = await bomComponents(db, { work_order_type_code: input.workOrderTypeCode, routing_operation_id: input.routingOperationId }, input.bomId);
  const lines = materialRequirements(components, input.producedTotal, input.baseQty);
  if (lines.length === 0) return new Map();
  const table = await loadStockUomTable(db, lines.map((line) => line.item_id), input.today);
  return expectedByItem(stockUomLines(table, lines).map(({ line, conversion }) => ({ itemId: line.item_id, stockQty: conversion.stockQty })));
}

/**
 * 재생재가 섞인 W/O 의 기대 소모 — 신재 기대를 그 W/O 가 가진 양(남은 + 채움 · 최종 마감 대조의 실제 양)의 비율로 신재·재생재에
 * 나눈다(`splitRegrindExpected`). 최종 마감 대조와 반납 여지가 같은 몫을 쓴다.
 */
export async function splitByRegrind(
  db: Prisma.TransactionClient,
  expected: Map<bigint, Prisma.Decimal | null>,
  lots: readonly { itemId: bigint; tally: LotTally }[],
): Promise<Map<bigint, Prisma.Decimal | null>> {
  const pairs = await regrindOf(db, [...expected.keys()]);
  if (pairs.size === 0) return expected;
  const actual = new Map<bigint, Prisma.Decimal>();
  for (const lot of lots) actual.set(lot.itemId, (actual.get(lot.itemId) ?? new Prisma.Decimal(0)).plus(remainingQty(lot.tally)).plus(lot.tally.filled));
  return splitRegrindExpected(expected, actual, pairs);
}
