import { Prisma } from '@prisma/client';

/**
 * 추적이 W/O 를 어떻게 읽는가(피처 017 R-8 · FR-005 · SC-007) — W/O 마다 세 갈래.
 * - FINAL: 최종 마감됨(배포 뒤) — 최종 마감 매칭(계보 줄)만 읽는다.
 * - LEGACY: 017 배포 전에 마감된 W/O — 지금 그대로(계보 줄, 없으면 W/O 단위 폴백).
 * - OPEN: 최종 마감 전 — 그 W/O 자리에서 멈춘다(`NOT_FINALIZED`).
 */
export type WorkOrderTraceState = 'FINAL' | 'LEGACY' | 'OPEN';
export const NOT_FINALIZED = 'NOT_FINALIZED';
const LEGACY = 'LEGACY';

export async function workOrderTraceStates(
  db: Pick<Prisma.TransactionClient, 'work_order_final_close'>, workOrderIds: readonly bigint[],
): Promise<Map<bigint, WorkOrderTraceState>> {
  const ids = [...new Set(workOrderIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.work_order_final_close.findMany({ where: { work_order_id: { in: ids } }, select: { work_order_id: true, method_code: true } });
  const states = new Map<bigint, WorkOrderTraceState>(ids.map((id) => [id, 'OPEN']));
  for (const row of rows) states.set(row.work_order_id, row.method_code === LEGACY ? 'LEGACY' : 'FINAL');
  return states;
}

/** 원시 SQL 식 — W/O(`workOrder` 는 W/O id 를 내는 SQL 식)에 최종 마감 줄이 있는가(LEGACY 포함). */
export function finalizedSql(workOrder: string): string {
  return `EXISTS (SELECT 1 FROM production.work_order_final_close fc WHERE fc.work_order_id = ${workOrder})`;
}

/** 원시 SQL 식 — 017 배포 전에 마감된 W/O(LEGACY) 인가. */
export function legacySql(workOrder: string): string {
  return `EXISTS (SELECT 1 FROM production.work_order_final_close fc WHERE fc.work_order_id = ${workOrder} AND fc.method_code = '${LEGACY}')`;
}
