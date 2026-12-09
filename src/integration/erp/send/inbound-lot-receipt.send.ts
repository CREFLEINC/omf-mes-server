import { Prisma } from '@prisma/client';

import { erpReceiptLinesOfInboundLot, sharesByOrderAge } from '../../../logistics/inbound-lot/inbound-lot-erp';
import { byOrderAge } from '../../../logistics/inbound-lot/po-auto-allocate';
import { PrismaService } from '../../../prisma/prisma.service';
import { CustomsClearances } from '../customs-clearance';
import { RowDraft } from '../outbound-rows';
import { ORDER_LINE, POP_INF_KEY_LENGTH, rowOf } from './goods-receipt-row';

const FINALIZED = 'FINALIZED';

/**
 * 새 흐름 입하 LOT 의 구매입고(omf-all-around#265 · R-25). 최종 마감한 입하 LOT 하나를 ERP 발주 라인마다 한 행으로 바꾼다.
 * - 인터페이스 키는 입하 LOT 번호, 입고 일시는 최종 마감 시각이다(사용자 결정 2026-12-10). 입고가 여러 건이라 입고 시각을 하나로 정할 수 없다.
 * - ERP 로 가는 입고 합(`erpReceiptLinesOfInboundLot`)을 발주일·P/O 번호·라인 번호 순으로 배정에 채운다(`sharesByOrderAge`).
 *   MES 발주 몫은 그 순서대로 수량만 채우고 행은 만들지 않는다. 배정을 다 채우고 남는 양(「P/O 없음」)도 가지 않는다.
 * - 그 밖 칸(창고·공급사·구매그룹·수불유형·통관번호·검사 여부)은 입고별 구매입고와 같다(`rowOf`).
 * 최종 마감 뒤 입하 LOT 은 바뀌지 않아(R-24) 다시 보내도 같은 행이 나온다.
 */
export async function inboundLotReceiptRows(prisma: PrismaService, customs: CustomsClearances, inboundLotId: bigint): Promise<RowDraft[]> {
  const inboundLot = await prisma.inbound_lot.findUniqueOrThrow({
    where: { inbound_lot_id: inboundLotId },
    select: {
      inbound_lot_no: true,
      status_code: true,
      finalized_at: true,
      uom_id: true,
      plant: { select: { plant_code: true, timezone_code: true } },
      item: { select: { item_code: true, base_uom_id: true } },
      uom: { select: { uom_code: true } },
      inbound_receipt_line: {
        select: {
          inspection_required: true,
          inbound_receipt_po_allocation: { select: { allocated_qty: true, purchase_order_line: { select: ORDER_LINE } } },
        },
      },
    },
  });
  const at = `입하 LOT ${inboundLot.inbound_lot_no}`;
  if (inboundLot.status_code !== FINALIZED || inboundLot.finalized_at === null) throw new Error(`${at} 이 최종 마감되지 않았다`);
  if (inboundLot.inbound_lot_no.length > POP_INF_KEY_LENGTH) {
    throw new Error(`${at} — 번호가 인터페이스 키 칸(${POP_INF_KEY_LENGTH}자)보다 길다`);
  }
  const lines = await erpReceiptLinesOfInboundLot(prisma, inboundLotId);
  // 수불은 품목 기본단위로 한다(9/3 고객 답). 입고별 구매입고와 같다.
  if (inboundLot.uom_id !== inboundLot.item.base_uom_id || lines.some((line) => line.uomId !== inboundLot.uom_id)) {
    throw new Error(`${at} — 단위가 품목 기본단위와 달라 환산이 필요하다`);
  }
  const allocations = inboundLot.inbound_receipt_line.inbound_receipt_po_allocation.map((row) => ({
    orderLine: row.purchase_order_line,
    purchaseOrderLineId: row.purchase_order_line.purchase_order_line_id,
    orderDate: row.purchase_order_line.purchase_order.order_date.toISOString().slice(0, 10),
    purchaseOrderNo: row.purchase_order_line.purchase_order.purchase_order_no,
    lineNo: row.purchase_order_line.line_no,
    qty: row.allocated_qty,
  }));
  const received = lines.reduce((sum, line) => sum.plus(line.receiptQty), new Prisma.Decimal(0));
  const shares = sharesByOrderAge(received, allocations);
  const receipt = { label: at, goods_receipt_no: inboundLot.inbound_lot_no, receipt_datetime: inboundLot.finalized_at, plant: inboundLot.plant };

  const rows: RowDraft[] = [];
  const done = new Set<bigint>();
  for (const { orderLine, purchaseOrderLineId } of [...allocations].sort(byOrderAge)) {
    const qty = shares.get(purchaseOrderLineId) ?? new Prisma.Decimal(0);
    // 행의 키가 P/O 라인이라, 같은 P/O 라인의 배정이 둘이어도 몫을 합쳐 한 행으로 보낸다.
    if (done.has(purchaseOrderLineId) || orderLine.purchase_order.erp_purchase_order_no === null || qty.lessThanOrEqualTo(0)) continue;
    done.add(purchaseOrderLineId);
    if (orderLine.uom_id !== inboundLot.uom_id) throw new Error(`${at} — 단위가 발주 라인과 달라 환산이 필요하다`);
    const share = {
      orderLine,
      itemCode: inboundLot.item.item_code,
      uomCode: inboundLot.uom.uom_code,
      qty,
      inspected: inboundLot.inbound_receipt_line.inspection_required,
    };
    rows.push(rowOf(receipt, share, await customs.forReceipt(orderLine)));
  }
  return rows;
}
