import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { PostingEndpoint, inProcessQty, lockInProcessRows, takeInProcess } from '../../core/inventory-posting';
import { WORK_ORDER_LOT_SOURCE } from '../../core/lot';
import { IN_PROCESS_WAREHOUSE } from '../../core/material-issue/production-warehouse';

interface ReceiptLines {
  warehouseId: number;
  lines: readonly { lotId: number; receiptQty: number }[];
}

/** 재공창고 자체는 입고 창고가 아니다 — 입고 창고가 재공창고면 거절을 돌려준다. */
export async function inProcessWarehouseRefusal(tx: Prisma.TransactionClient, warehouseId: bigint): Promise<ContractException | null> {
  const warehouse = await tx.warehouse.findUnique({ where: { warehouse_id: warehouseId }, select: { warehouse_type_code: true } });
  if (warehouse?.warehouse_type_code !== IN_PROCESS_WAREHOUSE) return null;
  return new ContractException(HttpStatus.BAD_REQUEST, [
    field('warehouseId', ERROR_CODE.INVALID, '재공창고에는 입고할 수 없습니다 — 재공 재고는 생산 실적이 잡습니다.'),
  ]);
}

/**
 * 입고 줄마다의 출발 끝 — 재공 W/O 가 만든 생산 LOT 은 재공에서 꺼내 옮긴다(사용자 결정 2026-12-08 · 사람이 창고에 넣는 순간
 * 재공을 떠난다). 재공과 무관한 LOT 줄은 undefined 다 — 지금처럼 「들어왔다」로 전기한다.
 * 재공에 남은 만큼만 옮긴다: 실적보다 많이 넣거나 같은 LOT 을 두 번 넣지 못한다. 재공창고 자체는 입고 창고가 아니다.
 * LOT 조회가 내는 입고 가능 수량(`productReceivable`)이 이 셈을 따른다 — 바꾸면 같이 고친다.
 * ⛔ 전기 트랜잭션 안에서 부른다 — 재공 잔액 행을 잠근 채 판정한다.
 */
export async function inProcessSourcesWithin(tx: Prisma.TransactionClient, input: ReceiptLines): Promise<(PostingEndpoint | undefined)[]> {
  const refusal = await inProcessWarehouseRefusal(tx, BigInt(input.warehouseId));
  if (refusal !== null) throw refusal;
  const lots = await tx.lot.findMany({
    where: { lot_id: { in: input.lines.map((line) => BigInt(line.lotId)) }, source_type_code: WORK_ORDER_LOT_SOURCE },
    select: { lot_id: true, source_id: true },
  });
  const inProcessOrders = new Set((await tx.work_order.findMany({
    where: { work_order_id: { in: lots.map((lot) => lot.source_id) }, in_process_location_id: { not: null } },
    select: { work_order_id: true },
  })).map((row) => row.work_order_id));
  const inProcessLots = lots.filter((lot) => inProcessOrders.has(lot.source_id)).map((lot) => lot.lot_id);
  if (inProcessLots.length === 0) return input.lines.map(() => undefined);

  const rows = await lockInProcessRows(tx, inProcessLots);
  const errors: ErrorItem[] = [];
  const sources = input.lines.map((line, index) => {
    const lotId = BigInt(line.lotId);
    if (!inProcessLots.includes(lotId)) return undefined;
    const left = inProcessQty(rows.get(lotId));
    const takes = takeInProcess(rows.get(lotId), new Prisma.Decimal(line.receiptQty));
    if (takes === null) {
      errors.push(field(`lines[${index}].receiptQty`, ERROR_CODE.INVALID, `이 LOT 은 재공에 ${left.toString()} 남아 있습니다 — 그보다 많이 입고할 수 없습니다.`));
      return undefined;
    }
    // 입고 줄 하나는 원장 줄 하나다 — 재공 잔액이 품질 상태로 갈린 LOT 은 한 행에 남은 만큼씩 나눠 넣는다.
    if (takes.length > 1) {
      errors.push(field(`lines[${index}].receiptQty`, ERROR_CODE.INVALID,
        `이 LOT 의 재공 재고가 품질 상태별로 나뉘어 있습니다 — ${takes[0].qty.toString()} 이하로 나눠 입고해 주세요.`));
      return undefined;
    }
    return takes[0].from;
  });
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return sources;
}
