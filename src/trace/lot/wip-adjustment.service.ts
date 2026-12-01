import { HttpStatus, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { NO_WIP_QUANTITY, WIP_LOT_TYPE, wipQuantities, wipRemaining } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { wipAdjustmentError } from './wip-adjustment-rules';

/** 계약 `WipAdjustmentCreate`. */
export interface WipAdjustmentCreate {
  adjustQty: number;
  reasonCode: string;
  memo?: string;
}

const REASON_GROUP = 'WIP_ADJUST_REASON';

/** 계약 `WipAdjustment` — 등록한 조정 한 줄과 그 뒤 남은 수량. */
export interface WipAdjustmentView {
  wipLotAdjustmentId: number;
  lotId: number;
  adjustQty: number;
  uomId: number;
  reasonCode: string;
  memo?: string;
  adjustedBy: number;
  adjustedAt: string;
  remainingQty: number;
}

/**
 * 반제품 조정(피처 018 FR-010~013 · contracts §10) — W-03-01 반제품 LOT 상세의 [조정]. LOT 을 `FOR NO KEY UPDATE` 로 잡고(투입과 같은 잠금)
 * 남은 수량을 다시 센 뒤 규칙(`wipAdjustmentError`)을 본다 — 동시 투입·조정이어도 0 아래로 내려가지 않는다(FR-012).
 * ⛔ W/O 를 잠그지 않는다 — 조정은 W/O 기록이 아니라 017 최종 마감 잠금과 무관하다(FR-013). 품질 상태와도 무관하다. 원장·ERP 없음.
 */
@Injectable()
export class WipAdjustmentService {
  constructor(private readonly prisma: PrismaService, private readonly idempotency: IdempotencyService) {}

  async create(request: Request, lotId: number, body: WipAdjustmentCreate): Promise<WipAdjustmentView> {
    const userId = currentSession(request)?.userId;
    if (userId === undefined) throw new UnauthorizedException('세션이 필요합니다.');
    const adjustQty = new Prisma.Decimal(body.adjustQty);
    if (adjustQty.isZero()) throw one(field('adjustQty', ERROR_CODE.RANGE, '조정 수량은 0 일 수 없습니다.'));
    const context = idempotencyContextOf(request, HttpStatus.CREATED);
    const replay = await this.idempotency.replayExisting<WipAdjustmentView>(context);
    if (replay !== undefined) return replay.body;
    const lot = await this.prisma.lot.findUnique({ where: { lot_id: lotId }, select: { lot_id: true, lot_type_code: true, plant_id: true, uom_id: true } });
    if (lot === null) throw new NotFoundException('없는 LOT 입니다.');
    if (lot.lot_type_code !== WIP_LOT_TYPE) throw one(field('lotId', ERROR_CODE.INVALID, '반제품 LOT 이 아닙니다.'));
    const reason = await this.prisma.code_value.findFirst({
      where: { code: body.reasonCode, is_active: true, code_group: { group_code: REASON_GROUP } }, select: { code: true },
    });
    if (reason === null) throw one(field('reasonCode', ERROR_CODE.INVALID, '없는 조정 사유입니다.'));
    return (await this.idempotency.run(context, async (tx) => {
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lot.lot_id} FOR NO KEY UPDATE`;
      const quantity = (await wipQuantities(tx, [lot.lot_id])).get(lot.lot_id) ?? NO_WIP_QUANTITY;
      const error = wipAdjustmentError(adjustQty, { remaining: wipRemaining(quantity), adjusted: quantity.adjusted });
      if (error !== null) {
        throw error.code === 'RANGE'
          ? one(field('adjustQty', ERROR_CODE.RANGE, error.message))
          : new ContractException(HttpStatus.CONFLICT, [field('adjustQty', error.code, error.message)], { meta: { limitQty: error.limit } });
      }
      const memo = body.memo?.trim() ?? '';
      const row = await tx.wip_lot_adjustment.create({ data: {
        lot_id: lot.lot_id, plant_id: lot.plant_id, adjust_qty: adjustQty, uom_id: lot.uom_id, reason_code: body.reasonCode,
        memo: memo === '' ? null : memo, adjusted_by: BigInt(userId), idempotency_key: context.key,
      } });
      const after = wipRemaining({ ...quantity, adjusted: quantity.adjusted.plus(adjustQty) });
      return {
        wipLotAdjustmentId: Number(row.wip_lot_adjustment_id), lotId: Number(row.lot_id), adjustQty: adjustQty.toNumber(), uomId: Number(row.uom_id),
        reasonCode: row.reason_code, ...(row.memo === null ? {} : { memo: row.memo }), adjustedBy: Number(row.adjusted_by),
        adjustedAt: row.adjusted_at.toISOString(), remainingQty: after.toNumber(),
      };
    })).body;
  }
}
