import type { Prisma } from '@prisma/client';

import { CONSUMPTION_TYPE_CANCEL } from '../../core/lot/counted-consumption';
import { CONSUMPTION_STATUS } from '../material-consumption/material-consumption.constants';
import { ACTIVE_RESULT_WHERE, CANCELLED_RESULT_WHERE } from './work-order-progress';

/** 이 W/O 들에 취소하지 않은 투입(자재·반제품)이 있나 — W/O 취소와 편성 수정이 같은 기준으로 막는다. */
export async function hasLiveInputs(db: Pick<Prisma.TransactionClient, 'material_consumption'>, workOrderIds: readonly bigint[]): Promise<boolean> {
  if (workOrderIds.length === 0) return false;
  const inputs = await db.material_consumption.count({
    where: { work_order_id: { in: [...workOrderIds] }, status_code: CONSUMPTION_STATUS, NOT: { consumption_type_code: CONSUMPTION_TYPE_CANCEL } },
  });
  return inputs > 0;
}

/**
 * 이 W/O 들에 취소하지 않은 퍼지가 있나(결함 10) — W/O 취소와 편성 수정이 막는다. 퍼지는 실제로 버린 자재라 취소된 W/O 에 남으면
 * 최종 마감이 없어 장부에서 빠지지 않는다. 함께 취소하지 않는다 — 실제로 버렸으면 마감으로 끝낸다.
 */
export async function hasLivePurges(db: Pick<Prisma.TransactionClient, 'material_purge'>, workOrderIds: readonly bigint[]): Promise<boolean> {
  if (workOrderIds.length === 0) return false;
  return (await db.material_purge.count({ where: { work_order_id: { in: [...workOrderIds] }, cancelled_at: null } })) > 0;
}

/**
 * 작업 시작 없이 실적만 올린 진행 중 W/O — 첫 실적이 진행 중으로 옮겼다. 취소할 작업 시작이 없으므로 W/O 취소·편성 수정·계획 밀기는
 * 이 W/O 를 배포 W/O 처럼 투입·실적으로 판정한다.
 */
export async function startedByResultOnly(db: Pick<Prisma.TransactionClient, 'work_order'>, workOrderIds: readonly bigint[]): Promise<Set<bigint>> {
  if (workOrderIds.length === 0) return new Set();
  const rows = await db.work_order.findMany({
    where: {
      work_order_id: { in: [...workOrderIds] }, status_code: 'IN_PROGRESS', work_session: { none: {} }, production_result: { some: ACTIVE_RESULT_WHERE },
    },
    select: { work_order_id: true },
  });
  return new Set(rows.map((row) => row.work_order_id));
}

/**
 * 실적이 있는 W/O — W/O 취소·편성 수정·계획 밀기가 같은 기준으로 막는다(사용자 결정 2026-12-17). 정정된 원본은 빼고 잎만 본다.
 * 관리웹 수동 실적은 배포 상태에서도 들어오므로 상태만으로는 가를 수 없다. 취소한 실적(모두 0 인 잎)은 실적 없는 것으로 본다(사용자 결정 2026-12-21).
 */
export async function workOrdersWithResults(db: Pick<Prisma.TransactionClient, 'production_result'>, workOrderIds: readonly bigint[]): Promise<Set<bigint>> {
  if (workOrderIds.length === 0) return new Set();
  const rows = await db.production_result.groupBy({
    by: ['work_order_id'],
    where: { work_order_id: { in: [...workOrderIds] }, ...ACTIVE_RESULT_WHERE, NOT: CANCELLED_RESULT_WHERE },
  });
  return new Set(rows.map((row) => row.work_order_id));
}
