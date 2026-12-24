import { PrismaService } from '../../src/prisma/prisma.service';

export interface FlowBag { lotId: bigint; itemId: bigint; lotNo: string; qty: number }

/**
 * 장부끼리 맞는지 — 어긋난 것마다 문장 하나(`#id` 는 부르는 쪽이 이름으로 바꾼다).
 * ⛔ 서버의 셈 함수(`loadIssuedLots` 등)를 부르지 않는다 — 같은 식으로 세면 그 식의 잘못을 못 본다.
 */
export async function ledgerMismatches(prisma: PrismaService, workOrderIds: bigint[], bags: readonly FlowBag[]): Promise<string[]> {
  const lotIds = bags.map((bag) => bag.lotId);
  const first = new Map(bags.map((bag) => [bag.lotId, bag.qty]));
  const out: string[] = [];

  const tally = await prisma.$queryRaw<({ wo: bigint; lot: bigint; finalized: boolean } & Record<string, unknown>)[]>`
    WITH adjustment AS (SELECT * FROM production.work_order_close_adjustment WHERE cancelled_at IS NULL AND lot_id = ANY(${lotIds}::bigint[])),
         returned AS (SELECT m.work_order_id, m.lot_id, m.return_qty, h.auto_consumption_id IS NOT NULL AS auto
                        FROM production.material_return_line m JOIN production.material_return h USING (material_return_id) WHERE h.status_code = 'RECEIVED')
    SELECT wo.id AS wo, l.id AS lot, EXISTS (SELECT 1 FROM production.work_order_final_close f WHERE f.work_order_id = wo.id) AS finalized,
           (SELECT COALESCE(SUM(gl.issue_qty), 0) FROM logistics.goods_issue_line gl JOIN logistics.goods_issue g USING (goods_issue_id)
              JOIN logistics.picking_line pl ON pl.picking_line_id = gl.picking_line_id
              JOIN logistics.material_issue_request_line rl ON rl.material_issue_request_line_id = pl.material_issue_request_line_id
              JOIN logistics.material_issue_request r ON r.material_issue_request_id = rl.material_issue_request_id
             WHERE r.work_order_id = wo.id AND gl.lot_id = l.id AND g.status_code = 'POSTED')::text AS issued,
           (SELECT COALESCE(SUM(qty), 0) FROM adjustment a WHERE a.to_work_order_id = wo.id AND a.lot_id = l.id AND kind_code = 'TRANSFER')::text AS got,
           (SELECT COALESCE(SUM(qty), 0) FROM adjustment a WHERE a.work_order_id = wo.id AND a.lot_id = l.id AND kind_code = 'TRANSFER')::text AS gave,
           (SELECT COALESCE(SUM(qty), 0) FROM adjustment a WHERE a.work_order_id = wo.id AND a.lot_id = l.id AND kind_code = 'FIELD_RETURN')::text AS field,
           (SELECT COALESCE(SUM(qty), 0) FROM adjustment a WHERE a.work_order_id = wo.id AND a.lot_id = l.id AND kind_code = 'SCRAP')::text AS scrap,
           (SELECT COALESCE(SUM(qty), 0) FROM adjustment a WHERE a.work_order_id = wo.id AND a.lot_id = l.id AND kind_code = 'FILL' AND stock_posted)::text AS fill,
           (SELECT COALESCE(SUM(purge_qty), 0) FROM production.material_purge p WHERE p.work_order_id = wo.id AND p.lot_id = l.id AND cancelled_at IS NULL)::text AS purge,
           (SELECT COALESCE(SUM(return_qty), 0) FROM returned m WHERE m.work_order_id = wo.id AND m.lot_id = l.id AND NOT auto)::text AS received,
           (SELECT COALESCE(SUM(return_qty), 0) FROM returned m WHERE m.work_order_id = wo.id AND m.lot_id = l.id AND auto)::text AS auto
      FROM unnest(${workOrderIds}::bigint[]) AS wo(id) CROSS JOIN unnest(${lotIds}::bigint[]) AS l(id)`;
  const outside = new Map<bigint, number>();
  for (const row of tally) {
    const n = (key: string) => Number(row[key]);
    const left = n('issued') + n('got') - n('gave') - Math.max(n('field'), n('received')) - n('auto') - n('scrap') - n('purge');
    if (left < 0) out.push(`W/O 에 남은 양이 음수: #${row.wo} #${row.lot} ${left}`);
    if (row.finalized && n('field') > n('received')) out.push(`최종 마감됐는데 창고가 안 받은 현장 반납이 남음: #${row.wo} #${row.lot} ${n('field') - n('received')}`);
    outside.set(row.lot, (outside.get(row.lot) ?? 0) + n('issued') + n('got') - n('gave') - n('received') - n('auto') + n('fill'));
  }

  const stock = await prisma.$queryRaw<{ lot: bigint; on_hand: string; picked: string; negative: boolean; ledger: string; open_picked: string }[]>`
    SELECT l.id AS lot, COALESCE(b.on_hand, 0)::text AS on_hand, COALESCE(b.picked, 0)::text AS picked, COALESCE(b.negative, false) AS negative,
           COALESCE((SELECT SUM(CASE WHEN to_location_id IS NOT NULL THEN qty ELSE 0 END - CASE WHEN from_location_id IS NOT NULL THEN qty ELSE 0 END)
                       FROM inventory.inventory_transaction_line t WHERE t.lot_id = l.id), 0)::text AS ledger,
           COALESCE((SELECT SUM(pl.picked_qty) FROM logistics.picking_line pl JOIN logistics.picking_order po USING (picking_order_id)
                      WHERE pl.lot_id = l.id AND po.status_code = 'REGISTERED'), 0)::text AS open_picked
      FROM unnest(${lotIds}::bigint[]) AS l(id)
      LEFT JOIN LATERAL (SELECT SUM(on_hand_qty) AS on_hand, SUM(picked_qty) AS picked, bool_or(LEAST(on_hand_qty, picked_qty, reserved_qty, available_qty) < 0) AS negative
                           FROM inventory.inventory_balance WHERE lot_id = l.id) b ON true`;
  for (const row of stock) {
    const [qty, onHand] = [first.get(row.lot) as number, Number(row.on_hand)];
    if (onHand + (outside.get(row.lot) ?? 0) !== qty) out.push(`봉지 양이 안 맞음: #${row.lot} 창고 ${onHand} + W/O ${outside.get(row.lot)} ≠ ${qty}`);
    if (onHand - Number(row.ledger) !== qty) out.push(`잔액이 원장과 다름: #${row.lot} 잔액 ${onHand} · 원장 ${row.ledger}`);
    if (Number(row.picked) !== Number(row.open_picked)) out.push(`집은 양이 지시서와 다름: #${row.lot} ${row.picked} ≠ ${row.open_picked}`);
    if (row.negative) out.push(`잔액이 음수: #${row.lot}`);
  }

  const held = new Set(tally.filter((row) => Number(row.issued) + Number(row.got) > 0).map((row) => `${row.wo}:${row.lot}`));
  const inputs = await prisma.material_consumption.findMany({
    where: { work_order_id: { in: workOrderIds }, status_code: 'RECORDED', NOT: { consumption_type_code: 'CANCEL' } }, select: { work_order_id: true, lot_id: true },
  });
  for (const row of inputs) if (!held.has(`${row.work_order_id}:${row.lot_id}`)) out.push(`가진 적 없는 봉지의 투입: #${row.work_order_id} #${row.lot_id}`);
  return [...out, ...(await openMismatches(prisma, workOrderIds))];
}

/** 끝난 W/O 에 열린 채 남은 것과, 자재를 더 받아야 하는데 집을 지시서가 없는 W/O. */
async function openMismatches(prisma: PrismaService, workOrderIds: bigint[]): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ wo: bigint; what: string }[]>`
    WITH wo AS (SELECT * FROM production.work_order WHERE work_order_id = ANY(${workOrderIds}::bigint[])),
         request AS (SELECT r.*, w.status_code AS wo_status FROM logistics.material_issue_request r JOIN wo w USING (work_order_id)),
         picking AS (SELECT * FROM logistics.picking_order WHERE source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND status_code = 'REGISTERED')
    SELECT work_order_id AS wo, '취소됐는데 투입이 살아 있음' AS what FROM wo WHERE status_code = 'CANCELLED'
       AND EXISTS (SELECT 1 FROM production.material_consumption c WHERE c.work_order_id = wo.work_order_id AND c.status_code = 'RECORDED' AND c.consumption_type_code <> 'CANCEL')
    UNION ALL SELECT work_order_id, '작업 중이 아닌데 열린 세션이 있음' FROM wo WHERE status_code NOT IN ('IN_PROGRESS', 'SUSPENDED')
       AND EXISTS (SELECT 1 FROM production.work_session s WHERE s.work_order_id = wo.work_order_id AND s.ended_at IS NULL)
    UNION ALL SELECT work_order_id, '끝났는데 출고 요청이 열려 있음' FROM request
     WHERE wo_status IN ('CANCELLED', 'CLOSED') AND closed_at IS NULL AND status_code IN ('WAITING', 'REGISTERED')
    UNION ALL SELECT work_order_id, '끝났는데 빈 지시서가 열려 있음' FROM request r JOIN picking p ON p.source_document_id = r.material_issue_request_id
     WHERE wo_status IN ('CANCELLED', 'CLOSED') AND NOT EXISTS (SELECT 1 FROM logistics.picking_line l WHERE l.picking_order_id = p.picking_order_id AND l.picked_qty > 0)
    UNION ALL SELECT r.work_order_id, '양품과 LOT 배분이 다름' FROM production.production_result r JOIN wo USING (work_order_id)
     WHERE NOT EXISTS (SELECT 1 FROM production.production_result c WHERE c.corrects_production_result_id = r.production_result_id)
       AND r.good_qty <> COALESCE((SELECT SUM(allocated_qty) FROM production.production_result_lot_allocation a WHERE a.production_result_id = r.production_result_id), 0)
    UNION ALL SELECT r.work_order_id, '받을 자재가 남았는데 집을 지시서가 없음' FROM request r JOIN logistics.material_issue_request_line rl USING (material_issue_request_id)
     WHERE wo_status IN ('RELEASED', 'IN_PROGRESS', 'SUSPENDED') AND r.closed_at IS NULL AND r.status_code = 'REGISTERED'
       AND NOT EXISTS (SELECT 1 FROM picking p WHERE p.source_document_id = r.material_issue_request_id)
     GROUP BY r.work_order_id
    HAVING SUM(rl.requested_qty - COALESCE((SELECT SUM(pl.picked_qty) FROM logistics.picking_line pl JOIN logistics.picking_order po USING (picking_order_id)
                                             WHERE pl.material_issue_request_line_id = rl.material_issue_request_line_id AND po.status_code <> 'CANCELLED'), 0))
           > COALESCE((SELECT SUM(qty) FROM production.work_order_close_adjustment a WHERE a.to_work_order_id = r.work_order_id AND a.kind_code = 'TRANSFER'
                          AND a.cancelled_at IS NULL AND a.auto_consumption_id IS NULL), 0)`;
  return rows.map((row) => `${row.what}: #${row.wo}`);
}
