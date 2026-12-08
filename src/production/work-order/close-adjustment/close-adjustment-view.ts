import { Prisma } from '@prisma/client';

import { CLOSE_ADJUSTMENT_DOCUMENT } from './close-adjustment.constants';

/** 기록 한 줄을 읽을 때 붙이는 이름(LOT·품목·단위·계정·작업자). */
export interface CloseAdjustmentNames {
  lots: ReadonlyMap<bigint, { lotNo: string; itemCode: string; itemName: string; uomCode: string }>;
  users: ReadonlyMap<bigint, string>;
  workers: ReadonlyMap<bigint, string>;
  /** 단말 등록 기록 → 그 단말 코드(등록 감사 기록). */
  terminals: ReadonlyMap<bigint, string>;
  /** 채움 차감 원장 → 줄인 위치 이름(첫 줄). 되돌림 원장은 돌아간 재공 위치 이름. */
  stockLocations: ReadonlyMap<bigint, string>;
}

type Row = Prisma.work_order_close_adjustmentGetPayload<object>;

/** 계약 `WorkOrderCloseAdjustment` — 값 없는 칸은 키를 생략한다. */
export function closeAdjustmentView(row: Row, names: CloseAdjustmentNames) {
  const lot = names.lots.get(row.lot_id);
  const opt = <T>(key: string, value: T | null | undefined) => (value === null || value === undefined ? {} : { [key]: value });
  return {
    adjustmentId: Number(row.work_order_close_adjustment_id),
    workOrderId: Number(row.work_order_id),
    kind: row.kind_code,
    lotId: Number(row.lot_id),
    lotNo: lot?.lotNo ?? '',
    itemId: Number(row.item_id),
    itemCode: lot?.itemCode ?? '',
    itemName: lot?.itemName ?? '',
    ...opt('qty', row.qty === null ? null : row.qty.toNumber()),
    ...opt('uomCode', row.qty === null ? null : lot?.uomCode),
    ...opt('reason', row.reason_text),
    ...opt('stockPosted', row.stock_posted),
    ...opt('stockLocationName', row.inventory_transaction_id === null ? null : names.stockLocations.get(row.inventory_transaction_id)),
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
  const [lots, users, workers, audits, ledger] = await Promise.all([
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
        location_inventory_transaction_line_from_location_idTolocation: { select: { location_name: true } },
        location_inventory_transaction_line_to_location_idTolocation: { select: { location_name: true } },
      },
    }),
  ]);
  const stockLocations = new Map<bigint, string>();
  for (const line of ledger) {
    const name = (line.location_inventory_transaction_line_from_location_idTolocation ?? line.location_inventory_transaction_line_to_location_idTolocation)?.location_name;
    if (name !== undefined && !stockLocations.has(line.inventory_transaction_id)) stockLocations.set(line.inventory_transaction_id, name);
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
  };
}
