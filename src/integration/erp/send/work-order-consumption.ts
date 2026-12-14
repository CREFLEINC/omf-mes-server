import { Prisma } from '@prisma/client';

import { IF_OTHER_ISSUE } from '../../../core/outbox';
import { ISSUE_REQUEST_PATH, WORK_ORDER_ISSUE_POSTED } from '../../../core/material-issue/work-order-issues';
import { PrismaService } from '../../../prisma/prisma.service';
import { RowDraft } from '../outbound-rows';
import { OTHER_ISSUE } from '../rcv-tables';
import { relayDateTime } from './relay-time';
import { StockPiece, stockDrafts } from './stock-ledger';

type Db = Pick<PrismaService, '$queryRaw' | 'work_order' | 'work_order_final_close'>;
const ZERO = new Prisma.Decimal(0);

/** 무엇으로 나갔나 — ERP 수불유형과, 생산 소모면 그 ERP W/O. */
export interface Purpose {
  movType: string;
  orderNo: string | null;
}

/** W/O 의 ERP W/O. 없으면 보낼 곳이 없다. 취소된 ERP W/O 면 보내지 않고 사람이 보게 남긴다(생산입고와 같다). */
export async function consumption(db: Pick<Db, 'work_order'>, workOrderId: bigint, movType: string): Promise<Purpose | null> {
  const workOrder = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: { production_plan: { select: { production_order: { select: { erp_order_no: true, status_code: true } } } } },
  });
  const order = workOrder.production_plan?.production_order;
  if (order?.erp_order_no === null || order?.erp_order_no === undefined) return null;
  if (order.status_code === 'CANCELLED') throw new Error(`ERP W/O ${order.erp_order_no} 가 취소되어 자재 소모 송신을 보류했습니다.`);
  return { movType, orderNo: order.erp_order_no };
}

/**
 * 출고 때 소모를 보낸 W/O(사용자 결정 2026-12-14 「끝까지 옛 방식」) — 그 W/O 피킹 출고의 기타출고가 중계 행을 하나라도
 * 적었다. 배포 전에 출고 I01 이 나간 W/O 가 그렇고, 배포 틈에 옛 실행기가 보낸 W/O 도 그렇게 된다 — 이런 W/O 는
 * 출고 때 계속 보내고 최종 마감 때는 보내지 않는다. 나머지 W/O 는 최종 마감 때 실제 소모를 한 번 보낸다.
 */
export async function sentPerIssue(db: Pick<Db, '$queryRaw'>, workOrderIds: readonly bigint[]): Promise<Set<bigint>> {
  if (workOrderIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ work_order_id: bigint }[]>`
    SELECT DISTINCT mir.work_order_id
      FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH}
      JOIN inventory.inventory_transaction_line itl ON itl.inventory_transaction_line_id = gil.inventory_transaction_line_id
      JOIN integration.integration_message m ON m.message_key = ${IF_OTHER_ISSUE + ':'} || itl.inventory_transaction_id::text
     WHERE mir.work_order_id = ANY(${[...new Set(workOrderIds)]}::bigint[]) AND mir.request_type_code = 'WORK_ORDER'
       AND EXISTS (SELECT 1 FROM integration.erp_outbound_row r WHERE r.integration_message_id = m.integration_message_id)`;
  return new Set(rows.map((row) => row.work_order_id));
}

/** LOT 이 나간 창고와 품목 — 피킹 출고 창고다. */
interface Place {
  item_code: string;
  warehouse_code: string;
  warehouse_type_code: string;
  plant_code: string;
}

interface LotQty {
  lot_id: bigint;
  qty: Prisma.Decimal;
  /** 수량 단위가 품목 기본단위인가 — ERP 는 기본단위 수량만 받는다(9/3 고객 답). */
  in_base_unit: boolean;
}

/**
 * 최종 마감 기타출고(사용자 결정 2026-12-14) — W/O 피킹 출고를 출고 때 보내지 않고 최종 마감 때 실제 소모를 한 번 보낸다.
 * LOT 마다 소모 = 피킹 출고 + 받은 넘김 − 보낸 넘김 − 창고에 받은 반납(0 아래는 0). 폐기·퍼지는 쓴 것으로 친다.
 * 품목·출고 창고마다 I01 한 행이다. 재공 직투입·재공창고 출고는 넣지 않고(반제품은 ERP 에 없다), 채움은 I03 으로 따로 간다.
 * 출고 때 보낸 W/O 와의 넘김은 보낸 쪽 방식을 따른다 — 그 W/O 가 보낸 것은 이미 나갔고, 그 W/O 로 넘긴 것은 이 W/O 의 소모다.
 */
export async function finalConsumptionRows(db: Db, workOrderId: bigint): Promise<RowDraft[]> {
  if ((await sentPerIssue(db, [workOrderId])).has(workOrderId)) return [];
  const purpose = await consumption(db, workOrderId, 'I01');
  if (purpose === null) return [];
  const pieces: StockPiece[] = [];
  for (const { place, qty } of (await consumedByLot(db, workOrderId)).values()) {
    if (place.warehouse_type_code === 'IN_PROCESS' || qty.lessThanOrEqualTo(0)) continue;
    pieces.push({
      document: { PLANT_CD: place.plant_code, SL_CD: place.warehouse_code, ERP_MOV_TYPE: purpose.movType, PRODT_ORDER_NO: purpose.orderNo },
      itemCode: place.item_code,
      qty,
    });
  }
  if (pieces.length === 0) return [];
  const head = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: {
      work_order_no: true,
      work_order_final_close: { select: { finalized_at: true } },
      production_plan: { select: { production_order: { select: { plant: { select: { timezone_code: true } } } } } },
    },
  });
  if (head.work_order_final_close === null) throw new Error(`W/O ${head.work_order_no} 가 최종 마감되지 않았다`);
  return stockDrafts(
    OTHER_ISSUE,
    { documentNo: 'OTHRER_ISSUE_NO', qty: 'ISSUE_QTY' },
    'MW',
    workOrderId,
    {
      MOVE_TYPE: '',
      LOT_NO: '',
      LOT_SUB_NO: 0,
      ISSUE_DT: relayDateTime(head.work_order_final_close.finalized_at, head.production_plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh'),
      COST_CD: null,
      REMARK: head.work_order_no.slice(0, 100),
    },
    pieces,
  );
}

/** 그 시각까지 LOT 이 마지막으로 나간 W/O 피킹 출고(`issue` 는 `ISSUE_REQUEST_PATH` 의 별칭을 쓴다). */
const PLACE_COLUMNS = Prisma.sql`i.item_code, w.warehouse_code, w.warehouse_type_code, p.plant_code`;
const PLACE_JOIN = Prisma.sql`JOIN mdm.item i ON i.item_id = gil.item_id
        JOIN mdm.warehouse w ON w.warehouse_id = gi.source_warehouse_id
        JOIN mdm.plant p ON p.plant_id = w.plant_id`;

/**
 * LOT·창고마다 실제 소모(품목 기본단위) — 출고는 나간 창고마다, 받은 넘김은 넘긴 시각까지 그 LOT 이 마지막으로 나간 창고(보낸 W/O 의
 * 출고)에 더한다. 보낸 넘김·반납은 그 LOT 이 이 W/O 로 마지막에 들어온 창고에서 뺀다(반납 뒤 다시 출고받은 LOT 은 다시 나간 창고).
 * 출고도 받은 넘김도 없는 LOT(재공 직투입·채움)은 없다. 기본단위가 아닌 수량이 있으면 실패로 남긴다.
 */
async function consumedByLot(db: Db, workOrderId: bigint): Promise<Map<string, { place: Place; qty: Prisma.Decimal }>> {
  const [issued, transfers, returned] = await Promise.all([
    db.$queryRaw<(LotQty & Place & { at: Date })[]>`
      SELECT gil.lot_id, ${PLACE_COLUMNS}, SUM(gil.issue_qty) AS qty, bool_and(gil.uom_id = i.base_uom_id) AS in_base_unit, MAX(gi.issued_at) AS at
        FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH} ${PLACE_JOIN}
       WHERE mir.work_order_id = ${workOrderId} AND ${WORK_ORDER_ISSUE_POSTED}
       GROUP BY gil.lot_id, ${PLACE_COLUMNS}`,
    db.$queryRaw<(LotQty & Partial<Place> & { work_order_id: bigint; to_work_order_id: bigint; at: Date })[]>`
      SELECT a.lot_id, a.work_order_id, a.to_work_order_id, a.qty, a.uom_id = ai.base_uom_id AS in_base_unit, a.created_at AS at, src.*
        FROM production.work_order_close_adjustment a JOIN mdm.item ai ON ai.item_id = a.item_id
        LEFT JOIN LATERAL (
          SELECT ${PLACE_COLUMNS} FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH} ${PLACE_JOIN}
           WHERE gil.lot_id = a.lot_id AND ${WORK_ORDER_ISSUE_POSTED} AND gi.issued_at <= a.created_at
           ORDER BY gi.issued_at DESC, gil.goods_issue_line_id DESC LIMIT 1) src ON true
       WHERE a.kind_code = 'TRANSFER' AND a.cancelled_at IS NULL
         AND (a.work_order_id = ${workOrderId} OR a.to_work_order_id = ${workOrderId})
       ORDER BY a.work_order_close_adjustment_id`,
    db.$queryRaw<LotQty[]>`
      SELECT mrl.lot_id, SUM(mrl.return_qty) AS qty, bool_and(mrl.uom_id = i.base_uom_id) AS in_base_unit
        FROM production.material_return_line mrl
        JOIN production.material_return mr ON mr.material_return_id = mrl.material_return_id
        JOIN mdm.item i ON i.item_id = mrl.item_id
       WHERE mrl.work_order_id = ${workOrderId} AND mr.status_code = 'RECEIVED'
       GROUP BY mrl.lot_id`,
  ]);
  if ([...issued, ...transfers, ...returned].some((row) => !row.in_base_unit)) {
    throw new Error(`W/O ${workOrderId} 의 자재 수량 단위가 품목 기본단위와 달라 환산이 필요하다`);
  }
  const perIssue = await sentPerIssue(db, transfers.map((row) => (row.work_order_id === workOrderId ? row.to_work_order_id : row.work_order_id)));
  const consumed = new Map<string, { place: Place; qty: Prisma.Decimal }>();
  /** LOT 이 이 W/O 로 마지막에 들어온 자리 — 뺄 양은 여기서 뺀다. */
  const latest = new Map<bigint, { key: string; at: Date }>();
  const add = (lotId: bigint, place: Place, qty: Prisma.Decimal, at: Date) => {
    const key = `${lotId}|${place.warehouse_code}`;
    const seen = consumed.get(key);
    consumed.set(key, { place, qty: (seen?.qty ?? ZERO).plus(qty) });
    const last = latest.get(lotId);
    if (last === undefined || last.at <= at) latest.set(lotId, { key, at });
  };
  const take = (lotId: bigint, qty: Prisma.Decimal) => {
    const key = latest.get(lotId)?.key;
    const seen = key === undefined ? undefined : consumed.get(key);
    if (seen !== undefined) seen.qty = seen.qty.minus(qty);
  };
  for (const row of issued) add(row.lot_id, row, new Prisma.Decimal(row.qty), row.at);
  for (const row of transfers) {
    const sent = row.work_order_id === workOrderId;
    if (perIssue.has(sent ? row.to_work_order_id : row.work_order_id)) continue;
    if (sent) take(row.lot_id, new Prisma.Decimal(row.qty));
    else if (row.warehouse_code !== undefined && row.warehouse_code !== null) add(row.lot_id, row as LotQty & Place, new Prisma.Decimal(row.qty), row.at);
  }
  for (const row of returned) take(row.lot_id, new Prisma.Decimal(row.qty));
  return consumed;
}
