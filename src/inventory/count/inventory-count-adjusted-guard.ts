import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import type { InventoryCountLineUpsert, PreparedLines } from './inventory-count-update.service';

type ExistingLine = Prisma.inventory_count_lineGetPayload<object>;
export type AdjustedLines = Map<bigint, string>;

/** 취소되지 않은 재고조정 줄이 걸린 실사 줄 → 「품목코드 · LOT」. */
export async function adjustedLinesOf(
  tx: Prisma.TransactionClient,
  existing: ExistingLine[],
): Promise<AdjustedLines> {
  if (existing.length === 0) return new Map();
  const rows = await tx.inventory_adjustment_line.findMany({
    where: {
      inventory_count_line_id: { in: existing.map((line) => line.inventory_count_line_id) },
      inventory_adjustment: { status_code: { not: 'CANCELLED' } },
    },
    select: {
      inventory_count_line_id: true,
      item: { select: { item_code: true } },
      lot: { select: { lot_no: true } },
    },
  });
  return new Map(rows.flatMap((row) => row.inventory_count_line_id === null ? [] : [[
    row.inventory_count_line_id,
    row.lot === null ? row.item.item_code : `${row.item.item_code} · ${row.lot.lot_no}`,
  ] as const]));
}

/**
 * 조정이 걸린 실사 줄은 수량 · 사유를 바꾸거나 빼고 보낼 수 없다 — 조정은 그 차이로 이미
 * 재고를 움직였거나(전기) 움직일 것이라(등록 · 결재), 실사 값만 바뀌면 둘이 어긋난 채 마감된다.
 * 위치 단위 저장이라 같은 값은 늘 함께 오므로 통과시키되, 쓰지 않아 계수 기록을 보존한다.
 * 사유를 생략한 줄은 저장된 사유를 유지하는 것으로 본다(prepareLines 가 그 값을 담는다).
 */
export function guardAdjustedLines(
  existing: ExistingLine[],
  input: InventoryCountLineUpsert[],
  prepared: PreparedLines,
  adjusted: AdjustedLines,
): PreparedLines['updates'] {
  if (adjusted.size === 0) return prepared.updates;
  const qtyMessage = (label: string): string =>
    `차이 조정이 등록된 줄은 실사 수량을 바꿀 수 없습니다. 수량이 틀렸으면 재고조정에서 바로잡으세요. (${label})`;
  const reasonMessage = (label: string): string =>
    `차이 조정이 등록된 줄은 차이 사유를 바꿀 수 없습니다. 사유는 재고조정에서 바로잡으세요. (${label})`;
  const byId = new Map(existing.map((line) => [line.inventory_count_line_id, line]));
  const errors: ErrorItem[] = [];
  for (const id of prepared.omittedIds) {
    const label = adjusted.get(id);
    if (label !== undefined && byId.get(id)?.counted === true) {
      errors.push(field('lines', ERROR_CODE.STATE_LOCKED, qtyMessage(label)));
    }
  }
  const kept = prepared.updates.filter((update) => {
    const label = adjusted.get(update.inventoryCountLineId);
    const before = byId.get(update.inventoryCountLineId);
    if (label === undefined || before === undefined) return true;
    const index = input.findIndex(
      (line) => line.inventoryCountLineId === Number(update.inventoryCountLineId));
    const sameQty = before.counted
      && before.counted_qty.eq(update.data.counted_qty as Prisma.Decimal);
    if (!sameQty) {
      errors.push(field(`lines.${index}.countedQty`, ERROR_CODE.STATE_LOCKED, qtyMessage(label)));
    } else if (before.variance_reason_code !== update.data.variance_reason_code) {
      errors.push(field(`lines.${index}.varianceReasonCode`, ERROR_CODE.STATE_LOCKED, reasonMessage(label)));
    }
    return false;
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return kept;
}
