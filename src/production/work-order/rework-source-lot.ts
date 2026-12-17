import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { ACTIVE_RESULT_WHERE } from './work-order-progress';

/**
 * 원래 LOT 을 그대로 쓰는 재작업 W/O 인가(사용자 결정 2026-12-17) — OQC 불합격(생산 창고 OQC · 출하검사 불합격 교체)에서 난 것만이다.
 * 그 LOT 의 재고는 창고에 남아 있어, 새 생산 LOT 을 만들어 양품을 넣으면 같은 제품이 두 번 잡힌다.
 */
export async function keepsReworkSourceLot(db: Pick<Prisma.TransactionClient, 'work_order'>, workOrderId: bigint): Promise<boolean> {
  return (await db.work_order.count({
    where: {
      work_order_id: workOrderId, work_order_type_code: 'REWORK', rework_source_lot_id: { not: null },
      nonconformance_work_order_rework_source_nonconformance_idTononconformance: { inspection_request: { inspection_type_code: 'OQC' } },
    },
  })) > 0;
}

/**
 * 원래 LOT 을 쓰는 재작업 W/O 의 실적 합은 지시수량을 넘지 못한다 — 손볼 제품이 그만큼뿐이다. W/O 를 잠근 뒤 부른다.
 * 정정이면 `replacingResultId` 의 원본을 빼고 센다.
 */
export async function assertReworkResultQty(
  tx: Prisma.TransactionClient,
  input: { workOrderId: bigint; uomId: bigint; quantities: Record<string, number>; replacingResultId?: bigint },
): Promise<void> {
  const workOrder = await tx.work_order.findUniqueOrThrow({ where: { work_order_id: input.workOrderId }, select: { order_qty: true, uom_id: true } });
  if (workOrder.uom_id !== input.uomId) {
    throw one(field('uomId', ERROR_CODE.INVALID, '재작업 실적의 단위는 W/O 단위와 같아야 합니다.'));
  }
  const { _sum: sum } = await tx.production_result.aggregate({
    where: {
      work_order_id: input.workOrderId, ...ACTIVE_RESULT_WHERE,
      ...(input.replacingResultId === undefined ? {} : { production_result_id: { not: input.replacingResultId } }),
    },
    _sum: { good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true },
  });
  const recorded = Object.values(sum).reduce<Prisma.Decimal>((acc, qty) => acc.plus(qty ?? 0), new Prisma.Decimal(0));
  const total = Object.values(input.quantities).reduce((acc, qty) => acc.plus(qty), recorded);
  if (total.greaterThan(workOrder.order_qty)) {
    const left = workOrder.order_qty.minus(recorded).toString();
    throw one(field('goodQty', ERROR_CODE.RANGE, `재작업 실적은 W/O 수량을 넘을 수 없습니다. 더 등록할 수 있는 수량은 ${left}입니다.`));
  }
}
