import { Prisma } from '@prisma/client';

import { ConflictException, ERROR_CODE } from '../../../common/errors';

/**
 * 그 현장 반납 가운데 창고가 이미 받은 양. 다 받았으면 409 — 취소할 것이 없다.
 * 창고 입고와 같은 LOT 잠금 뒤에 본다. 입고 줄에 현장 반납 id 가 없어 같은 W/O · LOT 의 앞선 반납부터 받은 것으로 센다(사용자 결정 2026-12-25 · #1855).
 */
export async function receivedOfFieldReturn(tx: Prisma.TransactionClient, id: bigint, lotId: bigint, adjustmentId: bigint): Promise<Prisma.Decimal> {
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lotId} FOR NO KEY UPDATE`;
  // 반납 양도 잠근 뒤에 다시 읽는다 — 먼저 끝난 취소가 이미 줄였을 수 있다.
  const [row] = await tx.$queryRaw<{ received: Prisma.Decimal; all_received: boolean }[]>`
    SELECT GREATEST(s.received, 0) AS received, s.received >= s.qty AS all_received
      FROM (SELECT a.qty,
                   COALESCE((SELECT SUM(r.return_qty) FROM production.material_return_line r
                              JOIN production.material_return m ON m.material_return_id = r.material_return_id
                             WHERE r.work_order_id = ${id} AND r.lot_id = ${lotId} AND m.auto_consumption_id IS NULL), 0)
                 - COALESCE((SELECT SUM(f.qty) FROM production.work_order_close_adjustment f
                             WHERE f.work_order_id = ${id} AND f.lot_id = ${lotId} AND f.kind_code = 'FIELD_RETURN'
                               AND f.cancelled_at IS NULL AND f.work_order_close_adjustment_id < ${adjustmentId}), 0) AS received
              FROM production.work_order_close_adjustment a WHERE a.work_order_close_adjustment_id = ${adjustmentId}) s`;
  if (row.all_received) throw new ConflictException('user', '창고에서 이미 반납 입고한 반납은 취소할 수 없습니다.', { code: ERROR_CODE.STATE_LOCKED });
  return new Prisma.Decimal(row.received);
}

/**
 * 일부만 받은 현장 반납의 취소(사용자 결정 2026-12-26) — 받은 양은 남기고 안 받은 양만 거둔다. 통째로 막으면, 그 봉지가 다른 W/O 로
 * 다시 나간 뒤에는 창고가 나머지를 받을 수도 없어 이 W/O 가 최종 마감을 못 한다.
 * 거둔 양은 취소된 기록 한 줄로 따로 남긴다(처음 등록한 양과 시각을 되짚을 수 있게). 이미 취소됐으면 null.
 */
export async function cancelUnreceived(
  tx: Prisma.TransactionClient, adjustmentId: bigint, received: Prisma.Decimal, cancelledBy: bigint | null,
): Promise<bigint | null> {
  const row = await tx.work_order_close_adjustment.findFirst({ where: { work_order_close_adjustment_id: adjustmentId, cancelled_at: null } });
  if (row === null) return null;
  await tx.work_order_close_adjustment.update({ where: { work_order_close_adjustment_id: adjustmentId }, data: { qty: received } });
  const removed = await tx.work_order_close_adjustment.create({
    data: {
      work_order_id: row.work_order_id, kind_code: row.kind_code, item_id: row.item_id, lot_id: row.lot_id,
      qty: (row.qty as Prisma.Decimal).minus(received), uom_id: row.uom_id, reason_text: row.reason_text,
      terminal_kind_code: row.terminal_kind_code, worker_id: row.worker_id, created_at: row.created_at, created_by: row.created_by,
      cancelled_at: new Date(), cancelled_by: cancelledBy,
    },
  });
  return removed.work_order_close_adjustment_id;
}
