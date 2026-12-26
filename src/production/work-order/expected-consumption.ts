import { Prisma } from '@prisma/client';

import { loadStockUomTable, materialRequirements, regrindOf, splitRegrindExpected, stockUomLines } from '../../core/bom';
import { expectedByItem } from '../../core/lot';
import { LotTally, remainingQty } from './close-adjustment/close-adjustment-rules';
import { bomComponentsMany } from './release-plan';

/**
 * 기대 소모(피처 020 FR-002 · R-2) — 그 W/O 생산계획 BOM 의 그 공정 구성품마다 `required_qty × 실적 합 ÷ base_qty`(손실률 안 곱함)를
 * 재고 단위로 바꾸고(줄마다 재고 단위 자릿수 올림 — 배포 때 출고 요청과 같은 `stockUomLines`) 품목으로 합친다. 환산이 없는 품목은 `null`.
 * 최종 마감 때의 BOM 을 읽는다 — 생산 중 BOM 을 고치면 기대도 바뀐다(배포 공지).
 */
export async function expectedConsumption(db: Prisma.TransactionClient, input: ExpectedInput): Promise<Map<bigint, Prisma.Decimal | null>> {
  return (await expectedConsumptionMany(db, [input]))[0];
}

export interface ExpectedInput {
  bomId: bigint | null; baseQty: Prisma.Decimal | null; workOrderTypeCode: string; routingOperationId: bigint; producedTotal: Prisma.Decimal; today: string;
}

/** `expectedConsumption` 을 여러 W/O 에 한 번에 — 보낸 순서대로 낸다. */
export async function expectedConsumptionMany(
  db: Prisma.TransactionClient, inputs: readonly ExpectedInput[],
): Promise<Map<bigint, Prisma.Decimal | null>[]> {
  const planned = inputs.flatMap((input, index) => (input.bomId === null || input.baseQty === null ? [] : [{ ...input, index, bomId: input.bomId, baseQty: input.baseQty }]));
  const result = inputs.map(() => new Map<bigint, Prisma.Decimal | null>());
  if (planned.length === 0) return result;
  const components = await bomComponentsMany(db, planned.map((input) => ({
    work_order_type_code: input.workOrderTypeCode, routing_operation_id: input.routingOperationId, bom_id: input.bomId,
  })));
  const lines = planned.map((input, i) => ({ ...input, lines: materialRequirements(components[i], input.producedTotal, input.baseQty) })).filter((row) => row.lines.length > 0);
  // 환산 유효일이 공장 현지 오늘이라 날마다 표 하나다.
  for (const today of new Set(lines.map((row) => row.today))) {
    const mine = lines.filter((row) => row.today === today);
    const table = await loadStockUomTable(db, mine.flatMap((row) => row.lines.map((line) => line.item_id)), today);
    for (const row of mine) {
      result[row.index] = expectedByItem(stockUomLines(table, row.lines).map(({ line, conversion }) => ({ itemId: line.item_id, stockQty: conversion.stockQty })));
    }
  }
  return result;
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
  return regrindShare(await regrindOf(db, [...expected.keys()]), expected, lots);
}

/** `splitByRegrind` 의 셈 — `regrindToVirgin` 을 미리 읽은 자리(W/O 여럿)가 쓴다. */
export function regrindShare(
  regrindToVirgin: ReadonlyMap<bigint, bigint>, expected: Map<bigint, Prisma.Decimal | null>, lots: readonly { itemId: bigint; tally: LotTally }[],
): Map<bigint, Prisma.Decimal | null> {
  const pairs = new Map([...regrindToVirgin].filter(([, virgin]) => expected.has(virgin)));
  if (pairs.size === 0) return expected;
  const actual = new Map<bigint, Prisma.Decimal>();
  for (const lot of lots) actual.set(lot.itemId, (actual.get(lot.itemId) ?? new Prisma.Decimal(0)).plus(remainingQty(lot.tally)).plus(lot.tally.filled));
  return splitRegrindExpected(expected, actual, pairs);
}
