import { Prisma } from '@prisma/client';

import { IF_GOODS_RECEIPT, OutboxService, Tx, outboxMessageKey } from '../../core/outbox';
import { PrismaService } from '../../prisma/prisma.service';
import { LIVE_RECEIPT_STATUSES, MATERIAL_RECEIPT } from '../goods-receipt/erp-receipt';
import { OrderAge, byOrderAge } from './po-auto-allocate';

/** 최종 마감 묶음의 대상 — 새 흐름 입하 LOT 하나가 ERP 구매입고 한 건이다(omf-all-around#265 · R-25). */
export const INBOUND_LOT_TARGET = 'INBOUND_LOT';

/** 재고 재등록 이동 문서의 상태 — 반출·도착이 한 번에 끝나 전기완료로 태어난다(`stock-reinstatement-posting.ts`). */
const REINSTATED = 'POSTED';

/** P/O 배정 한 줄. 채우는 순서를 정하는 발주일·P/O 번호·라인 번호를 함께 든다. */
export interface OrderAgeAllocation extends OrderAge {
  purchaseOrderLineId: bigint;
  qty: Prisma.Decimal;
}

/**
 * ERP 로 갈 입고 수량을 발주일·P/O 번호·라인 번호 순으로 P/O 배정에 채운다. W-01-16 이 배정을 통째로 갈아 끼우므로
 * 배정 id 순서는 쓰지 않는다. 입고가 배정 합보다 적으면(폐기·반품) 뒤 라인부터 덜 받고, 넘는 양은 「P/O 없음」이라
 * 어느 라인에도 가지 않는다. P/O 라인마다 채운 수량을 돌려준다(0 도 싣는다).
 */
export function sharesByOrderAge(qty: Prisma.Decimal, allocations: readonly OrderAgeAllocation[]): Map<bigint, Prisma.Decimal> {
  const shares = new Map<bigint, Prisma.Decimal>();
  let rest = qty;
  for (const row of [...allocations].sort(byOrderAge)) {
    const share = Prisma.Decimal.min(rest, row.qty);
    shares.set(row.purchaseOrderLineId, (shares.get(row.purchaseOrderLineId) ?? new Prisma.Decimal(0)).plus(share));
    rest = rest.minus(share);
  }
  return shares;
}

export interface InboundLotErpReceiptLine {
  receiptQty: Prisma.Decimal;
  uomId: bigint;
}

/** 불량창고로 받은 양 가운데 재등록으로 일반 창고에 들어온 양 — 받은 양을 넘지 않는다(받은 순서대로 채운다). */
export function revivedLines(defectReceivedQty: Prisma.Decimal, reinstated: readonly InboundLotErpReceiptLine[]): InboundLotErpReceiptLine[] {
  let rest = defectReceivedQty;
  return reinstated.flatMap((line) => {
    const receiptQty = Prisma.Decimal.min(rest, line.receiptQty);
    rest = rest.minus(receiptQty);
    return receiptQty.greaterThan(0) ? [{ receiptQty, uomId: line.uomId }] : [];
  });
}

/**
 * 입하 LOT 하나에서 ERP 구매입고로 가는 수량 줄 — 일반 창고에 실제로 들어온 양이다(사용자 결정 2026-12-25).
 * - 취소되지 않은 자재 입고 가운데 일반 창고로 받은 것. 특채 LOT 도 넣는다 — 불합격이었다가 살아난 자재도 산 자재다
 *   (입고별 송신 `erpInboundLines` 는 특채를 뺀다 · 이전 데이터라 그대로 둔다).
 * - 불량창고로 받았다가 재고 재등록(정상 처분 · 특채 · 재검 합격한 재작업)으로 일반 창고에 들어온 양. 불량창고로 받은 양까지만 센다 —
 *   일반 창고로 받았다가 불량창고를 거쳐 돌아온 양은 위 입고가 이미 셌다.
 * - 불량창고에 남은 양 · 폐기 · 반품은 가지 않는다. 최종 마감은 불량창고 재고가 다 나간 뒤에만 된다(`inbound-lot-finalizable.ts`).
 * LOT 이 속한 입하 LOT(`lot.inbound_lot_id`)으로 고른다. 입고 줄의 입하 줄 칸은 선별·분리로 LOT 이 다른 입하 LOT 으로 옮겨져도
 * 그대로라 쓰지 않는다. 선별 자식(`LOT_SPLIT`)도 같은 입하 LOT 을 가져 함께 잡힌다.
 */
export async function erpReceiptLinesOfInboundLot(
  db: Pick<PrismaService, 'goods_receipt_line' | 'stock_transfer_line'>,
  inboundLotId: bigint,
): Promise<InboundLotErpReceiptLine[]> {
  const [receipts, reinstated] = await Promise.all([
    db.goods_receipt_line.findMany({
      where: {
        lot: { inbound_lot_id: inboundLotId },
        goods_receipt: { status_code: { in: LIVE_RECEIPT_STATUSES }, receipt_type_code: MATERIAL_RECEIPT },
      },
      select: { receipt_qty: true, uom_id: true, goods_receipt: { select: { warehouse: { select: { is_defect: true } } } } },
    }),
    db.stock_transfer_line.findMany({
      where: {
        lot: { inbound_lot_id: inboundLotId },
        stock_transfer: {
          disposition_decision_id: { not: null }, status_code: REINSTATED,
          warehouse_stock_transfer_to_warehouse_idTowarehouse: { is_defect: false },
        },
      },
      orderBy: { stock_transfer_line_id: 'asc' },
      select: { received_qty: true, uom_id: true },
    }),
  ]);
  const line = (row: { receipt_qty: Prisma.Decimal; uom_id: bigint }): InboundLotErpReceiptLine => ({ receiptQty: row.receipt_qty, uomId: row.uom_id });
  const toDefect = receipts.filter((row) => row.goods_receipt.warehouse.is_defect).map(line);
  const defectReceivedQty = toDefect.reduce((sum, row) => sum.plus(row.receiptQty), new Prisma.Decimal(0));
  return [
    ...receipts.filter((row) => !row.goods_receipt.warehouse.is_defect).map(line),
    ...revivedLines(defectReceivedQty, reinstated.map((row) => ({ receiptQty: row.received_qty, uomId: row.uom_id }))),
  ];
}

/** 최종 마감 묶음의 키 — 입하 LOT 번호. 최종 마감은 되돌릴 수 없어(R-24) 한 입하 LOT 은 한 번만 적재된다. */
export function inboundLotMessageKey(inboundLotNo: string): string {
  return outboxMessageKey(IF_GOODS_RECEIPT, inboundLotNo);
}

/**
 * 최종 마감한 입하 LOT 의 구매입고 묶음 하나를 적재한다. ERP 로 갈 행이 없는 입하 LOT(MES 발주 몫·P/O 없음뿐)도 적재하고,
 * 그 묶음은 보낼 때 행 없이 완료로 닫힌다. 여기서 걸러 내면 최종 마감했는데 왜 안 갔는지를 연동 이력에서 볼 수 없다.
 */
export async function enqueueInboundLotReceipt(tx: Tx, outbox: OutboxService, inboundLot: { id: bigint; no: string }): Promise<void> {
  await outbox.enqueue(tx, {
    interfaceCode: IF_GOODS_RECEIPT,
    messageKey: inboundLotMessageKey(inboundLot.no),
    targetTypeCode: INBOUND_LOT_TARGET,
    targetId: inboundLot.id,
    payload: { inboundLotNo: inboundLot.no },
  });
}

/**
 * 묶음 없이 최종 마감된 입하 LOT 을 찾아 적재한다. 최종 마감이 묶음을 적재하기 전(omf-all-around#265 전)에 마감한 것들이다.
 * 이전 데이터(PER_RECEIPT)는 최종 마감될 수 없어(`ck_inbound_lot_per_receipt`) 전송 방식을 따로 거르지 않는다.
 * ⛔ 마이그레이션 INSERT 로 하지 않는다. 블루-그린 전환 중 옛 보내기 실행기가 이 대상을 입고 id 로 읽는다. 그래서 새 보내기
 *    실행기가 리스를 잡은 첫 회차에 부른다(`ErpSendRunner`).
 */
export async function enqueueMissingInboundLotReceipts(prisma: PrismaService, outbox: OutboxService): Promise<number> {
  const missing = await prisma.$queryRaw<{ inbound_lot_id: bigint; inbound_lot_no: string }[]>`
    SELECT il.inbound_lot_id, il.inbound_lot_no
      FROM trace.inbound_lot il
     WHERE il.status_code = 'FINALIZED'
       AND NOT EXISTS (SELECT 1 FROM integration.integration_message m
                        WHERE m.target_type_code = ${INBOUND_LOT_TARGET} AND m.target_id = il.inbound_lot_id
                          AND m.interface_code = ${IF_GOODS_RECEIPT})
     ORDER BY il.finalized_at, il.inbound_lot_id`;
  for (const row of missing) {
    await enqueueInboundLotReceipt(prisma, outbox, { id: row.inbound_lot_id, no: row.inbound_lot_no });
  }
  return missing.length;
}
