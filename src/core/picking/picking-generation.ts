import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { NumberingService } from '../numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { PickingAllocation, PickingDemand, allocatePicking } from './allocation';

/**
 * 자재 출고요청이 발행되는 두 자리(`:release` 자동 발행 · `POST /logistics/material-issue-requests`)
 * 가 같은 규칙으로 피킹 지시를 만든다(P-12). 사용처가 둘이라 코어에 둔다(`core/bom` 선례).
 * 읽기·채번은 `planPicking` 이 트랜잭션 «밖»에서, 쓰기는 `writePicking` 이 요청과 «같은»
 * 트랜잭션에서 한다 — 채번을 안에서 부르면 한 요청이 커넥션을 둘 쥔다(I-2 R-2).
 */

const MATERIAL_WAREHOUSE = 'MATERIAL';
export const QUALITY_NORMAL = 'NORMAL';
/**
 * 잔액 행의 품질 칸 중 «LOT 판정을 따르는» 값 — 검사 대기로 입고된 재고는 판정이 나도 행이 그대로라
 * (판정은 원장을 지나지 않는다) 쓸 수 있는지는 LOT 판정이 정한다(omf-all-around#302). 불량 행은 따르지 않는다.
 */
export const LOT_JUDGED_QUALITIES = [QUALITY_NORMAL, 'INSPECTION_PENDING'];
/** LOT 판정(`trace.lot.status_code`)의 정상. */
export const LOT_NORMAL = 'NORMAL';
export const INVENTORY_AVAILABLE = 'AVAILABLE';
const FEFO = 'FEFO';
/** 코드 그룹 `PICKING_TYPE` 의 자재출고피킹. */
const PICKING_TYPE_MATERIAL = 'MATERIAL';
/** 계약 `PickingOrder.sourceDocumentTypeCode` 의 값 — `shortage.service.ts` 의 조인도 이 값을 본다. */
const SOURCE_MATERIAL_ISSUE_REQUEST = 'MATERIAL_ISSUE_REQUEST';
/** 판정에 쓰는 자리가 없다 — 목록이 여는 값(`M-01-08` 의 `OPEN_ORDER_STATUS`)과 같게 넣는다. */
const PICKING_REGISTERED = 'REGISTERED';

const logger = new Logger('PickingGeneration');

/**
 * 집을 수 있는 잔액 — 정상 LOT(행 품질은 정상·검사 대기)·가용 상태·가용 > 0, 보류 중인 LOT 제외. 라인의 `lot_id` 가 NOT NULL 이고,
 * 보류 중인 LOT 은 `:pick` 이 400 으로 막는다 — 집을 수 없는 LOT 을 지시에 넣지 않는다.
 * 출고 예정 재고·출발 창고 결정(`core/material-issue`)도 같은 조건으로 «가용»을 센다.
 */
export const PICKABLE_BALANCE: Prisma.inventory_balanceWhereInput = {
  quality_status_code: { in: LOT_JUDGED_QUALITIES },
  inventory_status_code: INVENTORY_AVAILABLE,
  available_qty: { gt: 0 },
  lot: { is: { status_code: LOT_NORMAL, lot_hold: { none: { released_at: null } } } },
};

/**
 * 수량이 하나라도 남은 잔액 줄(`b`). 수량을 더하는 raw SQL 이 다 쓴 LOT 의 0 줄(1년 치의 96.6%)을 읽지 않게 건다 — 넷이 모두 0 이면
 * 어떤 합에도 보탤 것이 없다. ⛔ 부분 색인 `ix_inventory_balance_stocked` 의 조건과 글자까지 같아야 색인을 탄다(바인드 변수로 쓰지 않는다).
 */
export const HAS_QTY_SQL = '(b.on_hand_qty <> 0 OR b.reserved_qty <> 0 OR b.picked_qty <> 0 OR b.blocked_qty <> 0)';

export interface PickingPlan extends PickingAllocation {
  orderNos: string[];
  assignedWorkerId: bigint | null;
}

/** `writePicking` 이 만든 피킹 지시 — 인계 알림(T2)이 지시마다 공장·창고를 푼다(omf-all-around#190 · D-8). */
export interface WrittenPicking {
  pickingOrderId: bigint;
  warehouseId: bigint;
  lineCount: number;
}

export interface PickingPlanInput {
  /** W/O 의 공장 — 출고요청과 같이 계획의 ERP W/O 로 푼다(R-7 단일 축). */
  plantId: bigint;
  demands: PickingDemand[];
  /** 채번 기간 키 — 출고요청 번호와 같은 값을 넘긴다. */
  periodDate: string;
  /** ⓔ W/O 의 책임 작업자 그대로 — 비었으면 비운다. */
  assignedWorkerId: bigint | null;
  /**
   * 출발 창고를 정한 요청(계획 기반 출고 요청 · 피처 003)은 그 창고에서만 집고 창고 유형을 보지 않는다 —
   * 생산 창고는 유형 코드로 가르지 않는다. 주지 않으면 지금 규칙(공장의 자재 유형 창고)이다.
   */
  warehouseId?: bigint;
  /** 통째 요청(피처 021 · 요청 `whole_lot`) — LOT 을 통째로 추천한다(`allocatePicking` R-3). */
  wholeLot?: boolean;
  /** 후보에서 뺄 LOT — 통째 완료의 다시 배정이 다른 지시서가 집은 LOT 을 뺀다(피처 021 FR-013). */
  excludeLotIds?: readonly bigint[];
  /** 이 지시서의 줄은 잡아 둔 양으로 세지 않는다 — 통째 완료 미리보기·위치 안내가 자기 지시서를 다시 배정한다. */
  ownPickingOrderId?: bigint;
}

export async function planPicking(
  prisma: PrismaService,
  numbering: NumberingService,
  input: PickingPlanInput,
): Promise<PickingPlan> {
  const allocation = await allocateStock(prisma, input);
  const orderNos =
    allocation.orders.length === 0
      ? []
      : await numbering.nextMany('PICKING_ORDER', input.plantId, input.periodDate, allocation.orders.length);
  return { ...allocation, orderNos, assignedWorkerId: input.assignedWorkerId };
}

/**
 * 읽기와 배정만 — 채번은 하지 않는다. 출발 창고가 정해진 요청을 트랜잭션 «안»에서 배포할 때
 * (`core/material-issue/release-request.ts`) 지시 번호를 밖에서 미리 받아 두고 이것을 부른다.
 */
export async function allocateStock(
  db: Prisma.TransactionClient,
  input: StockInput,
): Promise<PickingAllocation> {
  const early = input.warehouseId === undefined ? null : await earlyLots(db, { ...input, warehouseId: input.warehouseId });
  if (early !== null && early.cut) {
    const allocation = await allocateFrom(db, input, early.lotIds);
    if (allocation.shortages.length === 0) return allocation;
  }
  return allocateFrom(db, input);
}

type StockInput = Omit<PickingPlanInput, 'periodDate' | 'assignedWorkerId'>;

/**
 * 품목마다 선출 순서로 요청의 두 배가 찰 때까지의 LOT — 재고 LOT 수천 개를 모두 읽지 않으려는 것이다. 두 배는 열린 지시가 잡아 둔 양과
 * 보류·불량 LOT 의 몫이다. 순서는 `lotOrder` 와 같아야 한다(⛔ 다르면 더 늦은 LOT 을 집는다 — JS 시각은 밀리초까지다).
 * 품질·보류는 여기서 거르지 않는다 — 앞쪽 LOT 을 빠뜨리지만 않으면 되고, 그래서 모자라면 부르는 쪽이 전부 읽는다.
 */
async function earlyLots(db: Prisma.TransactionClient, input: StockInput & { warehouseId: bigint }): Promise<{ lotIds: bigint[]; cut: boolean }> {
  const [row] = await db.$queryRaw<{ lot_ids: bigint[] | null; cut: boolean | null }[]>`
    WITH demand AS (
      SELECT item_id, uom_id, sum(qty) AS qty
        FROM unnest(${input.demands.map((d) => d.itemId)}::bigint[], ${input.demands.map((d) => d.uomId)}::bigint[],
                    ${input.demands.map((d) => d.qty.toString())}::numeric[]) AS t(item_id, uom_id, qty)
       GROUP BY item_id, uom_id
    ), stock AS (
      SELECT b.item_id, b.uom_id, b.lot_id, sum(b.available_qty) AS qty
        FROM inventory.inventory_balance b
       WHERE b.warehouse_id = ${input.warehouseId} AND b.item_id IN (SELECT item_id FROM demand)
         AND b.inventory_status_code = 'AVAILABLE' AND b.available_qty > 0
         AND b.lot_id <> ALL(${[...(input.excludeLotIds ?? [])]}::bigint[])
       GROUP BY b.item_id, b.uom_id, b.lot_id
    ), ordered AS (
      SELECT s.lot_id, d.qty AS need,
             sum(s.qty) OVER (PARTITION BY s.item_id, s.uom_id
                              ORDER BY CASE WHEN i.fifo_policy_code = ${FEFO} THEN l.expiry_date END NULLS LAST,
                                       date_trunc('milliseconds', l.created_at), s.lot_id
                              ROWS UNBOUNDED PRECEDING) - s.qty AS before_qty
        FROM stock s
        JOIN demand d ON d.item_id = s.item_id AND d.uom_id = s.uom_id
        JOIN trace.lot l ON l.lot_id = s.lot_id
        JOIN mdm.item i ON i.item_id = s.item_id
    )
    SELECT array_agg(lot_id) FILTER (WHERE before_qty < need * 2) AS lot_ids, bool_or(before_qty >= need * 2) AS cut FROM ordered`;
  return { lotIds: row?.lot_ids ?? [], cut: row?.cut === true };
}

async function allocateFrom(db: Prisma.TransactionClient, input: StockInput, lotIds?: readonly bigint[]): Promise<PickingAllocation> {
  const itemIds = [...new Set(input.demands.map((demand) => demand.itemId))];
  const warehouse: Prisma.warehouseWhereInput =
    input.warehouseId === undefined
      ? { plant_id: input.plantId, warehouse_type_code: MATERIAL_WAREHOUSE, is_active: true }
      : { warehouse_id: input.warehouseId, plant_id: input.plantId, is_active: true };
  const [balances, fefoItems] = await Promise.all([
    db.inventory_balance.findMany({
      where: {
        ...PICKABLE_BALANCE, item_id: { in: itemIds }, warehouse,
        ...(lotIds !== undefined ? { lot_id: { in: [...lotIds] } }
          : input.excludeLotIds === undefined || input.excludeLotIds.length === 0 ? {} : { lot_id: { notIn: [...input.excludeLotIds] } }),
      },
      select: {
        warehouse_id: true,
        location_id: true,
        lot_id: true,
        item_id: true,
        uom_id: true,
        available_qty: true,
        lot: { select: { expiry_date: true, created_at: true } },
      },
    }),
    db.item.findMany({
      where: { item_id: { in: itemIds }, fifo_policy_code: FEFO },
      select: { item_id: true },
    }),
  ]);
  const held = await openPlannedQty(db, [...new Set(balances.flatMap((row) => (row.lot_id === null ? [] : [row.lot_id])))], input.ownPickingOrderId);

  return allocatePicking(
    input.demands,
    balances.flatMap((row) => {
      if (row.lot_id === null || row.lot === null || row.available_qty === null) return [];
      // 같은 (LOT, 위치, 단위)의 잔액 행이 여럿이면(품질 칸이 다른 행) 앞 행부터 깎는다.
      const key = slotKey(row.lot_id, row.location_id, row.uom_id);
      const hold = Prisma.Decimal.min(held.get(key) ?? ZERO, row.available_qty);
      if (hold.gt(0)) held.set(key, (held.get(key) as Prisma.Decimal).minus(hold));
      const availableQty = row.available_qty.minus(hold);
      if (availableQty.lte(0)) return [];
      return [{
        warehouseId: row.warehouse_id,
        locationId: row.location_id,
        lotId: row.lot_id,
        itemId: row.item_id,
        uomId: row.uom_id,
        availableQty,
        expiryDate: row.lot.expiry_date,
        lotCreatedAt: row.lot.created_at,
      }];
    }),
    new Set(fefoItems.map((row) => row.item_id)),
    { wholeLot: input.wholeLot === true },
  );
}

const ZERO = new Prisma.Decimal(0);
const slotKey = (lotId: bigint, locationId: bigint, uomId: bigint): string => `${lotId}:${locationId}:${uomId}`;

/**
 * 열린 피킹 지시가 (LOT, 위치, 단위)에 배정하고 아직 집지 않은 양 — 배정은 예약을 걸지 않아(ⓑ) 가용에 잡히지 않는다.
 * 빼지 않으면 두 지시가 같은 LOT 을 받아 늦게 집는 쪽이 재고 부족에 막힌다(사용자 결정 2026-12-21).
 * 집은 양은 이미 가용에서 빠졌으므로 줄마다 「계획 − 집은 양」만 센다(더 집은 줄은 0 — 다른 줄의 몫을 깎지 않는다).
 * 닫힌 지시는 계획을 집은 양으로 줄이거나(취소) 끝났으므로 열린(REGISTERED) 지시만 본다.
 */
async function openPlannedQty(db: Prisma.TransactionClient, lotIds: readonly bigint[], ownPickingOrderId?: bigint): Promise<Map<string, Prisma.Decimal>> {
  const held = new Map<string, Prisma.Decimal>();
  if (lotIds.length === 0) return held;
  const lines = await db.picking_line.findMany({
    where: {
      // 품목 단위 지시서(사용자 결정 2026-12-26)의 줄은 집은 양이다 — 도로 빼면 계획이 남지만 그 LOT 을 잡아 둔 것이 아니다.
      lot_id: { in: [...lotIds] }, picking_order: { status_code: PICKING_REGISTERED, item_level: false },
      ...(ownPickingOrderId === undefined ? {} : { picking_order_id: { not: ownPickingOrderId } }),
    },
    select: { lot_id: true, location_id: true, uom_id: true, planned_qty: true, picked_qty: true },
  });
  for (const line of lines) {
    const open = line.planned_qty.minus(line.picked_qty);
    if (open.lte(0)) continue;
    const key = slotKey(line.lot_id, line.location_id, line.uom_id);
    held.set(key, (held.get(key) ?? ZERO).plus(open));
  }
  return held;
}

/**
 * 창고마다 헤더 하나 — 모든 라인이 결품이면 헤더도 없다(ⓓ).
 * `requestLineIds` 는 «요청 라인 번호 → id» 다. 요청 라인은 이 트랜잭션에서 방금 INSERT 되어
 * 계획을 세울 때는 id 가 없었다 — 그래서 번호로 들고 있다가 여기서 푼다(P-16 · 문의 046).
 */
export async function writePicking(
  tx: Prisma.TransactionClient,
  plan: PickingPlan,
  source: {
    materialIssueRequestId: bigint;
    issueRequestNo: string;
    requestLineIds: ReadonlyMap<number, bigint>;
    /** 원천 출고 요청의 `whole_lot` — 지시서 머리에 그대로 둔다(피처 021 통째 지시서). */
    wholeLot?: boolean;
  },
  /** 00:00 러너의 배포는 사람이 없다 — `null`. */
  appUserId: number | null,
): Promise<WrittenPicking[]> {
  const written: WrittenPicking[] = [];
  for (const shortage of plan.shortages) {
    logger.warn(
      `피킹 결품 — ${source.issueRequestNo} 라인 ${shortage.requestLineNo} ` +
        `품목 ${shortage.itemId} 부족 ${shortage.shortQty.toString()}`,
    );
  }
  for (const [index, order] of plan.orders.entries()) {
    const header = await tx.picking_order.create({
      data: {
        picking_order_no: plan.orderNos[index],
        picking_type_code: PICKING_TYPE_MATERIAL,
        source_document_type_code: SOURCE_MATERIAL_ISSUE_REQUEST,
        source_document_id: source.materialIssueRequestId,
        warehouse_id: order.warehouseId,
        status_code: PICKING_REGISTERED,
        assigned_worker_id: plan.assignedWorkerId,
        whole_lot: source.wholeLot === true,
        created_by: appUserId,
      },
      select: { picking_order_id: true },
    });
    written.push({ pickingOrderId: header.picking_order_id, warehouseId: order.warehouseId, lineCount: order.lines.length });
    await tx.picking_line.createMany({
      data: order.lines.map((line) => ({
        picking_order_id: header.picking_order_id,
        line_no: line.lineNo,
        item_id: line.itemId,
        lot_id: line.lotId,
        location_id: line.locationId,
        planned_qty: line.plannedQty,
        uom_id: line.uomId,
        status_code: PICKING_REGISTERED,
        // ⭐ 출고 전기가 `issued_qty` 를 되짚는 축이다(P-16 · 문의 046). 못 풀면 비운다 —
        //    그 라인의 기출고는 안 오르고, 짝을 품목으로 «지어내지» 않는다.
        material_issue_request_line_id: source.requestLineIds.get(line.requestLineNo) ?? null,
        created_by: appUserId,
      })),
    });
  }
  return written;
}
