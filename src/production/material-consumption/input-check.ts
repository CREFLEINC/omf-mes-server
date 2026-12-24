import { HttpStatus, NotFoundException } from '@nestjs/common';

import { ContractException, ERROR_CODE, ErrorItem, MessageLocale, field, translateMessage } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { remainingQty } from '../work-order/close-adjustment/close-adjustment-rules';
import { FINALIZED_MESSAGES, finalizedWorkOrderIds } from '../work-order/final-close-guard';
import { loadIssuedLots } from '../work-order/issued-lots';
import { BagSource } from './bag-takeover';
import { EarlierStock, earlierStockOf } from './inbound-fifo';
import { INPUT_LOT_SELECT, INPUT_WORK_ORDER_SELECT, InputLot, MATERIAL_LOT_TYPE, inputLotError, judgeInputItem, judgeInputSource } from './input-judgment';

/** 계약 `InputCheckResult` — 거절이면 투입 등록이 냈을 400 의 첫 오류다. */
export interface InputCheckResult {
  accepted: boolean;
  code?: string;
  field?: string;
  message?: string;
  /** 투입하면 이 W/O 가 갖게 되는 그 봉지의 양 — 화면이 투입 수량을 미리 채운다. */
  remainingQty?: number;
  uomCode?: string;
  /** 받지만 먼저 쓸 입하 묶음이 남아 있다 — 안내만 한다. */
  earlierStock?: EarlierStock;
}

/**
 * 투입 미리 판정(사용자 결정 2026-12-16) — POP 이 스캔 직후 부른다. 저장하지 않고 수량·단위는 보지 않는다.
 * 거절도 200 이라 오류 필터를 지나지 않는다 — 문구를 여기서 번역한다.
 */
export async function checkInput(prisma: PrismaService, workOrderId: bigint, lotId: bigint, locale: MessageLocale): Promise<InputCheckResult> {
  const { error, lot, takeover } = await inputError(prisma, workOrderId, lotId);
  if (error === null) {
    if (lot?.lot_type_code !== MATERIAL_LOT_TYPE) return { accepted: true };
    const issued = (await loadIssuedLots(prisma, workOrderId)).lots.find((row) => row.lotId === lot.lot_id);
    const qty = takeover?.qty ?? (issued === undefined ? null : remainingQty(issued.tally));
    const { uom_code: uomCode } = await prisma.uom.findUniqueOrThrow({ where: { uom_id: lot.uom_id }, select: { uom_code: true } });
    const earlier = await earlierStockOf(prisma, workOrderId, lot);
    return { accepted: true, ...(qty === null ? {} : { remainingQty: qty.toNumber(), uomCode }), ...(earlier === null ? {} : { earlierStock: earlier }) };
  }
  return {
    accepted: false, code: error.code, ...(error.field === undefined ? {} : { field: error.field }), message: translateMessage(error.message, locale),
  };
}

/** 투입 등록과 같은 차례로 본다 — 최종 마감은 등록이 트랜잭션 안에서 맨 뒤에 본다. */
async function inputError(prisma: PrismaService, workOrderId: bigint, lotId: bigint): Promise<{ error: ErrorItem | null; lot: InputLot | null; takeover?: BagSource | null }> {
  const [workOrder, lot] = await Promise.all([
    prisma.work_order.findUnique({ where: { work_order_id: workOrderId }, select: INPUT_WORK_ORDER_SELECT }),
    prisma.lot.findUnique({ where: { lot_id: lotId }, select: INPUT_LOT_SELECT }),
  ]);
  if (workOrder === null) throw new NotFoundException('없는 MES W/O 입니다.');
  const lotError = inputLotError(lot, lot?.item_id);
  if (lotError !== null || lot === null) return { error: lotError, lot };
  let takeover: BagSource | null;
  try {
    await judgeInputItem(prisma, workOrder, lot);
    ({ takeover } = await judgeInputSource(prisma, workOrderId, lot, null));
  } catch (error) {
    if (error instanceof ContractException && error.getStatus() === Number(HttpStatus.BAD_REQUEST)) return { error: error.errors[0], lot };
    throw error;
  }
  const finalized = (await finalizedWorkOrderIds(prisma, [workOrderId])).has(workOrderId);
  return { error: finalized ? field('workOrderId', ERROR_CODE.STATE_LOCKED, FINALIZED_MESSAGES.INPUT) : null, lot, takeover };
}
