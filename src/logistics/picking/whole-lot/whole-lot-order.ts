import { Prisma } from '@prisma/client';

import { ConflictException } from '../../../common/errors';

/**
 * 통째 지시서(피처 021) — 원천 출고 요청이 `whole_lot` 인 피킹 지시. 생산 창고 W/O 출고는 LOT 통째·지시서 한 번 완료라
 * 줄 피킹(`:pick`)·화면이 만든 출고(`POST /logistics/goods-issues`)를 쓰지 않는다(plan D-2·D-3).
 */
export async function isWholeLotOrder(db: Prisma.TransactionClient, pickingOrderId: bigint): Promise<boolean> {
  const row = await db.picking_order.findUnique({ where: { picking_order_id: pickingOrderId }, select: { whole_lot: true } });
  return row?.whole_lot === true;
}

/** 409 — 재로드로 풀리지 않는 상태 거절. 봉투는 계약 `ConflictResponse` + `code`. */
export function stateLocked(message: string): ConflictException {
  return new ConflictException('user', message, { code: 'STATE_LOCKED' });
}

/** 통째 지시서 목록 조건 — 지시서 머리의 `whole_lot`(줄이 없는 통째 지시서도 있다 · 품목 단위 피킹 1단계). */
export function wholeLotOrderWhere(wholeLot: boolean): Prisma.picking_orderWhereInput {
  return { whole_lot: wholeLot };
}
