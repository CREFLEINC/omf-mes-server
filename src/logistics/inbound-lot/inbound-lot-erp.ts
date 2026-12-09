import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { APPLIED_CONCESSION, LIVE_RECEIPT_STATUSES, MATERIAL_RECEIPT } from '../goods-receipt/erp-receipt';
import { OrderAge, byOrderAge } from './po-auto-allocate';

/** 최종 마감 묶음의 대상 — 새 흐름 입하 LOT 하나가 ERP 구매입고 한 건이다(omf-all-around#265 · R-25). */
export const INBOUND_LOT_TARGET = 'INBOUND_LOT';

/** P/O 배정 한 줄 — 그 라인의 채움 순서 재료와 함께. */
export interface OrderAgeAllocation extends OrderAge {
  purchaseOrderLineId: bigint;
  qty: Prisma.Decimal;
}

/**
 * ERP 로 갈 입고 수량을 P/O 라인에 나눈다 — 발주일·P/O 번호·라인 번호 순으로 배정을 채운다. 배정을 만든 순서가 아니다:
 * W-01-16 이 배정을 통째로 갈아 끼워 id 순서에는 뜻이 없다. 입고가 배정 합보다 적으면(폐기·반품·불량창고·특채) 뒤 라인부터 덜 받고,
 * 넘는 양은 「P/O 없음」이라 어느 라인에도 가지 않는다. 돌려주는 것은 P/O 라인 → 채운 수량(0 도 싣는다).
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

/**
 * 입하 LOT 하나에서 ERP 구매입고로 가는 입고 줄 — 취소되지 않은 자재 입고이고, 불량창고가 아니고, 특채 LOT 이 아니다
 * (입고별 송신의 `erpReceiptLinesOf` 와 같은 기준). 입고 줄의 입하 줄 칸이 아니라 «LOT 소속»으로 고른다 — 선별·분리가 LOT 을 다른
 * 입하 LOT 으로 옮겨도 입고 줄의 그 칸은 그대로다. 선별 자식(`LOT_SPLIT`)도 같은 입하 LOT 을 가져 함께 잡힌다.
 */
export async function erpReceiptLinesOfInboundLot(
  db: Pick<PrismaService, 'goods_receipt_line'>,
  inboundLotId: bigint,
): Promise<InboundLotErpReceiptLine[]> {
  const lines = await db.goods_receipt_line.findMany({
    where: {
      lot: { inbound_lot_id: inboundLotId, concession: { none: { status_code: APPLIED_CONCESSION } } },
      goods_receipt: {
        status_code: { in: LIVE_RECEIPT_STATUSES },
        receipt_type_code: MATERIAL_RECEIPT,
        warehouse: { is_defect: false },
      },
    },
    select: { receipt_qty: true, uom_id: true },
  });
  return lines.map((line) => ({ receiptQty: line.receipt_qty, uomId: line.uom_id }));
}
