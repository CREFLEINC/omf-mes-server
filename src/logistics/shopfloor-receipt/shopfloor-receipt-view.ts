import { Prisma } from '@prisma/client';

/**
 * 계약 `ShopfloorReceipt`·`ShopfloorReceiptLine` 으로 옮기는 자리. PR ②(`POST` 되읽기)가
 * 그대로 재사용한다(I-9.md §11-1 — 스택 이유).
 *
 * ⛔ 널이어도 **키를 생략하지 않는다** — `receivedBy`·`varianceReasonCode` 는 계약 `type` 에
 * `null` 이 이미 있다(`goods-issue-view.ts:77` 선례 · I-8.md R-20).
 *
 * `SHOPFLOOR_RECEIPT_LINE_INCLUDE` 는 **라인** 조회용(라벨 3칸 조인) ·
 * `SHOPFLOOR_RECEIPT_INCLUDE` 는 **헤더**에 붙는 중첩 include(목록·상세·`POST` 되읽기가 같은
 * 상수를 쓴다) — `PICKING_LINE_INCLUDE`(`picking-view.ts:15-19`)와 이름이 갈리는 이유는
 * 저쪽은 라인 조회 자체가 대상이고 이쪽은 헤더가 라인을 몰아 싣기 때문이다(I-9.md R-13).
 */

export const SHOPFLOOR_RECEIPT_LINE_INCLUDE = {
  item: { select: { item_code: true, item_name: true } },
  lot: { select: { lot_no: true } },
  putaway_location: { select: { location_code: true } },
} as const;

export const SHOPFLOOR_RECEIPT_INCLUDE = {
  goods_issue: { select: { in_transit: true, goods_issue_no: true } },
  app_user: { select: { user_name: true } },
  cancelled_by_user: { select: { user_name: true } },
  cancelled_worker: { select: { worker_name: true } },
  shopfloor_receipt_line: {
    orderBy: { shopfloor_receipt_line_id: 'asc' },
    include: SHOPFLOOR_RECEIPT_LINE_INCLUDE,
  },
} as const;

export type ShopfloorReceiptRow = Prisma.shopfloor_receiptGetPayload<{
  include: typeof SHOPFLOOR_RECEIPT_INCLUDE;
}>;
export type ShopfloorReceiptLineRow = Prisma.shopfloor_receipt_lineGetPayload<{
  include: typeof SHOPFLOOR_RECEIPT_LINE_INCLUDE;
}>;

export interface ShopfloorReceiptView {
  shopfloorReceiptId: number;
  shopfloorReceiptNo: string;
  goodsIssueId: number;
  goodsIssueNo: string;
  /** 창고 보충 출고 수령(피처 004)은 W/O 가 없다 — null. */
  workOrderId: number | null;
  destinationLocationId: number | null;
  receivedAt: string;
  receivedBy: number | null;
  /** PDA 에서 입고했으면 작업자, 관리웹에서 입고했으면 사용자 이름. */
  receivedByName: string | null;
  statusCode: string;
  versionNo: number;
  /** 이동 중 출고의 수령이면 받은 양을 생산 창고 재고로 옮겼다. 켜기 전 확정한 출고의 수령은 기록만 했다(사용자 결정 2026-12-20). */
  stockPosted: boolean;
  cancelledAt: string | null;
  /** 관리웹에서 취소했으면 사용자, PDA 에서 취소했으면 작업자 이름. */
  cancelledByName: string | null;
  cancelReason: string | null;
  lines: ShopfloorReceiptLineView[];
  /** 확정 응답에만 — 창고 보충 수령이 나뉜 생산 창고로 들어와 만든 적치 지시(피처 004). */
  putawayTaskIds?: number[];
}

export interface ShopfloorReceiptLineView {
  shopfloorReceiptLineId: number;
  shopfloorReceiptId: number;
  goodsIssueLineId: number;
  itemId: number;
  lotId: number;
  itemCode: string;
  itemName: string;
  lotNo: string;
  issuedQty: number;
  receivedQty: number;
  varianceQty: number;
  uomId: number;
  varianceReasonCode: string | null;
  /** 받으면서 바로 둔 위치 — 전표 도착 위치(적치 대기 · 창고 전체)로 받은 줄은 null. */
  putawayLocationId: number | null;
  putawayLocationCode: string | null;
}

export interface ShopfloorReceiptDetail {
  shopfloorReceipt: ShopfloorReceiptView;
  lines: ShopfloorReceiptLineView[];
}

/** PDA 로 입고한 작업자 이름 — 전표에 작업자 칸이 없고 감사 기록에만 남는다. */
export async function receiverWorkerNames(
  db: Pick<Prisma.TransactionClient, 'audit_event' | 'worker'>, rows: readonly Pick<ShopfloorReceiptRow, 'shopfloor_receipt_id' | 'received_by'>[],
): Promise<Map<bigint, string>> {
  const ids = rows.filter((row) => row.received_by === null).map((row) => row.shopfloor_receipt_id);
  if (ids.length === 0) return new Map();
  const audits = await db.audit_event.findMany({
    where: { target_type_code: 'SHOPFLOOR_RECEIPT', target_id: { in: ids }, event_type_code: 'CREATE', terminal_id: { not: null } },
    select: { target_id: true, after_value: true },
  });
  const workerOf = new Map(audits.map((audit) => [audit.target_id, BigInt((audit.after_value as { workerId: string }).workerId)]));
  const workers = workerOf.size === 0 ? [] : await db.worker.findMany({
    where: { worker_id: { in: [...new Set(workerOf.values())] } }, select: { worker_id: true, worker_name: true },
  });
  const nameOf = new Map(workers.map((worker) => [worker.worker_id, worker.worker_name]));
  return new Map([...workerOf].flatMap(([id, workerId]) => { const name = nameOf.get(workerId); return name === undefined ? [] : [[id, name] as const]; }));
}

/** 목록도 상세도 이 하나로 낸다 — `lines` 를 계약 description 대로 항상 채운다(1+N 회피). */
export function shopfloorReceiptView(row: ShopfloorReceiptRow, workerNames: ReadonlyMap<bigint, string>): ShopfloorReceiptView {
  return {
    shopfloorReceiptId: Number(row.shopfloor_receipt_id),
    shopfloorReceiptNo: row.shopfloor_receipt_no,
    goodsIssueId: Number(row.goods_issue_id),
    goodsIssueNo: row.goods_issue.goods_issue_no,
    workOrderId: row.work_order_id === null ? null : Number(row.work_order_id),
    destinationLocationId: row.destination_location_id === null ? null : Number(row.destination_location_id),
    receivedAt: row.received_at.toISOString(),
    receivedBy: row.received_by === null ? null : Number(row.received_by),
    receivedByName: row.app_user?.user_name ?? workerNames.get(row.shopfloor_receipt_id) ?? null,
    statusCode: row.status_code,
    versionNo: row.version_no,
    stockPosted: row.goods_issue.in_transit,
    cancelledAt: row.cancelled_at === null ? null : row.cancelled_at.toISOString(),
    cancelledByName: row.cancelled_by_user?.user_name ?? row.cancelled_worker?.worker_name ?? null,
    cancelReason: row.cancel_reason,
    lines: row.shopfloor_receipt_line.map(shopfloorReceiptLineView),
  };
}

export function shopfloorReceiptLineView(row: ShopfloorReceiptLineRow): ShopfloorReceiptLineView {
  return {
    shopfloorReceiptLineId: Number(row.shopfloor_receipt_line_id),
    shopfloorReceiptId: Number(row.shopfloor_receipt_id),
    goodsIssueLineId: Number(row.goods_issue_line_id),
    itemId: Number(row.item_id),
    lotId: Number(row.lot_id),
    itemCode: row.item.item_code,
    itemName: row.item.item_name,
    lotNo: row.lot.lot_no,
    issuedQty: Number(row.issued_qty),
    receivedQty: Number(row.received_qty),
    // Prisma 타입은 `Decimal?`(GENERATED 컬럼이라 널 허용으로 낸다) 이지만 DB 에서는
    // `issued_qty`·`received_qty` 가 둘 다 NOT NULL 이라 STORED 파생값이 절대 널이 아니다.
    // 도달 불가 — 값을 도출하는 것이 아니라 널 가드일 뿐이다(I-9.md §4-4).
    varianceQty: row.variance_qty === null ? 0 : Number(row.variance_qty),
    uomId: Number(row.uom_id),
    varianceReasonCode: row.variance_reason_code,
    putawayLocationId: row.putaway_location_id === null ? null : Number(row.putaway_location_id),
    putawayLocationCode: row.putaway_location?.location_code ?? null,
  };
}
