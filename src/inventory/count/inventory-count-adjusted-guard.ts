import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { CountLineHold, countLineHolds } from '../adjustment/inventory-adjustment-rules';
import type { InventoryCountLineUpsert, PreparedLines } from './inventory-count-update.service';

type ExistingLine = Prisma.inventory_count_lineGetPayload<object>;
export type AdjustedLines = Map<bigint, string>;

export interface CountLineHoldsByState {
  /** 결재 중 · 승인됨(반영 전) 조정이 잡은 줄 → 「품목코드 · LOT」. 종전대로 잠근다. */
  locked: AdjustedLines;
  /** 결재를 올리지 않았거나 반려된 등록 전표가 잡은 줄 → 그 전표. 다시 셀 수 있고, 그 전표 수량을 새 차이로 맞춘다. */
  drafts: Map<bigint, CountLineHold>;
}

/**
 * 실사 줄을 잡은 조정을 상태별로 가른다(omf-all-around#451). 반영된 조정은 줄을 잡지 않아 어느 쪽에도 없다 —
 * 그 줄은 다른 줄처럼 다시 셀 수 있다(장부는 지금 재고로 다시 읽는다 · #411).
 */
export async function adjustedLinesOf(
  tx: Prisma.TransactionClient,
  existing: ExistingLine[],
): Promise<CountLineHoldsByState> {
  const holds = await countLineHolds(tx, existing.map((line) => line.inventory_count_line_id));
  const locked: AdjustedLines = new Map();
  const drafts = new Map<bigint, CountLineHold>();
  for (const [countLineId, hold] of holds) {
    if (hold.state === 'LOCKED') locked.set(countLineId, hold.label);
    else drafts.set(countLineId, hold);
  }
  return { locked, drafts };
}

/**
 * 실사 저장이 손댈 수 있는 등록 전표를 실사 헤더보다 «먼저» 잠근다 — 조정 치환 · 상신 · 반영 쪽이 전표 → 실사 순서로
 * 잠그므로 같은 순서로 서야 서로 기다리다 막히지 않는다. 반영이 먼저 끝나면 그 뒤 읽기는 반영된 상태를 본다.
 */
export async function lockRegisteredAdjustmentsAt(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  inventoryCountId: number,
  locationId: number,
): Promise<void> {
  await tx.$queryRaw`
    SELECT a.inventory_adjustment_id
      FROM inventory.inventory_adjustment a
     WHERE a.status_code = 'REGISTERED'
       AND EXISTS (SELECT 1
                     FROM inventory.inventory_adjustment_line al
                     JOIN inventory.inventory_count_line c ON c.inventory_count_line_id = al.inventory_count_line_id
                    WHERE al.inventory_adjustment_id = a.inventory_adjustment_id
                      AND c.inventory_count_id = ${BigInt(inventoryCountId)}
                      AND c.location_id = ${BigInt(locationId)})
     ORDER BY a.inventory_adjustment_id
       FOR UPDATE OF a`;
}

/**
 * 결재 중 · 승인된 조정이 걸린 실사 줄은 수량 · 사유를 바꾸거나 빼고 보낼 수 없다 — 승인자가 본 차이로 재고를
 * 움직일 것이라, 실사 값만 바뀌면 둘이 어긋난 채 마감된다(omf-all-around#451 — 반영 · 반려 · 결재 전은 다시 셀 수 있다).
 * 위치 단위 저장이라 같은 값은 늘 함께 오므로 통과시키되, 쓰지 않아 계수 기록을 보존한다.
 * 사유를 생략한 줄은 저장된 사유를 유지하는 것으로 본다(prepareLines 가 그 값을 담는다).
 */
export function guardAdjustedLines(
  existing: ExistingLine[],
  input: InventoryCountLineUpsert[],
  prepared: PreparedLines,
  { locked: adjusted, drafts }: CountLineHoldsByState,
): PreparedLines['updates'] {
  if (adjusted.size === 0 && drafts.size === 0) return prepared.updates;
  const qtyMessage = (label: string): string =>
    `차이 조정이 등록된 줄은 실사 수량을 바꿀 수 없습니다. 수량이 틀렸으면 재고조정에서 바로잡으세요. (${label})`;
  const reasonMessage = (label: string): string =>
    `차이 조정이 등록된 줄은 차이 사유를 바꿀 수 없습니다. 사유는 재고조정에서 바로잡으세요. (${label})`;
  const byId = new Map(existing.map((line) => [line.inventory_count_line_id, line]));
  const errors: ErrorItem[] = [];
  // 결재 전 · 반려 전표가 잡은 줄도 빼고 보낼 수는 없다 — 전표가 세지 않은 줄의 차이를 들고 남는다.
  for (const id of prepared.omittedIds) {
    const label = adjusted.get(id) ?? drafts.get(id)?.label;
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
