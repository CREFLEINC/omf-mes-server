import { Prisma } from '@prisma/client';

import { blockedLotReasons, usableQty } from '../../production/work-order/close-adjustment/close-adjustment-rules';
import { loadIssuedLotsMany } from '../../production/work-order/issued-lots';

const ZERO = new Prisma.Decimal(0);
const RUNNING = ['RELEASED', 'IN_PROGRESS', 'SUSPENDED'];
const ENDED = ['COMPLETED', 'CLOSED'];
/** 2026-12-23 ~ 2027-01-01 에 투입 스캔이 만든 출고 요청의 비고 — 지금은 만들지 않지만 남아 있다. */
export const AUTO_ISSUE_REMARK = '투입 스캔으로 자동 출고';

/** W/O 의 라인과 그 라인에서의 차례 — 계획 시작 순, 같으면 W/O id 순(이관 예정과 같다). */
export interface LineTurn {
  workOrderId: bigint;
  lineId: bigint | null;
  startsAt: Date | null;
}

export type Leftover = LineTurn & { itemId: bigint; qty: Prisma.Decimal };

/** `a` 가 같은 라인에서 `b` 보다 먼저인가. 계획 시작이 없으면 맨 뒤다. */
export function isEarlier(a: LineTurn, b: LineTurn): boolean {
  const [x, y] = [a.startsAt?.getTime() ?? Infinity, b.startsAt?.getTime() ?? Infinity];
  return a.lineId !== null && a.lineId === b.lineId && (x === y ? a.workOrderId < b.workOrderId : x < y);
}

export async function lineTurns(db: Prisma.TransactionClient, workOrderIds: readonly bigint[]): Promise<Map<bigint, LineTurn>> {
  const rows = await db.work_order.findMany({
    where: { work_order_id: { in: [...new Set(workOrderIds)] } }, select: { work_order_id: true, production_line_id: true, planned_start_at: true },
  });
  return new Map(rows.map((row) => [row.work_order_id, { workOrderId: row.work_order_id, lineId: row.production_line_id, startsAt: row.planned_start_at }]));
}

/**
 * 그 라인의 W/O 마다 다 쓰고 라인에 남길 양(사용자 결정 2026-12-28) = 라인에 가진 양(받은 이관 포함 · 반납 · 폐기 · 퍼지 · 보낸 이관 제외) − 요청량.
 * 보류 · 불량 · 검사 대기 LOT 은 뒤 W/O 가 쓸 수 없어 가진 양에서 뺀다. 투입 스캔이 만든 요청은 봉지 양이라 필요량으로 세지 않는다.
 * 완료·마감한 W/O 는 남은 자재를 아직 넘기지 않은 것(살아 있는 이관 예정)만 본다 — 정리를 마친 뒤에는 실제 이관이 말한다.
 */
export async function lineLeftovers(db: Prisma.TransactionClient, lineIds: readonly bigint[], itemIds: readonly bigint[]): Promise<Leftover[]> {
  if (lineIds.length === 0 || itemIds.length === 0) return [];
  const rows = await db.work_order.findMany({
    where: {
      production_line_id: { in: [...new Set(lineIds)] }, work_order_final_close: { is: null },
      OR: [{ status_code: { in: RUNNING } }, { status_code: { in: ENDED }, work_order_transfer_plan_from: { some: { status_code: 'PLANNED' } } }],
    },
    select: { work_order_id: true },
  });
  const ids = rows.map((row) => row.work_order_id);
  const [turns, issued, requested] = await Promise.all([
    lineTurns(db, ids),
    loadIssuedLotsMany(db, ids),
    db.material_issue_request_line.findMany({
      where: {
        item_id: { in: [...itemIds] },
        material_issue_request: {
          work_order_id: { in: ids }, request_type_code: 'WORK_ORDER', status_code: { not: 'CANCELLED' }, OR: [{ remarks: null }, { remarks: { not: AUTO_ISSUE_REMARK } }],
        },
      },
      select: { item_id: true, requested_qty: true, material_issue_request: { select: { work_order_id: true } } },
    }),
  ]);
  const wanted = new Set(itemIds);
  const held = [...issued.values()].flatMap((facts) => facts.lots.filter((lot) => wanted.has(lot.itemId)).map((lot) => ({ ...lot, workOrderId: facts.workOrderId })));
  const blocked = await blockedLotReasons(db, [...new Set(held.map((lot) => lot.lotId))]);
  const left = new Map<string, Leftover>();
  for (const lot of held) {
    if (blocked.has(lot.lotId)) continue;
    const key = `${lot.workOrderId}:${lot.itemId}`;
    const turn = turns.get(lot.workOrderId) as LineTurn;
    left.set(key, { ...turn, itemId: lot.itemId, qty: (left.get(key)?.qty ?? ZERO).plus(usableQty(lot.tally)) });
  }
  for (const line of requested) {
    const row = left.get(`${line.material_issue_request.work_order_id}:${line.item_id}`);
    if (row !== undefined) row.qty = row.qty.minus(line.requested_qty);
  }
  return [...left.values()].filter((row) => row.qty.gt(0));
}
