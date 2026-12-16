import { Prisma } from '@prisma/client';

import { CLOSE_ADJUSTMENT_DOCUMENT, SCRAP_REASON_GROUP } from './close-adjustment.constants';

/** 재고가 선 위치 — 화면이 「별칭 (위치코드)」로 보인다. */
interface StockLocation { location_code: string; location_name: string; alias_name: string | null }
const STOCK_LOCATION = { select: { location_code: true, location_name: true, alias_name: true } } as const;

/** 기록 한 줄을 읽을 때 붙이는 이름(LOT·품목·단위·계정·작업자). */
export interface CloseAdjustmentNames {
  lots: ReadonlyMap<bigint, { lotNo: string; itemCode: string; itemName: string; uomCode: string }>;
  users: ReadonlyMap<bigint, string>;
  workers: ReadonlyMap<bigint, string>;
  /** 단말 등록 기록 → 그 단말 코드(등록 감사 기록). */
  terminals: ReadonlyMap<bigint, string>;
  /** 채움 차감 원장 → 줄인 위치(첫 줄). 되돌림 원장은 돌아간 재공 위치. */
  stockLocations: ReadonlyMap<bigint, StockLocation>;
  /** 창고로 넣은 되돌림 기록 → 그 제품 입고 전표 번호와 입고 위치. */
  receipts: ReadonlyMap<bigint, { no: string; location: StockLocation | undefined }>;
  /** 보낸 W/O · 받은 W/O 번호. */
  workOrders: ReadonlyMap<bigint, string>;
  /** 폐기 사유 코드 → 코드 이름(SCRAP_REASON). */
  scrapReasons: ReadonlyMap<string, string>;
}

type Row = Prisma.work_order_close_adjustmentGetPayload<object>;
const LOT_RETURN = 'PRODUCTION_LOT_RETURN';

/** 계약 `WorkOrderCloseAdjustment` — 값 없는 칸은 키를 생략한다. */
export function closeAdjustmentView(row: Row, names: CloseAdjustmentNames) {
  const lot = names.lots.get(row.lot_id);
  const opt = <T>(key: string, value: T | null | undefined) => (value === null || value === undefined ? {} : { [key]: value });
  const receipt = names.receipts.get(row.work_order_close_adjustment_id);
  const stockLocation = row.inventory_transaction_id === null ? null : receipt?.location ?? names.stockLocations.get(row.inventory_transaction_id);
  return {
    adjustmentId: Number(row.work_order_close_adjustment_id),
    workOrderId: Number(row.work_order_id),
    workOrderNo: names.workOrders.get(row.work_order_id) ?? '',
    // 넘김 — 조회한 W/O 가 `toWorkOrderId` 면 받은 넘김, `workOrderId` 면 보낸 넘김이다(자기 자신에게는 못 넘긴다).
    ...opt('toWorkOrderId', row.to_work_order_id === null ? null : Number(row.to_work_order_id)),
    ...opt('toWorkOrderNo', row.to_work_order_id === null ? null : names.workOrders.get(row.to_work_order_id)),
    kind: row.kind_code,
    lotId: Number(row.lot_id),
    lotNo: lot?.lotNo ?? '',
    itemId: Number(row.item_id),
    itemCode: lot?.itemCode ?? '',
    itemName: lot?.itemName ?? '',
    ...opt('qty', row.qty === null ? null : row.qty.toNumber()),
    ...opt('uomCode', row.qty === null ? null : lot?.uomCode),
    ...opt('reason', row.reason_text),
    ...opt('reasonCode', row.reason_code),
    ...opt('reasonName', row.reason_code === null ? null : names.scrapReasons.get(row.reason_code) ?? row.reason_code),
    ...opt('stockPosted', row.stock_posted),
    ...opt('stockLocationName', stockLocation?.location_name),
    ...opt('stockLocationCode', stockLocation?.location_code),
    ...opt('stockLocationAliasName', stockLocation?.alias_name),
    ...opt('destination', row.kind_code !== LOT_RETURN ? null : receipt === undefined ? 'IN_PROCESS' : 'WAREHOUSE'),
    ...opt('goodsReceiptNo', receipt?.no),
    ...opt('terminalKindCode', row.terminal_kind_code),
    ...opt('terminalCode', names.terminals.get(row.work_order_close_adjustment_id)),
    ...opt('workerName', row.worker_id === null ? null : names.workers.get(row.worker_id)),
    createdAt: row.created_at.toISOString(),
    ...opt('createdByName', row.created_by === null ? null : names.users.get(row.created_by)),
    ...opt('cancelledAt', row.cancelled_at?.toISOString()),
    ...opt('cancelledByName', row.cancelled_by === null ? null : names.users.get(row.cancelled_by)),
  };
}
export type CloseAdjustmentView = ReturnType<typeof closeAdjustmentView>;

/** 줄들에 붙일 이름을 한 번에 읽는다. */
export async function loadCloseAdjustmentNames(db: Prisma.TransactionClient, rows: readonly Row[]): Promise<CloseAdjustmentNames> {
  const lotIds = [...new Set(rows.map((row) => row.lot_id))];
  const userIds = [...new Set(rows.flatMap((row) => [row.created_by, row.cancelled_by]).filter((id): id is bigint => id !== null))];
  const workerIds = [...new Set(rows.map((row) => row.worker_id).filter((id): id is bigint => id !== null))];
  const terminalRows = rows.filter((row) => row.terminal_kind_code !== null).map((row) => row.work_order_close_adjustment_id);
  const postings = rows.flatMap((row) => (row.inventory_transaction_id === null || row.posting_business_date === null ? []
    : [{ inventory_transaction_id: row.inventory_transaction_id, business_date: row.posting_business_date }]));
  const returnIds = rows.filter((row) => row.kind_code === LOT_RETURN).map((row) => row.work_order_close_adjustment_id);
  const workOrderIds = [...new Set(rows.flatMap((row) => (row.to_work_order_id === null ? [row.work_order_id] : [row.work_order_id, row.to_work_order_id])))];
  const reasonCodes = [...new Set(rows.map((row) => row.reason_code).filter((code): code is string => code !== null))];
  const [lots, users, workers, audits, ledger, receipts, workOrders, reasons] = await Promise.all([
    db.lot.findMany({ where: { lot_id: { in: lotIds } }, select: { lot_id: true, lot_no: true, item: { select: { item_code: true, item_name: true } }, uom: { select: { uom_code: true } } } }),
    userIds.length === 0 ? [] : db.app_user.findMany({ where: { app_user_id: { in: userIds } }, select: { app_user_id: true, user_name: true } }),
    workerIds.length === 0 ? [] : db.worker.findMany({ where: { worker_id: { in: workerIds } }, select: { worker_id: true, worker_name: true } }),
    terminalRows.length === 0 ? [] : db.audit_event.findMany({
      where: { target_type_code: CLOSE_ADJUSTMENT_DOCUMENT, event_type_code: 'CREATE', target_id: { in: terminalRows }, terminal_id: { not: null } },
      select: { target_id: true, terminal_id: true },
    }),
    postings.length === 0 ? [] : db.inventory_transaction_line.findMany({
      where: { OR: postings }, orderBy: { line_no: 'asc' },
      select: {
        inventory_transaction_id: true,
        location_inventory_transaction_line_from_location_idTolocation: STOCK_LOCATION,
        location_inventory_transaction_line_to_location_idTolocation: STOCK_LOCATION,
      },
    }),
    returnIds.length === 0 ? [] : db.goods_receipt.findMany({
      where: { source_document_type_code: CLOSE_ADJUSTMENT_DOCUMENT, source_document_id: { in: returnIds } },
      select: { source_document_id: true, goods_receipt_no: true, goods_receipt_line: { select: { location: STOCK_LOCATION }, take: 1 } },
    }),
    db.work_order.findMany({ where: { work_order_id: { in: workOrderIds } }, select: { work_order_id: true, work_order_no: true } }),
    reasonCodes.length === 0 ? [] : db.code_value.findMany({
      where: { code_group: { group_code: SCRAP_REASON_GROUP }, code: { in: reasonCodes } }, select: { code: true, code_name: true },
    }),
  ]);
  const stockLocations = new Map<bigint, StockLocation>();
  for (const line of ledger) {
    const location = line.location_inventory_transaction_line_from_location_idTolocation ?? line.location_inventory_transaction_line_to_location_idTolocation;
    if (location !== null && !stockLocations.has(line.inventory_transaction_id)) stockLocations.set(line.inventory_transaction_id, location);
  }
  const codes = new Map((audits.length === 0 ? [] : await db.terminal.findMany({
    where: { terminal_id: { in: audits.map((row) => row.terminal_id as bigint) } }, select: { terminal_id: true, terminal_code: true },
  })).map((terminal) => [terminal.terminal_id, terminal.terminal_code]));
  return {
    lots: new Map(lots.map((lot) => [lot.lot_id, { lotNo: lot.lot_no, itemCode: lot.item.item_code, itemName: lot.item.item_name, uomCode: lot.uom.uom_code }])),
    users: new Map(users.map((user) => [user.app_user_id, user.user_name])),
    workers: new Map(workers.map((worker) => [worker.worker_id, worker.worker_name])),
    terminals: new Map(audits.flatMap((row) => {
      const code = codes.get(row.terminal_id as bigint);
      return code === undefined ? [] : [[row.target_id, code] as const];
    })),
    stockLocations,
    workOrders: new Map(workOrders.map((row) => [row.work_order_id, row.work_order_no])),
    scrapReasons: new Map(reasons.map((row) => [row.code, row.code_name])),
    receipts: new Map(receipts.map((row) => [row.source_document_id as bigint, { no: row.goods_receipt_no, location: row.goods_receipt_line[0]?.location }])),
  };
}
