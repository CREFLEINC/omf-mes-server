import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import {
  NO_WIP_QUANTITY,
  STOCK_DIRECT_REGISTRATION_SOURCE,
  WORK_ORDER_LOT_SOURCE,
  wipQuantities,
  wipRemaining,
} from '../../core/lot';
import { MES_MANAGED_OPERATION } from '../../core/work-order';
import { PrismaService } from '../../prisma/prisma.service';
import { isPreviousOperation } from './wip-input-rules';

/** 남은 수량을 넘는 반제품 투입·조정(409) — 원장이 없어 실적·투입·옛 자동 연결·조정 합으로 막는다(피처 016 FR-011 · 018 FR-002). */
export const WIP_QTY_EXCEEDED = 'WIP_QTY_EXCEEDED';

/** 투입 W/O — 품목과 그 공정의 Routing·순번. */
export interface WipInputWorkOrder {
  item_id: bigint;
  routing_operation: { routing_id: bigint; operation_seq: number };
}

/** 반제품 LOT — 품목과 만든 W/O(원천). */
export interface WipInputLot {
  item_id: bigint;
  source_type_code: string;
  source_id: bigint;
}

/**
 * 반제품 투입의 참조 판정(R-3) — BOM 대신 «같은 품목 → 바로 앞 공정»을 본다. 트랜잭션 «밖»이다.
 * 수량은 잠금 안에서 본다(`assertWipRemainingWithin`).
 */
export async function assertWipInput(prisma: PrismaService, workOrder: WipInputWorkOrder, lot: WipInputLot): Promise<void> {
  if (lot.item_id !== workOrder.item_id) throw one(field('lotId', ERROR_CODE.INVALID, '다른 품목의 반제품입니다.'));
  const { routing_id, operation_seq } = workOrder.routing_operation;
  const [producedProcessId, before] = await Promise.all([
    producedProcessOf(prisma, lot),
    prisma.routing_operation.findMany({
      where: { routing_id, operation_seq: { lt: operation_seq }, ...MES_MANAGED_OPERATION },
      select: { operation_seq: true, process_id: true },
    }),
  ]);
  if (producedProcessId === null || !isPreviousOperation(before, operation_seq, producedProcessId)) {
    throw one(field('lotId', ERROR_CODE.INVALID, '이 W/O 의 앞 공정 반제품이 아닙니다.'));
  }
}

/**
 * 반제품을 만든 공정(공정 마스터) — W/O 가 만든 것은 그 W/O 공정, 재고 직접 등록은 등록 기록의 출처 공정(투입할 공정의
 * 바로 앞 공정 · omf-all-around#376)이다. 다른 원천은 반제품 투입을 받지 않는다(null).
 */
export async function producedProcessOf(
  prisma: Pick<PrismaService, 'work_order' | 'stock_direct_registration'>,
  lot: Pick<WipInputLot, 'source_type_code' | 'source_id'>,
): Promise<bigint | null> {
  if (lot.source_type_code === WORK_ORDER_LOT_SOURCE) {
    const workOrder = await prisma.work_order.findUnique({
      where: { work_order_id: lot.source_id },
      select: { routing_operation: { select: { process_id: true } } },
    });
    return workOrder?.routing_operation.process_id ?? null;
  }
  if (lot.source_type_code === STOCK_DIRECT_REGISTRATION_SOURCE) {
    const registration = await prisma.stock_direct_registration.findUnique({
      where: { stock_direct_registration_id: lot.source_id },
      select: { source_process_id: true },
    });
    return registration?.source_process_id ?? null;
  }
  return null;
}

/**
 * 남은 수량 — LOT 행을 잠근 «뒤» 다시 센다. 두 단말이 같은 반제품을 동시에 넣으면 뒤엣것이 앞엣것의 투입을 보고 막힌다.
 * `FOR NO KEY UPDATE` — LOT 을 참조하는 행(투입·계보)의 FK 잠금과 부딪히지 않는다.
 */
export async function assertWipRemainingWithin(tx: Prisma.TransactionClient, lotId: bigint, inputQty: number): Promise<void> {
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lotId} FOR NO KEY UPDATE`;
  const quantity = (await wipQuantities(tx, [lotId])).get(lotId) ?? NO_WIP_QUANTITY;
  const remaining = wipRemaining(quantity);
  if (new Prisma.Decimal(inputQty).lessThanOrEqualTo(remaining)) return;
  throw new ContractException(
    HttpStatus.CONFLICT,
    [field('inputQty', WIP_QTY_EXCEEDED, `남은 수량을 넘습니다 (남은 ${remaining.toString()})`)],
    // 화면 문구의 근거 — 옛 자동 연결·조정(018 FR-001)이 있으면 「투입 = 실적 − 남은」이 아니라 실적 − 남은 − 연결 + 조정이다.
    { meta: {
      remainingQty: remaining.toNumber(), producedQty: quantity.produced.toNumber(),
      chainedQty: quantity.chained.toNumber(), adjustedQty: quantity.adjusted.toNumber(),
    } },
  );
}
