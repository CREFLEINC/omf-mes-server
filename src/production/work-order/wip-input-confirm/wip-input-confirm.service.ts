import { HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../../auth/session-resolver.service';
import { ERROR_CODE, field, one } from '../../../common/errors';
import { IdempotencyService } from '../../../common/idempotency';
import { idempotencyContextOf } from '../../../common/master';
import { WIP_LOT_TYPE } from '../../../core/lot';
import { NumberingService } from '../../../core/numbering';
import { PrismaService } from '../../../prisma/prisma.service';
import { MaterialConsumptionView, materialConsumptionView } from '../../material-consumption/material-consumption-view';
import { CONSUMPTION_STATUS, CONSUMPTION_TYPE_DEFAULT, LOT_NORMAL } from '../../material-consumption/material-consumption.constants';
import { assertWipInput, assertWipRemainingWithin } from '../../material-consumption/wip-input';
import { assertNotFinalized } from '../final-close-guard';
import { wipReconcileOf } from '../wip-reconcile-load';

/** 계약 `WipInputConfirmCreate` — 반제품 LOT·수량·사유. */
export interface WipInputConfirmCreate {
  lotId: number;
  qty: number;
  reason: string;
}

const NUMBERING_DOCUMENT = 'MATERIAL_CONSUMPTION';
const ADMIN_CONFIRM = 'ADMIN_CONFIRM';
export const NOT_WIP_TARGET_MESSAGE = '반제품 대조 대상이 아닌 작업지시입니다';

/**
 * 관리자 반제품 투입 확인(피처 018 FR-008b·c · K-1) — 최종 마감 전에 빠진 반제품 투입을 관리웹 계정이 사유와 함께 등록한다.
 * POP 투입과 «같은» 투입 기록(`material_consumption`)이고 길만 `ADMIN_CONFIRM`, 작업자 없이 계정(`created_by`)·사유(`remarks`)가 남는다.
 * 같은 잠금(W/O `FOR SHARE` → LOT `FOR NO KEY UPDATE` → 남은 수량)이라 POP 과 동시에 넣어도 0 아래로 내려가지 않는다.
 * ⛔ 취소는 없다 — 화면이 등록 전에 LOT·수량·부족을 다시 확인시킨다.
 */
@Injectable()
export class WipInputConfirmService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async create(request: Request, workOrderId: number, body: WipInputConfirmCreate): Promise<MaterialConsumptionView> {
    const userId = currentSession(request)?.userId;
    if (userId === undefined) throw new UnauthorizedException('세션이 필요합니다.');
    const reason = body.reason?.trim() ?? '';
    if (reason === '') throw one(field('reason', ERROR_CODE.REQUIRED, '사유를 입력하세요'));
    if (!(body.qty > 0)) throw one(field('qty', ERROR_CODE.RANGE, '수량은 0 보다 커야 합니다.'));
    const context = idempotencyContextOf(request, HttpStatus.CREATED);
    const replay = await this.idempotency.replayExisting<MaterialConsumptionView>(context);
    if (replay !== undefined) return replay.body;

    const id = BigInt(workOrderId);
    const { workOrder, lot } = await this.resolve(id, BigInt(body.lotId));
    const occurredAt = new Date();
    const consumptionNo = await this.numbering.next(NUMBERING_DOCUMENT, workOrder.plantId, occurredAt.toISOString().slice(0, 10));
    return (await this.idempotency.run(context, async (tx) => {
      await assertNotFinalized(tx, id, 'INPUT');
      await assertWipRemainingWithin(tx, lot.lot_id, body.qty);
      const created = await tx.material_consumption.create({
        data: {
          consumption_no: consumptionNo, work_order_id: id, bom_component_id: null, item_id: lot.item_id, lot_id: lot.lot_id,
          consumption_type_code: CONSUMPTION_TYPE_DEFAULT, actual_use_process_id: workOrder.processId, input_qty: body.qty, uom_id: lot.uom_id,
          // 등록 시각이 곧 투입 시각이다 — 최종 마감 매칭은 길 순위(관리자 확인은 현장 투입 뒤)를 먼저 본다(FR-006).
          occurred_at: occurredAt, worker_id: null, status_code: CONSUMPTION_STATUS, idempotency_key: context.key,
          remarks: reason, input_path_code: ADMIN_CONFIRM, created_by: userId,
        },
      });
      return materialConsumptionView(created);
    })).body;
  }

  /** 대조 대상 W/O(아니면 400 STATE_LOCKED) · 반제품 LOT(같은 품목·바로 앞 공정·정상 — 016 문구). 트랜잭션 «밖»이다. */
  private async resolve(workOrderId: bigint, lotId: bigint) {
    const [wo, lot] = await Promise.all([
      this.prisma.work_order.findUnique({
        where: { work_order_id: workOrderId },
        select: {
          item_id: true, routing_operation: { select: { routing_id: true, operation_seq: true, process_id: true } },
          production_plan: { select: { production_order: { select: { plant_id: true } } } }, production_line: { select: { plant_id: true } },
        },
      }),
      this.prisma.lot.findUnique({
        where: { lot_id: lotId },
        select: { lot_id: true, item_id: true, uom_id: true, status_code: true, lot_type_code: true, source_type_code: true, source_id: true },
      }),
    ]);
    if (wo === null) throw one(field('workOrderId', ERROR_CODE.INVALID, '없는 MES W/O 입니다.'));
    if ((await wipReconcileOf(this.prisma, workOrderId))?.target !== true) throw one(field('workOrderId', ERROR_CODE.STATE_LOCKED, NOT_WIP_TARGET_MESSAGE));
    if (lot === null) throw one(field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
    if (lot.lot_type_code !== WIP_LOT_TYPE) throw one(field('lotId', ERROR_CODE.INVALID, '반제품 LOT 이 아닙니다.'));
    await assertWipInput(this.prisma, wo, lot);
    if (lot.status_code !== LOT_NORMAL) throw one(field('lotId', ERROR_CODE.INVALID, '투입할 수 없는 상태의 LOT 입니다.'));
    const plantId = wo.production_plan?.production_order.plant_id ?? wo.production_line?.plant_id;
    if (plantId === undefined) throw one(field('workOrderId', ERROR_CODE.INVALID, '공장을 알 수 없는 작업지시입니다.'));
    return { workOrder: { plantId, processId: wo.routing_operation.process_id }, lot };
  }
}
