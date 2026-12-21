import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

const PENDING = 'PENDING';
const CANCELLED = 'CANCELLED';
const ZERO = new Prisma.Decimal(0);

/** 재고가 떠난 자리 — 그 LOT 이 빠진 출발 위치. */
export interface StockDeparture {
  lotId: bigint;
  locationId: bigint;
}

/**
 * 재고가 출발 위치를 떠난 «뒤»(같은 트랜잭션 · 전기 다음)에 그 LOT·위치의 시작 안 한 적치 지시를 남은 재고에 맞춘다
 * (12-13 전 과정 점검 S-2 · 사용자 결정 2026-12-13). 적치 대기에서 적치 전에 바로 내보내면 적치 일도 끝난다.
 * - 남은 재고가 0 이면 원천(입고·현장 수령·반납)을 가리지 않고 닫는다 — 옮길 물건이 없다.
 * - 남으면 입고 원천 지시의 수량만 남은 양으로 줄인다. 입고 원천은 완료 때 지시 수량 그대로 옮기고, 다른 원천은
 *   완료 때 이미 남은 만큼만 옮긴다(`putaway-complete.service.ts`).
 */
export async function settlePutawayTasks(tx: Tx, departures: readonly StockDeparture[], appUserId: number | null | undefined): Promise<void> {
  if (departures.length === 0) return;
  const tasks = await tx.putaway_task.findMany({
    where: { status_code: PENDING, OR: departures.map((d) => ({ lot_id: d.lotId, from_location_id: d.locationId })) },
    select: { putaway_task_id: true, lot_id: true, from_location_id: true, task_qty: true, goods_receipt_line_id: true },
  });
  if (tasks.length === 0) return;

  const places = [...new Map(tasks.map((t) => [`${t.lot_id}:${t.from_location_id}`, { lot_id: t.lot_id, location_id: t.from_location_id }])).values()];
  const balances = await tx.inventory_balance.groupBy({
    by: ['lot_id', 'location_id'],
    // 이동 중 행은 그 자리에 남은 재고가 아니다.
    where: { OR: places, inventory_status_code: { not: 'IN_TRANSIT' } },
    _sum: { on_hand_qty: true },
  });
  const remainingAt = new Map(balances.map((b) => [`${b.lot_id}:${b.location_id}`, b._sum.on_hand_qty ?? ZERO]));

  const updatedBy = appUserId == null ? null : BigInt(appUserId);
  const emptied: bigint[] = [];
  for (const task of tasks) {
    const remaining = remainingAt.get(`${task.lot_id}:${task.from_location_id}`) ?? ZERO;
    if (remaining.lte(0)) {
      emptied.push(task.putaway_task_id);
    } else if (task.goods_receipt_line_id !== null && task.task_qty.gt(remaining)) {
      // 상태를 다시 건다 — 그사이 완료된 지시는 건드리지 않는다.
      await tx.putaway_task.updateMany({
        where: { putaway_task_id: task.putaway_task_id, status_code: PENDING },
        data: { task_qty: remaining, updated_by: updatedBy, version_no: { increment: 1 } },
      });
    }
  }
  if (emptied.length === 0) return;
  await tx.putaway_task.updateMany({
    where: { putaway_task_id: { in: emptied }, status_code: PENDING },
    data: { status_code: CANCELLED, updated_by: updatedBy, version_no: { increment: 1 } },
  });
}

/**
 * 취소한 입고에서 생긴 시작 안 한 적치 지시를 닫는다 — 옮길 물건이 없다(사용자 결정 2026-12-20). 그 입고의 지시만 닫는다:
 * 같은 LOT 을 나눠 넣은 다른 입고의 지시는 그 몫의 재고가 남아 있다.
 */
export async function cancelReceiptPutawayTasks(tx: Tx, goodsReceiptId: bigint, appUserId: number): Promise<void> {
  await tx.putaway_task.updateMany({
    where: { goods_receipt_line: { goods_receipt_id: goodsReceiptId }, status_code: PENDING },
    data: { status_code: CANCELLED, updated_by: BigInt(appUserId), version_no: { increment: 1 } },
  });
}
