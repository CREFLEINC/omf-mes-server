import { Prisma } from '@prisma/client';

/** 계약 `MaterialPurge`. */
export interface MaterialPurgeView {
  purgeId: number;
  occurredAt: string;
  recordedAt: string;
  workOrderId: number;
  workSessionId: number | null;
  lotId: number;
  lotNo: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  purgeQty: number;
  uomId: number;
  uomCode: string;
  reasonCode: string;
  reasonName: string;
  equipmentId: number | null;
  workerNo: string;
  workerName: string;
  remarks: string | null;
  cancelledAt: string | null;
}

type Db = Pick<Prisma.TransactionClient, 'lot' | 'item' | 'uom' | 'worker' | 'code_value'>;
type PurgeRow = Prisma.material_purgeGetPayload<object>;

export const PURGE_REASON_GROUP = 'PURGE_REASON';

/** 표에 관계 칸이 없어 이름은 따로 읽는다 — 목록 한 쪽 안의 id 만 모아 한 번씩. */
export async function materialPurgeViews(db: Db, rows: readonly PurgeRow[]): Promise<MaterialPurgeView[]> {
  const ids = (pick: (row: PurgeRow) => bigint) => [...new Set(rows.map(pick))];
  const [lots, items, uoms, workers, reasons] = await Promise.all([
    db.lot.findMany({ where: { lot_id: { in: ids((row) => row.lot_id) } }, select: { lot_id: true, lot_no: true } }),
    db.item.findMany({ where: { item_id: { in: ids((row) => row.item_id) } }, select: { item_id: true, item_code: true, item_name: true } }),
    db.uom.findMany({ where: { uom_id: { in: ids((row) => row.uom_id) } }, select: { uom_id: true, uom_code: true } }),
    db.worker.findMany({ where: { worker_id: { in: ids((row) => row.worker_id) } }, select: { worker_id: true, worker_no: true, worker_name: true } }),
    db.code_value.findMany({
      where: { code_group: { group_code: PURGE_REASON_GROUP }, code: { in: [...new Set(rows.map((row) => row.reason_code))] } },
      select: { code: true, code_name: true },
    }),
  ]);
  const lot = new Map(lots.map((row) => [row.lot_id, row]));
  const item = new Map(items.map((row) => [row.item_id, row]));
  const uom = new Map(uoms.map((row) => [row.uom_id, row]));
  const worker = new Map(workers.map((row) => [row.worker_id, row]));
  const reason = new Map(reasons.map((row) => [row.code, row.code_name]));
  return rows.map((row) => ({
    purgeId: Number(row.material_purge_id),
    occurredAt: row.occurred_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    workOrderId: Number(row.work_order_id),
    workSessionId: row.work_session_id === null ? null : Number(row.work_session_id),
    lotId: Number(row.lot_id),
    lotNo: lot.get(row.lot_id)?.lot_no ?? '',
    itemId: Number(row.item_id),
    itemCode: item.get(row.item_id)?.item_code ?? '',
    itemName: item.get(row.item_id)?.item_name ?? '',
    purgeQty: row.purge_qty.toNumber(),
    uomId: Number(row.uom_id),
    uomCode: uom.get(row.uom_id)?.uom_code ?? '',
    reasonCode: row.reason_code,
    reasonName: reason.get(row.reason_code) ?? row.reason_code,
    equipmentId: row.equipment_id === null ? null : Number(row.equipment_id),
    workerNo: worker.get(row.worker_id)?.worker_no ?? '',
    workerName: worker.get(row.worker_id)?.worker_name ?? '',
    remarks: row.remarks,
    cancelledAt: row.cancelled_at === null ? null : row.cancelled_at.toISOString(),
  }));
}
