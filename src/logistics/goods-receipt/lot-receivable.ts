import { Prisma } from '@prisma/client';

import { LOT_SPLIT_SOURCE } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * 입하 LOT 의 «입고 가능 수량»(장부 P-56 · 3단계 검증 2026-10-16 승인).
 *
 * ⭐ 입고 전(IQC 단계) LOT 은 재고가 없어 선별(SORT)이 LOT 기록만 나눈다 — 원 LOT 의 `initial_qty` 는 그대로(50)이고
 *    떼어 낸 불량분은 자식 LOT(-S1 · 15)이 갖는다. 그래서 입하 수량(50)으로 입고하면 양품(35)보다 많이 잡혔다.
 *    입고 가능 = `initial_qty` − 선별로 떼어 낸 자식 LOT 수량 − 이미 전기된 그 LOT 의 입고 수량(취소 요청 중 포함)
 *    − 선별 원장 이동으로 그 LOT 에 이미 들어온 수량(입고 «뒤»에 선별한 자식 LOT 은 재고가 이미 있다 · #108 리뷰 C1).
 * ⛔ 입하에서 온 LOT(자기 또는 조상이 입하 라인)에만 쓴다 — 이미 재고가 있는 LOT(제품 LOT)의 선별은 원장 이동이라 그대로다.
 */
const INBOUND_LOT_SOURCE = 'INBOUND_RECEIPT_LINE';
const POSTED = 'POSTED';
/** 취소 요청 중인 입고도 센다 — 재고가 아직 창고에 있어, 빼면 같은 물건을 두 번 적치할 수 있다. */
const LIVE_RECEIPT_STATUSES = [POSTED, 'CANCEL_REQUESTED'];
/** 옛 처분 선별(수량 분할 — FR-038 로 삭제)이 원 LOT 재고를 자식 LOT 으로 옮긴 원장 — 그만큼은 이미 재고라 입고 대상이 아니다. */
const SORT_LEDGER = 'DISPOSITION_DECISION';
/** 계보를 거슬러 오르는 상한 — 선별의 선별 정도면 충분하다. 순환이 생겨도 멈춘다. */
const MAX_DEPTH = 10;

type Db = Pick<PrismaService, 'lot' | 'goods_receipt_line' | 'inventory_transaction_line'>;

/**
 * 입하 중(`RECEIVING`)인 새 흐름 입하 LOT 의 자재 관리 LOT — 입고는 입하 마감 뒤에만 한다(FR-014a · 2026-11-13, 검사 불필요 품목도).
 * 해제가 마감 전에만 되므로 이 문이 있어야 재고가 생긴 LOT 이 대기로 돌아가지 않는다. 이전 데이터(`PER_RECEIPT`)는 지금 그대로다.
 */
export async function receivingInboundLotOf(db: Pick<PrismaService, 'lot'>, lotIds: readonly bigint[]): Promise<Map<bigint, string>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db.lot.findMany({
    where: { lot_id: { in: [...lotIds] }, inbound_lot: { status_code: 'RECEIVING', erp_send_mode_code: 'ON_FINALIZE' } },
    select: { lot_id: true, inbound_lot: { select: { inbound_lot_no: true } } },
  });
  return new Map(rows.map((row) => [row.lot_id, row.inbound_lot?.inbound_lot_no ?? '']));
}

export interface SplitLotView {
  lotId: number;
  lotNo: string;
  statusCode: string;
  receivableQty: number;
}

/**
 * LOT 이 입하에서 왔으면 그 입하 라인 id. 선별 자식(`LOT_SPLIT`)은 부모를 따라 올라간다 — 그래야 IQC 입고 규칙
 * (불량은 불량창고만)과 입고 상한이 자식에도 걸린다. 입하와 무관하면 `null`.
 */
export async function inboundLineOfLot(db: Db, lotId: bigint): Promise<bigint | null> {
  let current: bigint | null = lotId;
  for (let depth = 0; current !== null && depth < MAX_DEPTH; depth += 1) {
    const lot: { source_type_code: string; source_id: bigint; parent_lot_id: bigint | null } | null =
      await db.lot.findUnique({
        where: { lot_id: current },
        select: { source_type_code: true, source_id: true, parent_lot_id: true },
      });
    if (lot === null) return null;
    if (lot.source_type_code === INBOUND_LOT_SOURCE) return lot.source_id;
    if (lot.source_type_code !== LOT_SPLIT_SOURCE) return null;
    current = lot.parent_lot_id;
  }
  return null;
}

/** LOT 마다 입고 가능 수량. 없는 LOT 은 빠진다. */
export async function receivableQtyOf(db: Db, lotIds: readonly bigint[]): Promise<Map<bigint, Prisma.Decimal>> {
  if (lotIds.length === 0) return new Map();
  const ids = [...lotIds];
  const [lots, splits, received, sortedIn] = await Promise.all([
    db.lot.findMany({ where: { lot_id: { in: ids } }, select: { lot_id: true, initial_qty: true } }),
    db.lot.groupBy({
      by: ['parent_lot_id'],
      where: { parent_lot_id: { in: ids }, source_type_code: LOT_SPLIT_SOURCE },
      _sum: { initial_qty: true },
    }),
    db.goods_receipt_line.groupBy({
      by: ['lot_id'],
      where: { lot_id: { in: ids }, goods_receipt: { status_code: { in: LIVE_RECEIPT_STATUSES } } },
      _sum: { receipt_qty: true },
    }),
    db.inventory_transaction_line.groupBy({
      by: ['lot_id'],
      where: {
        lot_id: { in: ids },
        to_warehouse_id: { not: null },
        inventory_transaction: { transaction_type_code: SORT_LEDGER, status_code: POSTED },
      },
      _sum: { qty: true },
    }),
  ]);
  const splitOf = new Map(splits.map((row) => [row.parent_lot_id, row._sum.initial_qty]));
  const receivedOf = new Map(received.map((row) => [row.lot_id, row._sum.receipt_qty]));
  const sortedInOf = new Map(sortedIn.map((row) => [row.lot_id, row._sum.qty]));
  return new Map(
    lots.map((lot) => {
      const left = lot.initial_qty
        .minus(splitOf.get(lot.lot_id) ?? 0)
        .minus(receivedOf.get(lot.lot_id) ?? 0)
        .minus(sortedInOf.get(lot.lot_id) ?? 0);
      return [lot.lot_id, Prisma.Decimal.max(left, 0)];
    }),
  );
}

/** 선별로 떼어 낸 자식 LOT(부모별). 입고 화면이 「선별 불량분」 줄로 세운다. */
export async function splitLotsOf(db: Db, parentLotIds: readonly bigint[]): Promise<Map<bigint, SplitLotView[]>> {
  if (parentLotIds.length === 0) return new Map();
  const children = await db.lot.findMany({
    where: { parent_lot_id: { in: [...parentLotIds] }, source_type_code: LOT_SPLIT_SOURCE },
    select: { lot_id: true, lot_no: true, status_code: true, parent_lot_id: true },
    orderBy: { lot_id: 'asc' },
  });
  const receivable = await receivableQtyOf(db, children.map((child) => child.lot_id));
  const byParent = new Map<bigint, SplitLotView[]>();
  for (const child of children) {
    const parent = child.parent_lot_id as bigint;
    const list = byParent.get(parent) ?? [];
    list.push({
      lotId: Number(child.lot_id),
      lotNo: child.lot_no,
      statusCode: child.status_code,
      receivableQty: (receivable.get(child.lot_id) ?? new Prisma.Decimal(0)).toNumber(),
    });
    byParent.set(parent, list);
  }
  return byParent;
}
