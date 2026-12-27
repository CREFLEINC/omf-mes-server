import { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** 한 번에 판정할 LOT 수 — 판정(`InboundProgressService.lotsOf`)이 한 문장에 LOT id 를 세 번 싣는데 바인드 변수는 32,767개까지다. */
const LOTS_PER_CHUNK = 5_000;

/**
 * 단계 묶음(라벨·검사·보류·입고·적치)에 들 LOT 이 있을 수 있는 발주만, 한 번에 판정할 만큼씩 나눠 낸다. 끝난 발주까지 LOT 을 모두
 * 모으면 쌓인 만큼 느려지다가 바인드 변수 한도를 넘어 500 이 난다.
 *
 * ⭐ `lotStage` 보다 «넓게» 고른다 — 여기서 빠진 발주는 묶음 수가 0 이 되므로 하나라도 들 수 있으면 남긴다.
 *    - LOT 이 없는 줄(라벨 대기)
 *    - 입고된 양이 LOT 수량보다 적은 LOT — 선별로 떼어 낸 양과 폐기 여부는 `lotsOf` 가 다시 본다
 *    - 선별 자식(`LOT_SPLIT`)이 있는 LOT — 자식의 단계는 여기서 보지 않는다
 *    - 살아 있는 입고가 임시 적치이거나 안 끝난 적치 지시를 가진 LOT
 *    최종 마감된 입하 LOT 이라고 빼지 않는다 — 창고에 넣지 않고 반품한 LOT · 임시 적치로 둔 LOT 은 마감 뒤에도 「적치」 묶음이다.
 */
export async function openInboundOrderChunks(db: Db, purchaseOrderIds: readonly bigint[]): Promise<bigint[][]> {
  if (purchaseOrderIds.length === 0) return [];
  const rows = await db.$queryRaw<{ purchase_order_id: bigint; lots: number }[]>`
    SELECT pol.purchase_order_id, sum(f.lots)::int AS lots
      FROM logistics.purchase_order_line pol
      JOIN logistics.inbound_receipt_po_allocation a ON a.purchase_order_line_id = pol.purchase_order_line_id
      JOIN logistics.inbound_receipt_line irl ON irl.inbound_receipt_line_id = a.inbound_receipt_line_id
      CROSS JOIN LATERAL (
        SELECT count(*) AS lots,
               coalesce(bool_or(
                 l.initial_qty > coalesce(g.received, 0) OR coalesce(g.unfinished, false)
                 OR l.lot_id IN (SELECT c.parent_lot_id FROM trace.lot c WHERE c.source_type_code = 'LOT_SPLIT' AND c.parent_lot_id IS NOT NULL)
               ), true) AS is_open
          FROM (SELECT x.lot_id, x.initial_qty FROM trace.lot x WHERE x.lot_id = irl.lot_id
                UNION ALL
                SELECT x.lot_id, x.initial_qty FROM trace.lot x
                 WHERE irl.lot_id IS NULL AND x.source_type_code = 'INBOUND_RECEIPT_LINE' AND x.source_id = irl.inbound_receipt_line_id) l
          LEFT JOIN LATERAL (
            SELECT sum(grl.receipt_qty) AS received,
                   bool_or(grl.putaway_mode_code = 'TEMPORARY' OR EXISTS (
                     SELECT 1 FROM logistics.putaway_task t
                      WHERE t.goods_receipt_line_id = grl.goods_receipt_line_id AND t.status_code IN ('PENDING', 'COMPLETED_TEMPORARY'))) AS unfinished
              FROM logistics.goods_receipt_line grl
              JOIN logistics.goods_receipt gr ON gr.goods_receipt_id = grl.goods_receipt_id AND gr.status_code = 'POSTED'
             WHERE grl.lot_id = l.lot_id
          ) g ON true
      ) f
     WHERE pol.purchase_order_id = ANY(${[...new Set(purchaseOrderIds)]}::bigint[])
     GROUP BY pol.purchase_order_id
    HAVING bool_or(f.is_open)
     ORDER BY pol.purchase_order_id`;
  const chunks: bigint[][] = [];
  let room = 0;
  for (const row of rows) {
    if (row.lots > room || chunks.length === 0) {
      chunks.push([]);
      room = LOTS_PER_CHUNK;
    }
    chunks[chunks.length - 1].push(row.purchase_order_id);
    room -= row.lots;
  }
  return chunks;
}
