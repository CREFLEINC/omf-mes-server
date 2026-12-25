import { Prisma } from '@prisma/client';

import { IF_OTHER_ISSUE } from '../../../core/outbox';
import { ISSUE_REQUEST_PATH, WORK_ORDER_ISSUE_POSTED } from '../../../core/material-issue/work-order-issues';
import { PrismaService } from '../../../prisma/prisma.service';
import { RowDraft } from '../outbound-rows';
import { MAT_MOVE, OTHER_ISSUE } from '../rcv-tables';
import { relayDateTime } from './relay-time';
import { StockPiece, stockDrafts } from './stock-ledger';

type Db = Pick<PrismaService, '$queryRaw' | 'work_order' | 'work_order_final_close'>;
const MATERIAL_LOT_TYPE = 'MATERIAL';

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
 * ⛔ 피킹 라인 경로(`ISSUE_REQUEST_PATH`)로 찾지 않는다 — 출고를 취소하면 라인 연결이 끊겨(`issue-cancel-restore.ts`) 보낸 W/O 를 놓친다.
 */
export async function sentPerIssue(db: Pick<Db, '$queryRaw'>, workOrderIds: readonly bigint[]): Promise<Set<bigint>> {
  if (workOrderIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ work_order_id: bigint }[]>`
    SELECT DISTINCT mir.work_order_id
      FROM logistics.goods_issue_line gil
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id AND gi.source_document_type_code = 'PICKING_ORDER'
      JOIN logistics.picking_order po ON po.picking_order_id = gi.source_document_id AND po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST'
      JOIN logistics.material_issue_request mir ON mir.material_issue_request_id = po.source_document_id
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
 * 품목·출고 창고마다 I01 한 행이다. 재공 직투입·재공창고 출고는 넣지 않고(반제품은 ERP 에 없다), 채움은 I03 으로 따로 간다 —
 * 재고를 뺀 채움은 그 원장이, 「재고 미확인」 채움은 여기 함께(`unconfirmedFills`).
 * 취소된 W/O 는 만든 것이 없어 생산 소모가 아니라 폐기(I96)로 보낸다(사용자 결정 2026-12-20) — 창고 폐기처럼 ERP W/O 와 상관없다.
 * 출고 때 보낸 W/O 와의 넘김은 보낸 쪽 방식을 따른다 — 그 W/O 가 보낸 것은 이미 나갔고, 그 W/O 로 넘긴 것은 이 W/O 의 소모다.
 */
export async function finalConsumptionRows(db: Db, workOrderId: bigint): Promise<RowDraft[]> {
  const pieces = [...(await consumedPieces(db, workOrderId)), ...(await unconfirmedFills(db, workOrderId))];
  if (pieces.length === 0) return [];
  const head = await finalHead(db, workOrderId);
  return stockDrafts(
    OTHER_ISSUE,
    { documentNo: 'OTHRER_ISSUE_NO', qty: 'ISSUE_QTY' },
    'MW',
    workOrderId,
    { MOVE_TYPE: '', LOT_NO: '', LOT_SUB_NO: 0, ISSUE_DT: head.at, COST_CD: null, REMARK: head.workOrderNo.slice(0, 100) },
    pieces,
  );
}

async function consumedPieces(db: Db, workOrderId: bigint): Promise<StockPiece[]> {
  if ((await sentPerIssue(db, [workOrderId])).has(workOrderId)) return [];
  const { status_code: status } = await db.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, select: { status_code: true } });
  const purpose = status === 'CANCELLED' ? { movType: 'I96', orderNo: null } : await consumption(db, workOrderId, 'I01');
  if (purpose === null) return [];
  const pieces: StockPiece[] = [];
  for (const { place, qty } of (await stockFlows(db, workOrderId)).consumed) {
    if (place.warehouse_type_code === 'IN_PROCESS' || qty.lessThanOrEqualTo(0)) continue;
    pieces.push({
      document: { PLANT_CD: place.plant_code, SL_CD: place.warehouse_code, ERP_MOV_TYPE: purpose.movType, PRODT_ORDER_NO: purpose.orderNo },
      itemCode: place.item_code,
      qty,
    });
  }
  return pieces;
}

/**
 * 「재고 미확인」으로 채운 양(사용자 결정 2026-12-25 「쓴 것으로」) — MES 재고가 모자라 원장 없이 기록만 남겼지만 실제로 쓴 자재다.
 * 재고를 뺀 채움과 같은 I03 이다. 최종 마감 뒤에는 채움을 취소하지 못해 취소 행이 필요 없다.
 * 창고는 그 LOT 이 마지막으로 있던 곳이다(생산 창고 먼저 — 재고가 있었으면 뺐을 자리).
 */
async function unconfirmedFills(db: Db, workOrderId: bigint): Promise<StockPiece[]> {
  const fills = await db.$queryRaw<(LotQty & Partial<Place> & { lot_no: string; lot_type_code: string })[]>`
    SELECT a.lot_id, a.qty, a.uom_id = i.base_uom_id AS in_base_unit, l.lot_no, l.lot_type_code, i.item_code, src.*
      FROM production.work_order_close_adjustment a JOIN mdm.item i ON i.item_id = a.item_id JOIN trace.lot l ON l.lot_id = a.lot_id
      LEFT JOIN LATERAL (
        SELECT w.warehouse_code, w.warehouse_type_code, p.plant_code
          FROM inventory.inventory_balance b JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id JOIN mdm.plant p ON p.plant_id = w.plant_id
         WHERE b.item_id = a.item_id AND b.lot_id = a.lot_id AND b.inventory_status_code <> 'IN_TRANSIT'
         ORDER BY w.warehouse_type_code = 'PRODUCTION' DESC, b.last_transaction_at DESC NULLS LAST, b.inventory_balance_id DESC LIMIT 1) src ON true
     WHERE a.work_order_id = ${workOrderId} AND a.kind_code = 'FILL' AND a.cancelled_at IS NULL AND NOT a.stock_posted
     ORDER BY a.work_order_close_adjustment_id`;
  if (fills.length === 0) return [];
  const purpose = await consumption(db, workOrderId, 'I03');
  if (purpose === null) return [];
  const pieces: StockPiece[] = [];
  for (const fill of fills) {
    if (!fill.in_base_unit) throw new Error(`W/O ${workOrderId} 의 채움 수량 단위가 품목 기본단위와 달라 환산이 필요하다`);
    if (fill.warehouse_code === null && fill.lot_type_code === MATERIAL_LOT_TYPE) {
      throw new Error(`W/O ${workOrderId} 가 재고 미확인으로 채운 자재 LOT ${fill.lot_no} 의 창고를 찾지 못했다`);
    }
    if (fill.warehouse_code === null || fill.warehouse_type_code === 'IN_PROCESS') continue;
    const place = fill as Place;
    pieces.push({
      document: { PLANT_CD: place.plant_code, SL_CD: place.warehouse_code, ERP_MOV_TYPE: purpose.movType, PRODT_ORDER_NO: purpose.orderNo },
      itemCode: place.item_code,
      qty: new Prisma.Decimal(fill.qty),
    });
  }
  return pieces;
}

/**
 * 최종 마감 재고이동(사용자 결정 2026-12-14) — LOT 이 나간 창고가 아닌 생산창고로 반납 입고한 양을 나간 창고 → 반납 창고로 보낸다.
 * 소모를 출고 때 보내지 않으니 ERP 는 그 양을 아직 나간 창고에 두고 있다. 수불유형은 T01(창고 간 이동)이다 — 반납은 창고 보충(T02)이
 * 아니다. ERP W/O 와 상관없이 보낸다(실물이 옮겨졌다). 출고 때 소모를 보낸 W/O 는 반납도 보내지 않는다(끝까지 옛 방식).
 */
export async function finalReturnMoveRows(db: Db, workOrderId: bigint): Promise<RowDraft[]> {
  if ((await sentPerIssue(db, [workOrderId])).has(workOrderId)) return [];
  const pieces: StockPiece[] = (await stockFlows(db, workOrderId)).moves
    .filter(({ from, to }) => from.warehouse_type_code !== 'IN_PROCESS' && from.warehouse_code !== to.warehouse_code)
    .map(({ from, to, qty }) => ({
      document: { PLANT_CD: from.plant_code, FROM_SL_CD: from.warehouse_code, TO_PLANT_CD: to.plant_code, TO_SL_CD: to.warehouse_code, ERP_MOV_TYPE: 'T01' },
      itemCode: from.item_code,
      qty,
    }));
  if (pieces.length === 0) return [];
  const head = await finalHead(db, workOrderId);
  return stockDrafts(
    MAT_MOVE,
    { documentNo: 'MAT_MOVE_NO', qty: 'MOVE_QTY' },
    'MW',
    workOrderId,
    { MOVE_TYPE: '1', MOVE_DT: head.at, LOT_NO: '', LOT_SUB_NO: 0, TO_ITEM_CD: '' },
    pieces,
  );
}

/** 최종 마감 시각(공장 현지)과 W/O 번호. */
async function finalHead(db: Pick<Db, 'work_order'>, workOrderId: bigint): Promise<{ at: string; workOrderNo: string }> {
  const head = await db.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: {
      work_order_no: true,
      work_order_final_close: { select: { finalized_at: true } },
      production_plan: { select: { production_order: { select: { plant: { select: { timezone_code: true } } } } } },
    },
  });
  if (head.work_order_final_close === null) throw new Error(`W/O ${head.work_order_no} 가 최종 마감되지 않았다`);
  const timezone = head.production_plan?.production_order.plant.timezone_code ?? 'Asia/Ho_Chi_Minh';
  return { at: relayDateTime(head.work_order_final_close.finalized_at, timezone), workOrderNo: head.work_order_no };
}

/** 그 시각까지 LOT 이 마지막으로 나간 W/O 피킹 출고(`issue` 는 `ISSUE_REQUEST_PATH` 의 별칭을 쓴다). */
const PLACE_COLUMNS = Prisma.sql`i.item_code, w.warehouse_code, w.warehouse_type_code, p.plant_code`;
const PLACE_JOIN = Prisma.sql`JOIN mdm.item i ON i.item_id = gil.item_id
        JOIN mdm.warehouse w ON w.warehouse_id = gi.source_warehouse_id
        JOIN mdm.plant p ON p.plant_id = w.plant_id`;

/** 반납 창고 — 반납 줄의 도착 위치 창고. */
interface ReturnPlace {
  to_warehouse_code: string;
  to_plant_code: string;
}

interface StockFlows {
  /** LOT·창고마다 실제 소모. */
  consumed: { place: Place; qty: Prisma.Decimal }[];
  /** 반납 — 뺀 창고마다 한 줄, 거기서 반납 창고로. 같은 창고일 수도 있다. */
  moves: { from: Place; to: { warehouse_code: string; plant_code: string }; qty: Prisma.Decimal }[];
}

/**
 * LOT·창고마다 실제 소모(품목 기본단위) — 출고는 나간 창고마다, 받은 넘김은 넘길 때까지 그 LOT 이 마지막으로 나간 창고(보낸 W/O 의
 * 출고)에 더한다. 보낸 넘김·반납은 그 LOT 이 이 W/O 로 마지막에 들어온 창고부터 그 창고에 든 만큼씩 뺀다 — 반납 뒤 더 적게 다시
 * 출고받은 LOT 을 한 창고에서만 빼면 그 창고는 0 아래로 내려가 버려지고 앞 창고에 이미 돌아온 양이 소모로 남는다.
 * 앞뒤는 서버가 저장한 시각으로 가른다 — 출고 시각(`issued_at`)은 단말 시계라 넘김보다 늦게 찍힐 수 있다.
 * 출고도 받은 넘김도 없는 LOT(재공 직투입·채움, 출고 때 보낸 W/O 에서 받은 LOT)은 없고 그 반납도 없다.
 * 기본단위가 아닌 수량이 있거나, 넘겨받은 자재 LOT 의 나간 창고를 찾지 못하면 실패로 남긴다.
 */
async function stockFlows(db: Db, workOrderId: bigint): Promise<StockFlows> {
  const [issued, transfers, returned] = await Promise.all([
    db.$queryRaw<(LotQty & Place & { at: Date })[]>`
      SELECT gil.lot_id, ${PLACE_COLUMNS}, SUM(gil.issue_qty) AS qty, bool_and(gil.uom_id = i.base_uom_id) AS in_base_unit, MAX(gi.created_at) AS at
        FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH} ${PLACE_JOIN}
       WHERE mir.work_order_id = ${workOrderId} AND ${WORK_ORDER_ISSUE_POSTED}
       GROUP BY gil.lot_id, ${PLACE_COLUMNS}`,
    db.$queryRaw<(LotQty & Partial<Place> & { work_order_id: bigint; to_work_order_id: bigint; at: Date; lot_no: string; lot_type_code: string })[]>`
      SELECT a.lot_id, a.work_order_id, a.to_work_order_id, a.qty, a.uom_id = ai.base_uom_id AS in_base_unit, a.created_at AS at, l.lot_no, l.lot_type_code, src.*
        FROM production.work_order_close_adjustment a JOIN mdm.item ai ON ai.item_id = a.item_id JOIN trace.lot l ON l.lot_id = a.lot_id
        LEFT JOIN LATERAL (
          SELECT ${PLACE_COLUMNS} FROM logistics.goods_issue_line gil ${ISSUE_REQUEST_PATH} ${PLACE_JOIN}
           WHERE gil.lot_id = a.lot_id AND ${WORK_ORDER_ISSUE_POSTED}
           -- 넘김 앞의 출고 가운데 마지막. 넘김은 API, 출고는 DB 시계로 저장해 조금 어긋나면 바로 뒤의 출고를 쓴다.
           ORDER BY gi.created_at > a.created_at, CASE WHEN gi.created_at > a.created_at THEN gi.created_at END,
                    gi.created_at DESC, gil.goods_issue_line_id DESC LIMIT 1) src ON true
       WHERE a.kind_code = 'TRANSFER' AND a.cancelled_at IS NULL
         AND (a.work_order_id = ${workOrderId} OR a.to_work_order_id = ${workOrderId})
       ORDER BY a.work_order_close_adjustment_id`,
    db.$queryRaw<(LotQty & ReturnPlace)[]>`
      SELECT mrl.lot_id, w.warehouse_code AS to_warehouse_code, p.plant_code AS to_plant_code,
             SUM(mrl.return_qty) AS qty, bool_and(mrl.uom_id = i.base_uom_id) AS in_base_unit
        FROM production.material_return_line mrl
        JOIN production.material_return mr ON mr.material_return_id = mrl.material_return_id
        JOIN mdm.item i ON i.item_id = mrl.item_id
        LEFT JOIN mdm.location l ON l.location_id = mrl.destination_location_id
        JOIN mdm.warehouse w ON w.warehouse_id = COALESCE(l.warehouse_id, mr.destination_warehouse_id)
        JOIN mdm.plant p ON p.plant_id = w.plant_id
       WHERE mrl.work_order_id = ${workOrderId} AND mr.status_code = 'RECEIVED'
       GROUP BY mrl.lot_id, w.warehouse_code, p.plant_code`,
  ]);
  if ([...issued, ...transfers, ...returned].some((row) => !row.in_base_unit)) {
    throw new Error(`W/O ${workOrderId} 의 자재 수량 단위가 품목 기본단위와 달라 환산이 필요하다`);
  }
  const perIssue = await sentPerIssue(db, transfers.map((row) => (row.work_order_id === workOrderId ? row.to_work_order_id : row.work_order_id)));
  /** LOT 마다 이 W/O 로 들어온 창고와 거기서 온 양. */
  const held = new Map<bigint, { place: Place; qty: Prisma.Decimal; at: Date }[]>();
  const add = (lotId: bigint, place: Place, qty: Prisma.Decimal, at: Date) => {
    const places = held.get(lotId) ?? [];
    held.set(lotId, places);
    const seen = places.find((row) => row.place.warehouse_code === place.warehouse_code);
    if (seen === undefined) places.push({ place, qty, at });
    else {
      seen.qty = seen.qty.plus(qty);
      if (seen.at < at) seen.at = at;
    }
  };
  /** 마지막에 들어온 창고부터 든 만큼씩 뺀다 — 어느 창고에서 얼마를 뺐는지. */
  const take = (lotId: bigint, qty: Prisma.Decimal) => {
    let rest = qty;
    const taken: { place: Place; qty: Prisma.Decimal }[] = [];
    for (const from of [...(held.get(lotId) ?? [])].sort((a, b) => b.at.getTime() - a.at.getTime())) {
      const part = Prisma.Decimal.min(from.qty, rest);
      if (part.lessThanOrEqualTo(0)) continue;
      from.qty = from.qty.minus(part);
      rest = rest.minus(part);
      taken.push({ place: from.place, qty: part });
    }
    return taken;
  };
  for (const row of issued) add(row.lot_id, row, new Prisma.Decimal(row.qty), row.at);
  const own = transfers.filter((row) => !perIssue.has(row.work_order_id === workOrderId ? row.to_work_order_id : row.work_order_id));
  for (const row of own.filter((transfer) => transfer.to_work_order_id === workOrderId)) {
    if (row.warehouse_code) add(row.lot_id, row as LotQty & Place, new Prisma.Decimal(row.qty), row.at);
    else if (row.lot_type_code === MATERIAL_LOT_TYPE) {
      throw new Error(`W/O ${workOrderId} 가 넘겨받은 자재 LOT ${row.lot_no} 의 나간 창고를 찾지 못했다`);
    }
  }
  for (const row of own.filter((transfer) => transfer.work_order_id === workOrderId)) take(row.lot_id, new Prisma.Decimal(row.qty));
  const moves = returned.flatMap((row) => take(row.lot_id, new Prisma.Decimal(row.qty)).map(({ place, qty }) => (
    { from: place, to: { warehouse_code: row.to_warehouse_code, plant_code: row.to_plant_code }, qty })));
  return { consumed: [...held.values()].flat(), moves };
}
