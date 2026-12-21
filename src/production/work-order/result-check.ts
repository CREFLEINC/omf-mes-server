import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { CompletionJudgment, judgeCompletion } from './completion';
import { ACTIVE_RESULT_WHERE, CANCELLED_RESULT_MESSAGE, isCancelledResult } from './work-order-progress';

export interface ResultCheck {
  orderQty: number;
  goodQty: number;
  projectedGoodQty: number;
  overQty: number;
  completionJudgmentCode: CompletionJudgment;
}

type Db = Pick<Prisma.TransactionClient, 'work_order' | 'production_result'>;

/**
 * 실적 저장 전 초과 확인(사용자 결정 2026-12-21) — 이 양품을 저장하면 W/O 양품 누계가 얼마가 되고 지시를 얼마나 넘는지.
 * 저장하지 않고, 넘어도 등록을 막지 않는다(POP 이 묻고 저장한다). 누계·판정은 W/O 진척(`progressOf`)과 같은 셈이다.
 * `replacedResultId` 는 정정할 실적 — 그 실적의 양품을 빼고 새 값을 더한다. 정정 저장과 같이 이미 정정된 실적은 받지 않는다.
 */
export async function checkResult(db: Db, workOrderId: bigint, goodQty: number, replacedResultId?: bigint): Promise<ResultCheck> {
  const order = await db.work_order.findUnique({ where: { work_order_id: workOrderId }, select: { order_qty: true } });
  if (order === null) throw new NotFoundException('없는 MES W/O 입니다.');
  const [{ _sum }, replaced] = await Promise.all([
    db.production_result.aggregate({ where: { work_order_id: workOrderId, ...ACTIVE_RESULT_WHERE }, _sum: { good_qty: true } }),
    replacedResultId === undefined ? null : replacedGoodQty(db, workOrderId, replacedResultId),
  ]);
  const current = new Prisma.Decimal(_sum.good_qty ?? 0);
  const projected = current.minus(replaced ?? 0).plus(goodQty);
  return {
    orderQty: order.order_qty.toNumber(),
    goodQty: current.toNumber(),
    projectedGoodQty: projected.toNumber(),
    overQty: Prisma.Decimal.max(projected.minus(order.order_qty), 0).toNumber(),
    completionJudgmentCode: judgeCompletion(projected, order.order_qty),
  };
}

async function replacedGoodQty(db: Db, workOrderId: bigint, resultId: bigint): Promise<Prisma.Decimal> {
  const row = await db.production_result.findUnique({
    where: { production_result_id: resultId },
    select: {
      work_order_id: true, corrects_production_result_id: true, good_qty: true, defect_qty: true, hold_qty: true, scrap_qty: true, rework_qty: true,
      _count: { select: { corrected_by_production_results: true } },
    },
  });
  if (row === null || row.work_order_id !== workOrderId) {
    throw one(field('productionResultId', ERROR_CODE.INVALID, '이 W/O 의 실적이 아닙니다.'));
  }
  if (row._count.corrected_by_production_results > 0) {
    throw one(field('productionResultId', ERROR_CODE.STATE_LOCKED, '이미 정정된 실적입니다. 최신 정정본을 정정하십시오.'));
  }
  if (isCancelledResult(row)) throw one(field('productionResultId', ERROR_CODE.STATE_LOCKED, CANCELLED_RESULT_MESSAGE));
  return row.good_qty;
}
