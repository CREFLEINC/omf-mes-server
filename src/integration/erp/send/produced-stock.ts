import { ErpProductOrder, erpProductOrders } from '../../../core/lot';
import { IF_WO_CLOSE, MES_LINK_SUFFIX } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { MESSAGE_STATUS } from '../../message/integration-message.service';
import { StockLine, StockWarehouse } from './stock-ledger';

/** 그 W/O 의 생산입고가 아직 ERP 로 나가지 않았다 — 실패로 두지 않고 나갈 때까지 기다린다. */
export class AwaitingProductionReceipt extends Error {}

/** 나간 창고를 ERP 가 아는 창고로 바꾼 줄. `receivedAt` 은 그 제품의 생산입고가 생긴 때다. */
export type SentLine = Omit<StockLine, 'from'> & { from: StockWarehouse; receivedAt?: Date };

/**
 * 만든 제품이 재공창고에서 나갔거나 처음 창고에 들어온 줄을 ERP W/O 의 창고에서 나간 것으로 바꾼다(사용자 결정 2026-12-25) — ERP 는
 * 생산입고를 ERP W/O 의 창고에 넣고 재공창고를 모른다. 생산입고가 나가지 않는 제품은 ERP 에 없으므로 뺀다. 다른 줄은 그대로다.
 */
export async function fromErpWarehouse(prisma: PrismaService, lines: readonly StockLine[]): Promise<SentLine[]> {
  const isMade = (line: StockLine): boolean => line.from === null || line.from.typeCode === 'IN_PROCESS';
  const orders = await erpProductOrders(prisma, lines.filter(isMade).flatMap(({ lotId }) => (lotId === null ? [] : [lotId])));
  const receipts = await receiptsOf(prisma, [...orders.values()]);
  const sent: SentLine[] = [];
  for (const line of lines) {
    if (!isMade(line)) {
      sent.push({ ...line, from: line.from as StockWarehouse });
      continue;
    }
    const order = line.lotId === null ? undefined : orders.get(line.lotId);
    if (order === undefined) continue;
    const receipt = receipts.get(order.workOrderId);
    if (receipt?.sent !== true) {
      if (receipt?.done === true) continue;
      throw new AwaitingProductionReceipt(`W/O ${order.workOrderNo} 의 생산입고가 ERP 로 나간 뒤에 보낸다`);
    }
    sent.push({ ...line, from: await warehouseOf(prisma, order), receivedAt: receipt.made_at });
  }
  return sent;
}

/** 줄들의 생산입고 가운데 가장 늦은 것이 생긴 때 — 전표 날짜가 그보다 앞서지 않는다. */
export function lastReceivedAt(lines: readonly SentLine[]): Date | undefined {
  return lines.flatMap(({ receivedAt }) => receivedAt ?? []).sort((a, b) => a.getTime() - b.getTime()).at(-1);
}

async function warehouseOf(prisma: PrismaService, order: ErpProductOrder): Promise<StockWarehouse> {
  if (order.warehouseCode === null) throw new Error(`ERP W/O ${order.erpOrderNo} 에 입고 창고(SL_CD)가 없다`);
  const warehouse = await prisma.warehouse.findFirst({
    where: { plant_id: order.plantId, warehouse_code: order.warehouseCode }, select: { warehouse_id: true, warehouse_type_code: true },
  });
  if (warehouse === null) throw new Error(`ERP W/O ${order.erpOrderNo} 의 입고 창고 ${order.warehouseCode} 가 MES 에 없다`);
  return { id: warehouse.warehouse_id, code: order.warehouseCode, typeCode: warehouse.warehouse_type_code, plantCode: order.plantCode };
}

/** W/O 마다 생산입고 송신이 생긴 때 · 나갔는가 · 모두 끝났는가. 최종 마감 전이면 없다. */
async function receiptsOf(prisma: PrismaService, orders: readonly ErpProductOrder[]): Promise<Map<bigint, { made_at: Date; sent: boolean; done: boolean }>> {
  if (orders.length === 0) return new Map();
  const rows = await prisma.$queryRaw<{ work_order_id: bigint; made_at: Date; sent: boolean; done: boolean }[]>`
    SELECT w.work_order_id, min(im.created_at) AS made_at, bool_and(im.status_code = ${MESSAGE_STATUS.DONE}) AS done,
           bool_or(EXISTS (SELECT 1 FROM integration.erp_day_document_line l WHERE l.source_message_id = im.integration_message_id)
             OR EXISTS (SELECT 1 FROM integration.erp_outbound_row r WHERE r.integration_message_id = im.integration_message_id)) AS sent
      FROM production.work_order w
      JOIN integration.integration_message im
        ON im.message_key IN (${IF_WO_CLOSE} || ':' || w.work_order_no, ${IF_WO_CLOSE} || ':' || w.work_order_no || ${MES_LINK_SUFFIX})
     WHERE w.work_order_id = ANY(${orders.map((order) => order.workOrderId)}::bigint[])
     GROUP BY w.work_order_id`;
  return new Map(rows.map((row) => [row.work_order_id, row]));
}
