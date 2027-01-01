import { HttpStatus, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, MessageLocale, field, translateMessage } from '../../common/errors';
import { inProcessQty } from '../../core/inventory-posting';
import { readInProcessRows } from '../../core/inventory-posting/in-process-balance';
import { COUNTED_CONSUMPTION, NO_WIP_QUANTITY, WIP_LOT_TYPE, wipQuantities, wipRemaining } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { usableQty } from '../work-order/close-adjustment/close-adjustment-rules';
import { FINALIZED_MESSAGES, finalizedWorkOrderIds } from '../work-order/final-close-guard';
import { loadIssuedLots } from '../work-order/issued-lots';
import { EarlierStock, earlierStockOf } from './inbound-fifo';
import {
  INPUT_LOT_SELECT, INPUT_WORK_ORDER_SELECT, InputLot, MATERIAL_LOT_TYPE, assertMobileStarted, assertNotCancelled, inputLotError, judgeInputItem, judgeInputSource,
} from './input-judgment';

/** 계약 `InputCheckResult` — 거절이면 투입 등록이 냈을 400 의 첫 오류다. */
export interface InputCheckResult {
  accepted: boolean;
  code?: string;
  field?: string;
  message?: string;
  /** 투입할 수 있는 그 LOT 의 양 — 화면이 투입 수량을 미리 채운다. 자재는 이미 투입한 양을 빼지 않은 값이다(`acceptedQty`). */
  remainingQty?: number;
  uomCode?: string;
  /** 받지만 먼저 쓸 입하 묶음이 남아 있다 — 안내만 한다. */
  earlierStock?: EarlierStock;
}

/**
 * 투입 미리 판정(사용자 결정 2026-12-16) — POP·PDA 가 스캔 직후 부른다. 저장하지 않고 수량·단위는 보지 않는다.
 * 거절도 200 이라 오류 필터를 지나지 않는다 — 문구를 여기서 번역한다. `mobile` 은 PDA 가 부를 때만 참이다(등록과 같은 조건).
 */
export async function checkInput(
  prisma: PrismaService, workOrderId: bigint, lotId: bigint, locale: MessageLocale, mobile: boolean,
): Promise<InputCheckResult> {
  const judged = await judge(prisma, workOrderId, lotId, mobile);
  if ('error' in judged) {
    const { error } = judged;
    return { accepted: false, code: error.code, ...(error.field === undefined ? {} : { field: error.field }), message: translateMessage(error.message, locale) };
  }
  const { lot, inProcess } = judged;
  const qty = await acceptedQty(prisma, workOrderId, lot, inProcess);
  const { uom_code: uomCode } = await prisma.uom.findUniqueOrThrow({ where: { uom_id: lot.uom_id }, select: { uom_code: true } });
  const earlier = lot.lot_type_code === MATERIAL_LOT_TYPE ? await earlierStockOf(prisma, workOrderId, lot) : null;
  return { accepted: true, ...(qty === null ? {} : { remainingQty: qty.toNumber(), uomCode }), ...(earlier === null ? {} : { earlierStock: earlier }) };
}

/**
 * 자재 LOT 은 이 W/O 가 가진 양이다 — 이미 투입한 양은 빼지 않는다(화면이 투입 기록을 빼서 쓴다).
 * 자재가 아닌 LOT 은 지금 투입할 수 있는 양이다(사용자 결정 2026-12-26) — 공정 반제품은 남은 수량(투입 등록이 409 로 막는 그 값),
 * 재공에 있는 생산 LOT 은 재공 재고, 출고됐거나 넘겨받은 생산 LOT 은 가진 양에서 이 W/O 의 투입을 뺀 양이다.
 */
async function acceptedQty(prisma: PrismaService, workOrderId: bigint, lot: InputLot, inProcess: boolean): Promise<Prisma.Decimal | null> {
  if (lot.lot_type_code === WIP_LOT_TYPE) return wipRemaining((await wipQuantities(prisma, [lot.lot_id])).get(lot.lot_id) ?? NO_WIP_QUANTITY);
  if (inProcess) return inProcessQty((await readInProcessRows(prisma, [lot.lot_id])).get(lot.lot_id));
  const issued = (await loadIssuedLots(prisma, workOrderId)).lots.find((row) => row.lotId === lot.lot_id);
  if (issued === undefined) return null;
  if (lot.lot_type_code === MATERIAL_LOT_TYPE) return usableQty(issued.tally);
  const { _sum } = await prisma.material_consumption.aggregate({
    where: { work_order_id: workOrderId, lot_id: lot.lot_id, ...COUNTED_CONSUMPTION }, _sum: { input_qty: true },
  });
  return Prisma.Decimal.max(usableQty(issued.tally).minus(_sum.input_qty ?? 0), 0);
}

/** 투입 등록과 같은 차례로 본다 — 최종 마감은 등록이 트랜잭션 안에서 맨 뒤에 본다. */
async function judge(
  prisma: PrismaService, workOrderId: bigint, lotId: bigint, mobile: boolean,
): Promise<{ error: ErrorItem } | { lot: InputLot; inProcess: boolean }> {
  const [workOrder, lot] = await Promise.all([
    prisma.work_order.findUnique({ where: { work_order_id: workOrderId }, select: INPUT_WORK_ORDER_SELECT }),
    prisma.lot.findUnique({ where: { lot_id: lotId }, select: INPUT_LOT_SELECT }),
  ]);
  if (workOrder === null) throw new NotFoundException('없는 MES W/O 입니다.');
  const lotError = inputLotError(lot, lot?.item_id);
  if (lotError !== null || lot === null) return { error: lotError ?? field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.') };
  let inProcess: boolean;
  try {
    if (mobile) {
      assertNotCancelled(workOrder.status_code);
      await assertMobileStarted(prisma, workOrderId);
    }
    await judgeInputItem(prisma, workOrder, lot);
    ({ inProcess } = await judgeInputSource(prisma, workOrderId, lot, null));
  } catch (error) {
    if (error instanceof ContractException && error.getStatus() === Number(HttpStatus.BAD_REQUEST)) return { error: error.errors[0] };
    throw error;
  }
  const finalized = (await finalizedWorkOrderIds(prisma, [workOrderId])).has(workOrderId);
  return finalized ? { error: field('workOrderId', ERROR_CODE.STATE_LOCKED, FINALIZED_MESSAGES.INPUT) } : { lot, inProcess };
}
