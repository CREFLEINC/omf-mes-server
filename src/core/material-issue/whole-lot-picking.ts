import { Prisma } from '@prisma/client';

import { PICKABLE_BALANCE, PickingHandoverNotifier } from '../picking';

/**
 * 통째 지시서와 품목 단위 지시서(`itemLevel` · `:pick-item`)는 머리만 낸다(품목 단위 피킹 1단계 ③ · 사용자 결정 2026-12-14). 무엇을 집을지는 지시서가 정하지 않는다 — 품목·남은 양은
 * 요청 줄에서 계산하고, 피킹 줄은 작업자가 LOT 을 찍을 때 생긴다(`:pick-lot`). 재고가 없어도 낸다 — 들어오면 바로 집는다.
 * 요청이 열려 있고 남은 양이 있는 동안 열린 통째 지시서는 늘 하나다(배포 · 완료 뒤 · 넘김 취소 · 요청 수정이 이 함수를 탄다).
 *
 * ⛔ 채번은 하지 않는다 — 호출자가 트랜잭션 밖에서 받아 넘긴다.
 */
export async function openWholeLotPicking(
  tx: Prisma.TransactionClient,
  notifier: PickingHandoverNotifier,
  input: {
    pickingOrderNo: string; itemLevel?: boolean; requestId: bigint; issueRequestNo: string; warehouseId: bigint; workOrderId: bigint | null;
    assignedWorkerId: bigint | null; itemIds: readonly bigint[]; zaloNotBefore?: Date;
  },
  appUserId: number | null,
): Promise<bigint> {
  const order = await tx.picking_order.create({
    data: {
      picking_order_no: input.pickingOrderNo, picking_type_code: 'MATERIAL', source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
      source_document_id: input.requestId, warehouse_id: input.warehouseId, status_code: 'REGISTERED', whole_lot: input.itemLevel !== true, item_level: input.itemLevel === true,
      assigned_worker_id: input.assignedWorkerId, created_by: appUserId,
    },
    select: { picking_order_id: true },
  });
  await notifyIfStocked(tx, notifier, { pickingOrderId: order.picking_order_id, warehouseId: input.warehouseId }, input);
  return order.picking_order_id;
}

/**
 * T2 피킹 알림 — 그 창고에 품목의 집을 수 있는 재고가 있을 때만. 지시서마다 한 번이다(알림이 같은 지시서는 다시 쓰지 않는다) — 재고 없이
 * 낸 지시서는 보충을 수령할 때 이 함수로 알린다.
 */
export async function notifyIfStocked(
  tx: Prisma.TransactionClient,
  notifier: PickingHandoverNotifier,
  order: { pickingOrderId: bigint; warehouseId: bigint },
  input: { requestId: bigint; issueRequestNo: string; workOrderId: bigint | null; itemIds: readonly bigint[]; zaloNotBefore?: Date },
): Promise<void> {
  if (input.itemIds.length === 0) return;
  const stocked = await tx.inventory_balance.count({ where: { ...PICKABLE_BALANCE, warehouse_id: order.warehouseId, item_id: { in: [...input.itemIds] } } });
  if (stocked === 0) return;
  await notifier.notify(tx, [{ pickingOrderId: order.pickingOrderId, warehouseId: order.warehouseId, lineCount: input.itemIds.length }], {
    workOrderId: input.workOrderId,
    issueRequest: { id: input.requestId, no: input.issueRequestNo },
    ...(input.zaloNotBefore === undefined ? {} : { zaloNotBefore: input.zaloNotBefore }),
  });
}
