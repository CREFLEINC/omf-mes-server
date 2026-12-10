import { Prisma } from '@prisma/client';

import { plannedTransferQty, receivedTransferQty, transferKey } from './planned-stock';

const ZERO = new Prisma.Decimal(0);
const PLAN_LIVE = 'PLANNED';
const PICKING_CANCELLED = 'CANCELLED';
const REQUEST_CANCELLED = 'CANCELLED';
/** 앞 W/O 가 이 상태일 때만 잇는다 — 이관을 받을 수 있는 상태(`close-adjustment-transfer.ts` RECEIVABLE)와 같다. */
const SENDING = ['RELEASED', 'IN_PROGRESS', 'SUSPENDED'];
/** 받는 W/O 는 시작 전이어야 한다 — 시작하면 예정을 확정한다(PR ④). */
const RECEIVING = 'RELEASED';

/**
 * W/O 자재 이관 예정(C안 · 사용자 결정 2026-12-10) — 생산 창고 통째 W/O 출고 요청을 배포할 때 부른다.
 * 같은 라인에서 계획 시작이 바로 앞인 W/O(취소 제외 · 같은 시각이면 W/O id 순) 하나가 그 품목으로 남길 양을 이 W/O 몫으로 잡는다.
 * 남길 양 = 앞 W/O 가 가질 양(배정·집은 봉지 + 받은 이관 + 받을 예정 몫 − 이미 보낸 이관) − 앞 W/O 요청량. 앞 W/O 에서 이미 나가는
 * 예정이 있으면 남길 양을 이미 다 잡은 것이라 다시 잡지 않는다(살아 있는 예정은 품목마다 하나).
 * 봉지는 통째로 넘어가므로 이 W/O 소요보다 커도 다 잡는다 — 이 W/O 에서 다시 남는 양은 다음 W/O 의 셈에 들어간다.
 * 잇지 않는 때: 앞 W/O 가 그 품목을 요청하지 않음(사이에 다른 품목 W/O 가 끼면 끊긴다) · 앞 W/O 가 배포·진행·중단이 아님 ·
 * 단위가 다름. 추적 시스템 연동 W/O 는 출고 요청이 없어 저절로 빠진다. 앞 W/O 요청이 아직 대기면 봉지가 배정되지 않아 가질 양에
 * 들지 않으므로, 받은 이관만으로 요청을 넘길 때가 아니면 남길 양이 없다.
 * 여유분은 두지 않는다(사용자 결정) — 모자라면 확정 때 피킹을 다시 낸다(PR ④).
 */
export async function planCarryover(
  tx: Prisma.TransactionClient,
  input: { requestId: bigint; workOrderId: bigint; lines: readonly { itemId: bigint; uomId: bigint }[]; actorId: number | null },
): Promise<void> {
  // 두 W/O 를 FOR SHARE 로 잡고 상태를 다시 읽는다 — 작업 시작·취소·마감·최종 마감(W/O FOR UPDATE 뒤 예정 확정)과 줄을 세워,
  // 확정이 지나간 뒤에 살아 있는 예정이 새로 생기지 않게 한다.
  const [receiver] = await tx.$queryRaw<{ production_line_id: bigint | null; planned_start_at: Date | null; status_code: string }[]>`
    SELECT production_line_id, planned_start_at, status_code FROM production.work_order
     WHERE work_order_id = ${input.workOrderId} FOR SHARE`;
  if (receiver?.production_line_id == null || receiver.planned_start_at === null || receiver.status_code !== RECEIVING) return;
  const start = receiver.planned_start_at;
  const before = await tx.work_order.findFirst({
    where: {
      production_line_id: receiver.production_line_id, status_code: { not: 'CANCELLED' }, work_order_id: { not: input.workOrderId },
      OR: [{ planned_start_at: { lt: start } }, { planned_start_at: start, work_order_id: { lt: input.workOrderId } }],
    },
    orderBy: [{ planned_start_at: 'desc' }, { work_order_id: 'desc' }],
    select: { work_order_id: true },
  });
  if (before === null) return;
  const fromId = before.work_order_id;
  const [sender] = await tx.$queryRaw<{ status_code: string }[]>`
    SELECT status_code FROM production.work_order WHERE work_order_id = ${fromId} FOR SHARE`;
  // 최종 마감 줄은 잠금을 기다린 «뒤»의 새 문장으로 읽는다 — 같은 문장 안의 하위 질의는 기다리기 전 스냅숏을 본다.
  if (!SENDING.includes(sender.status_code) || (await tx.work_order_final_close.count({ where: { work_order_id: fromId } })) > 0) return;
  // 같은 앞 W/O 를 두고 두 배포가 겹치면 하나만 잡는다 — 남길 양을 읽기 전에 줄을 세운다.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`wotp:${fromId}`}, 0))::text`;

  const items = new Map(input.lines.map((line) => [line.itemId, line.uomId]));
  const [senderLines, received, plannedIn, sentOut, plans] = await Promise.all([
    tx.material_issue_request_line.findMany({
      where: { item_id: { in: [...items.keys()] }, material_issue_request: { work_order_id: fromId, status_code: { not: REQUEST_CANCELLED }, closed_at: null } },
      select: {
        item_id: true, uom_id: true, requested_qty: true,
        picking_line: { where: { picking_order: { status_code: { not: PICKING_CANCELLED } } }, select: { planned_qty: true, picked_qty: true } },
      },
    }),
    receivedTransferQty(tx, [fromId]),
    plannedTransferQty(tx, [fromId]),
    tx.work_order_close_adjustment.groupBy({
      by: ['item_id'], where: { work_order_id: fromId, kind_code: 'TRANSFER', cancelled_at: null, item_id: { in: [...items.keys()] } }, _sum: { qty: true },
    }),
    tx.work_order_transfer_plan.findMany({
      where: { status_code: PLAN_LIVE, OR: [{ from_work_order_id: fromId }, { to_work_order_id: input.workOrderId }], item_id: { in: [...items.keys()] } },
      select: { item_id: true },
    }),
  ]);
  for (const [itemId, uomId] of items) {
    const mine = senderLines.filter((line) => line.item_id === itemId);
    if (mine.length === 0 || mine.some((line) => line.uom_id !== uomId)) continue;
    // 받는 쪽에 이미 예정이 있거나(다른 출발 창고 요청의 배포) 앞 W/O 에서 이미 나가는 예정이 있으면 다시 잡지 않는다.
    if (plans.some((plan) => plan.item_id === itemId)) continue;
    const allotted = mine.reduce((sum, line) => sum.plus(line.picking_line.reduce(
      (lineSum, pick) => lineSum.plus(Prisma.Decimal.max(pick.planned_qty, pick.picked_qty)), ZERO)), ZERO);
    const key = transferKey(fromId, itemId, uomId);
    const sent = sentOut.find((row) => row.item_id === itemId)?._sum.qty ?? ZERO;
    const holds = allotted.plus(received.get(key) ?? ZERO).plus(plannedIn.get(key) ?? ZERO).minus(sent);
    const surplus = holds.minus(mine.reduce((sum, line) => sum.plus(line.requested_qty), ZERO));
    if (surplus.lte(0)) continue;
    await tx.work_order_transfer_plan.create({
      data: {
        from_work_order_id: fromId, to_work_order_id: input.workOrderId, item_id: itemId, uom_id: uomId, planned_qty: surplus,
        material_issue_request_id: input.requestId, created_by: input.actorId,
      },
    });
  }
}
