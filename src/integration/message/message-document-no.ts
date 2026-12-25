import { Prisma } from '@prisma/client';

import { DAY_DOCUMENT_TARGET, dayDocumentNo } from '../erp/day/day-document';
import { dayTableNamed } from '../erp/day/day-tables';
import { RelayValues } from '../erp/outbound-rows';

type Db = Pick<
  Prisma.TransactionClient,
  'work_order' | 'inventory_transaction' | 'goods_receipt' | 'inbound_lot' | 'shipment' | 'tracking_transmission' | 'erp_day_document'
>;
type Lookup = (db: Db, ids: bigint[]) => Promise<{ id: bigint; no: string }[]>;

/** 송신 메시지의 대상 표에서 사람이 읽는 문서 번호를 찾는다(점검 57). 없는 대상 유형은 null 이다. */
const OUTBOUND_LOOKUPS: Record<string, Lookup> = {
  WORK_ORDER: async (db, ids) =>
    (await db.work_order.findMany({ where: { work_order_id: { in: ids } }, select: { work_order_id: true, work_order_no: true } }))
      .map((row) => ({ id: row.work_order_id, no: row.work_order_no })),
  // 재고 거래 번호가 곧 업무 문서 번호다(GI-·ST-·CF-).
  INVENTORY_TRANSACTION: async (db, ids) =>
    (await db.inventory_transaction.findMany({
      where: { inventory_transaction_id: { in: ids } }, select: { inventory_transaction_id: true, transaction_no: true },
    })).map((row) => ({ id: row.inventory_transaction_id, no: row.transaction_no })),
  GOODS_RECEIPT: async (db, ids) =>
    (await db.goods_receipt.findMany({ where: { goods_receipt_id: { in: ids } }, select: { goods_receipt_id: true, goods_receipt_no: true } }))
      .map((row) => ({ id: row.goods_receipt_id, no: row.goods_receipt_no })),
  INBOUND_LOT: async (db, ids) =>
    (await db.inbound_lot.findMany({ where: { inbound_lot_id: { in: ids } }, select: { inbound_lot_id: true, inbound_lot_no: true } }))
      .map((row) => ({ id: row.inbound_lot_id, no: row.inbound_lot_no })),
  SHIPMENT: async (db, ids) =>
    (await db.shipment.findMany({ where: { shipment_id: { in: ids } }, select: { shipment_id: true, shipment_no: true } }))
      .map((row) => ({ id: row.shipment_id, no: row.shipment_no })),
  // flowtrack 자재 차감에서 못 뺀 몫(전송 하나) — 그 W/O 번호.
  TRACKING_SHORTAGE: async (db, ids) =>
    (await db.tracking_transmission.findMany({
      where: { tracking_transmission_id: { in: ids } }, select: { tracking_transmission_id: true, work_order: { select: { work_order_no: true } } },
    })).flatMap((row) => (row.work_order === null ? [] : [{ id: row.tracking_transmission_id, no: row.work_order.work_order_no }])),
  // 하루 묶음 — ERP 에 적히는 전표번호. 생산입고에는 전표번호 칸이 없어 ERP W/O 번호다.
  [DAY_DOCUMENT_TARGET]: async (db, ids) =>
    (await db.erp_day_document.findMany({
      where: { erp_day_document_id: { in: ids } }, select: { erp_day_document_id: true, relay_table_name: true, document_values: true },
    })).map((row) => ({
      id: row.erp_day_document_id,
      no: dayTableNamed(row.relay_table_name).documentNoColumn === null
        ? String((row.document_values as RelayValues).PRODT_ORDER_NO) : dayDocumentNo(row.erp_day_document_id),
    })),
};

interface MessageForDocumentNo {
  integration_message_id: bigint;
  direction_code: string;
  target_type_code: string;
  target_id: bigint;
  payload: Prisma.JsonValue;
}

/**
 * 메시지마다 문서 번호 — 수신은 받은 내용의 ERP 업무 키(`payload.key` · 예 `PO2612152|1`),
 * 송신은 대상 표의 번호. 못 찾으면 맵에 없다(화면은 그때 messageKey 를 보인다).
 */
export async function messageDocumentNos(db: Db, rows: readonly MessageForDocumentNo[]): Promise<Map<bigint, string>> {
  const result = new Map<bigint, string>();
  const outbound = new Map<string, MessageForDocumentNo[]>();
  for (const row of rows) {
    if (row.direction_code === 'INBOUND') {
      const key = payloadKey(row.payload);
      if (key !== null) result.set(row.integration_message_id, key);
    } else if (OUTBOUND_LOOKUPS[row.target_type_code] !== undefined) {
      outbound.set(row.target_type_code, [...(outbound.get(row.target_type_code) ?? []), row]);
    }
  }
  await Promise.all([...outbound].map(async ([type, group]) => {
    const found = new Map((await OUTBOUND_LOOKUPS[type](db, [...new Set(group.map((row) => row.target_id))])).map((row) => [row.id, row.no]));
    for (const row of group) {
      const no = found.get(row.target_id);
      if (no !== undefined) result.set(row.integration_message_id, no);
    }
  }));
  return result;
}

function payloadKey(payload: Prisma.JsonValue): string | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const key = payload.key;
  return typeof key === 'string' && key !== '' ? key : null;
}
