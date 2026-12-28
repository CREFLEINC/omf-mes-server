import { Prisma } from '@prisma/client';

import { plannedLines } from '../../core/material-issue/planned-stock';

const WORK_ORDER_REQUEST = 'WORK_ORDER';

/**
 * 품목마다 「출고 요청에서 아직 집지 않은 양」(omf-mes-client#2758 · 사용자 결정 2026-12-25). 새로 세지 않고 출고 예정 재고의
 * 줄 예정을 품목으로 더한다 — 대기 · 배포 요청의 `요청 수량 − 집은 양`이고, 재고가 없어 피킹 줄이 안 만들어진 양도 그대로 들어 있다.
 * 창고를 주면 그 창고에서 나가는 요청 전부, 없으면 공장(공장도 없으면 조건에 걸린 품목 전체)의 W/O 요청만이다 — 창고 보충은 자재 창고에서
 * 생산 창고로 옮길 뿐이라 여러 창고를 함께 보면 그 자재를 쓰는 W/O 요청과 두 번 잡힌다(omf-mes-client#3069 · 사용자 승인 2026-12-28).
 */
export async function unpickedRequestQty(
  db: Prisma.TransactionClient,
  scope: { plantId?: bigint; warehouseId?: number; itemIds?: bigint[] },
): Promise<Map<bigint, Prisma.Decimal>> {
  const lines = await plannedLines(db, {
    ...(scope.warehouseId === undefined ? { requestTypeCode: WORK_ORDER_REQUEST } : { warehouseIds: [BigInt(scope.warehouseId)] }),
    ...(scope.plantId === undefined ? {} : { plantId: scope.plantId }),
    ...(scope.itemIds === undefined ? {} : { itemIds: scope.itemIds }),
  });
  const sums = new Map<bigint, Prisma.Decimal>();
  for (const line of lines) sums.set(line.itemId, (sums.get(line.itemId) ?? new Prisma.Decimal(0)).plus(line.plannedQty));
  return sums;
}
