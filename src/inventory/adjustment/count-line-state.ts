import { Prisma } from '@prisma/client';

import { APPROVAL_TYPE, REGISTERED, TARGET_TYPE } from './inventory-adjustment-rules';

/*
 * 실사 줄과 조정 전표의 관계를 읽는 질의(omf-all-around#451) — 어느 등록 전표가 줄을 잡았는지(`countLineHolds`),
 * 센 뒤 반영된 조정이 차이를 맞췄는지(`POSTED_SINCE_COUNT` · `postedCountLines`).
 */

/**
 * 실사 줄을 다시 셀 수 없게 잠근 까닭(계약 `InventoryCountLine.adjustmentLockCode`) — 결재 중 · 승인됨(반영 전).
 * 결재 전 · 반려 · 반영 전표만 걸린 줄은 잠그지 않아 `null` 이다.
 */
export type AdjustmentLockCode = 'APPROVAL_PENDING' | 'APPROVED_NOT_POSTED';

/** 실사 줄을 잡은 조정 — 결재 중 · 승인됨(반영 전)은 `LOCKED`, 결재를 올리지 않았거나 반려된 등록 전표는 `DRAFT`. */
export interface CountLineHold {
  state: 'LOCKED' | 'DRAFT';
  /** `LOCKED` 일 때 그 까닭 — `DRAFT` 는 `null`. */
  lockCode: AdjustmentLockCode | null;
  inventoryAdjustmentId: bigint;
  inventoryAdjustmentNo: string;
  label: string;
}

/**
 * 실사 줄을 «잡고 있는» 조정 전표(omf-all-around#451) — 등록 상태의 전표다. 반영된 전표는 이미 재고를 맞춰 잡지 않는다.
 * 결재 판정은 `assertApproved` 와 같이 요청 전부를 본다 — 진행 중이나 승인이 하나라도 있으면 `LOCKED`, 없거나 반려뿐이면
 * `DRAFT`(다시 세면 그 전표 수량을 맞추고, 반려 전표는 맞춘 수량으로 다시 상신한다).
 * 한 줄을 여럿이 잡으면 `LOCKED` 가 이긴다.
 */
export async function countLineHolds(
  tx: Pick<Prisma.TransactionClient, 'inventory_adjustment_line' | 'approval_request'>,
  countLineIds: bigint[],
  exceptAdjustmentId?: number,
): Promise<Map<bigint, CountLineHold>> {
  if (countLineIds.length === 0) return new Map();
  const rows = await tx.inventory_adjustment_line.findMany({
    where: {
      inventory_count_line_id: { in: countLineIds },
      inventory_adjustment: { status_code: REGISTERED },
      ...(exceptAdjustmentId === undefined ? {} : { inventory_adjustment_id: { not: BigInt(exceptAdjustmentId) } }),
    },
    select: {
      inventory_count_line_id: true,
      inventory_adjustment_id: true,
      inventory_adjustment: { select: { inventory_adjustment_no: true } },
      item: { select: { item_code: true } },
      lot: { select: { lot_no: true } },
    },
  });
  if (rows.length === 0) return new Map();
  const requests = await tx.approval_request.findMany({
    where: {
      target_type_code: TARGET_TYPE,
      approval_type_code: APPROVAL_TYPE,
      target_id: { in: [...new Set(rows.map((row) => row.inventory_adjustment_id))] },
    },
    select: { target_id: true, status_code: true },
  });
  // 진행 중이 승인보다 앞선다 — 승인이 하나라도 진행 중 요청과 함께 있으면 아직 결재 중이다.
  const lockCodeOf = (adjustmentId: bigint): AdjustmentLockCode | null => {
    const statuses = requests.filter((request) => request.target_id === adjustmentId).map((request) => request.status_code);
    if (statuses.includes('PENDING')) return 'APPROVAL_PENDING';
    if (statuses.includes('APPROVED')) return 'APPROVED_NOT_POSTED';
    return null;
  };
  const holds = new Map<bigint, CountLineHold>();
  for (const row of rows) {
    if (row.inventory_count_line_id === null) continue;
    if (holds.get(row.inventory_count_line_id)?.state === 'LOCKED') continue;
    const lockCode = lockCodeOf(row.inventory_adjustment_id);
    holds.set(row.inventory_count_line_id, {
      state: lockCode === null ? 'DRAFT' : 'LOCKED',
      lockCode,
      inventoryAdjustmentId: row.inventory_adjustment_id,
      inventoryAdjustmentNo: row.inventory_adjustment.inventory_adjustment_no,
      label: row.lot === null ? row.item.item_code : `${row.item.item_code} · ${row.lot.lot_no}`,
    });
  }
  return holds;
}

/**
 * 「마지막으로 센 뒤 반영된 조정 `a` 가 실사 줄 `c` 의 지금 차이를 맞췄다」(omf-all-around#451) — 그 차이는 끝났다.
 * 두 시각 모두 서버(DB) 시계다 — 반영은 조정 헤더 `updated_at`(반영이 등록 전표의 마지막 쓰기), 센 때는 실사 줄 `updated_at`
 * (서버가 다시 센 시각 · `counted_at` 은 단말이 보낸 업무 시각이라 쓰지 않는다).
 * 차이 조정 목록(`varianceLineStates.done`)과 등록 · 치환 검사(`assertCountLinesFree`)가 같은 조건을 쓴다.
 */
export const POSTED_SINCE_COUNT = Prisma.sql`
  a.status_code = 'POSTED'
  AND a.updated_at >= c.updated_at
  AND (SELECT SUM(same.adjustment_qty)
         FROM inventory.inventory_adjustment_line same
        WHERE same.inventory_adjustment_id = a.inventory_adjustment_id
          AND same.inventory_count_line_id = c.inventory_count_line_id) = c.variance_qty`;

/** 센 뒤 반영된 조정이 이미 차이를 맞춘 실사 줄 → 그 전표 번호 · 「품목코드 · LOT」. */
export async function postedCountLines(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  countLineIds: bigint[],
): Promise<Map<bigint, { inventoryAdjustmentNo: string; label: string }>> {
  const rows = await tx.$queryRaw<{
    inventory_count_line_id: bigint;
    inventory_adjustment_no: string;
    item_code: string;
    lot_no: string | null;
  }[]>`
    SELECT DISTINCT ON (c.inventory_count_line_id)
           c.inventory_count_line_id, a.inventory_adjustment_no, i.item_code, l.lot_no
      FROM inventory.inventory_count_line c
      JOIN inventory.inventory_adjustment_line al ON al.inventory_count_line_id = c.inventory_count_line_id
      JOIN inventory.inventory_adjustment a ON a.inventory_adjustment_id = al.inventory_adjustment_id
      JOIN mdm.item i ON i.item_id = c.item_id
      LEFT JOIN trace.lot l ON l.lot_id = c.lot_id
     WHERE c.inventory_count_line_id = ANY(${countLineIds}::bigint[])
       AND ${POSTED_SINCE_COUNT}
     ORDER BY c.inventory_count_line_id, a.inventory_adjustment_id DESC`;
  return new Map(rows.map((row) => [row.inventory_count_line_id, {
    inventoryAdjustmentNo: row.inventory_adjustment_no,
    label: row.lot_no === null ? row.item_code : `${row.item_code} · ${row.lot_no}`,
  }]));
}
