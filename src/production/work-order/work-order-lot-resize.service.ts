import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit, type TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';
import { ERROR_CODE, field, one } from '../../common/errors';
import { WriteTransaction, resolveWorkerId } from '../../common/master';
import { PRODUCED_LOT_TYPES, Tx, WORK_ORDER_LOT_SOURCE, continuableLotIds, hasCurrentLot, liveAllocatedQty } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { assertScale } from '../production-result/production-result-rules';
import { lockLots } from '../production-result/result-correct-lots';
import { keepsReworkSourceLot } from './rework-source-lot';
import { isTrackingSystemWorkOrder } from './tracking-work-order';
import { LockedWorkOrder, lockWorkOrder } from './work-order-write.service';

export interface LotResize {
  lotSize: number;
  currentLotId?: number;
}

export interface LotResizeContext {
  workerNo: string | undefined;
  appUserId: number | undefined;
  terminalAudit?: Omit<TerminalWorkerAuditActor, 'workerId'>;
}

export interface LotResizeResult {
  lotSize: number;
  items: { lotId: number; lotNo: string; initialQty: number }[];
}

const EVENT = 'LOT_RESIZED';
const LOT_CHANGED = 'LOT 이 바뀌었습니다. 현재 LOT 을 다시 불러와 주세요.';

/**
 * LOT 크기 바꾸기(사용자 결정 2026-12-29) — 작업 중에 포장 기준이 바뀌면 W/O 의 LOT 크기와 아직 완료하지 않은 LOT 을 새 크기로 맞춘다.
 * 앞 W/O 에서 이어받아 채우는 LOT 도 함께 바꾼다. 완료한 LOT·품목 기준정보·지시수량은 그대로다.
 */
@Injectable()
export class WorkOrderLotResizeService {
  constructor(private readonly prisma: PrismaService) {}

  async resize(
    workOrderId: number, body: LotResize, context: LotResizeContext, transact: WriteTransaction<LotResizeResult>,
  ): Promise<LotResizeResult> {
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    const lotSize = new Prisma.Decimal(body.lotSize);
    if (lotSize.lessThanOrEqualTo(0)) throw one(field('lotSize', ERROR_CODE.RANGE, 'LOT 크기는 0 보다 커야 합니다.'));

    return transact(async (tx) => {
      // 이 W/O 의 실적 등록도 W/O 를 먼저 잠근다 — 담긴 수량을 세고 크기를 바꾸는 사이에 실적이 끼지 않는다.
      await assertLotsAdjustable(tx, workOrderId, await lockWorkOrder(tx, workOrderId));
      const { uom, lot_size: before } = await tx.work_order.findUniqueOrThrow({
        where: { work_order_id: BigInt(workOrderId) }, select: { lot_size: true, uom: { select: { uom_code: true, decimal_scale: true } } },
      });
      assertScale('lotSize', body.lotSize, uom);

      const lots = await this.targets(tx, BigInt(workOrderId), body.currentLotId === undefined ? null : BigInt(body.currentLotId));
      const filled = await liveAllocatedQty(tx, lots.map((lot) => lot.lot_id));
      const most = Prisma.Decimal.max(0, ...filled.values());
      if (most.greaterThan(lotSize)) {
        throw one(field('lotSize', ERROR_CODE.RANGE, `이미 ${most.toString()}개가 담긴 LOT 이 있어 그보다 작게 바꿀 수 없습니다.`));
      }

      if (before === null || !before.equals(lotSize)) {
        await tx.work_order.update({
          where: { work_order_id: BigInt(workOrderId) }, data: { lot_size: lotSize, updated_by: context.appUserId ?? null, version_no: { increment: 1 } },
        });
        await record(tx, { type: 'WORK_ORDER', id: BigInt(workOrderId) }, { lotSize: before === null ? null : Number(before) }, { lotSize: body.lotSize }, workerId, context);
      }
      const changed = lots.filter((lot) => !lot.initial_qty.equals(lotSize));
      await tx.lot.updateMany({
        where: { lot_id: { in: changed.map((lot) => lot.lot_id) } },
        data: { initial_qty: lotSize, updated_by: context.appUserId ?? null, version_no: { increment: 1 } },
      });
      for (const lot of changed) {
        await record(tx, { type: 'LOT', id: lot.lot_id }, { initialQty: Number(lot.initial_qty) }, { initialQty: body.lotSize, workOrderId }, workerId, context);
      }
      return { lotSize: body.lotSize, items: changed.map((lot) => ({ lotId: Number(lot.lot_id), lotNo: lot.lot_no, initialQty: body.lotSize })) };
    });
  }

  /** 이 W/O 의 완료하지 않은 LOT(폐번은 마감·취소된 W/O 에만 있어 여기 오지 않는다)과, 지금 이어 채우는 앞 W/O 의 LOT — 잠근 뒤에 읽는다. */
  private async targets(tx: Tx, workOrderId: bigint, currentLotId: bigint | null) {
    const own: Prisma.lotWhereInput = {
      source_type_code: WORK_ORDER_LOT_SOURCE, source_id: workOrderId, lot_type_code: { in: [...PRODUCED_LOT_TYPES] }, completed_at: null,
    };
    if (currentLotId === null) {
      if (await hasCurrentLot(tx, workOrderId)) throw one(field('currentLotId', ERROR_CODE.INVALID, LOT_CHANGED));
      return [];
    }
    const candidates = await tx.lot.findMany({ where: own, select: { lot_id: true } });
    await lockLots(tx, [...candidates.map((lot) => lot.lot_id), currentLotId]);
    const inherited = await continuableLotIds(tx, workOrderId, [currentLotId]);
    const lots = await tx.lot.findMany({
      where: { OR: [own, { lot_id: { in: inherited } }] }, select: { lot_id: true, lot_no: true, initial_qty: true }, orderBy: { lot_id: 'asc' },
    });
    if (!lots.some((lot) => lot.lot_id === currentLotId)) {
      throw one(field('currentLotId', ERROR_CODE.INVALID, LOT_CHANGED));
    }
    return lots;
  }
}

/** 작업자가 LOT 을 바꿀 수 있는 W/O 인가 — 원래 LOT 을 쓰는 재작업 W/O 는 자기 LOT 이 없고, 추적 시스템 연동 W/O 의 LOT 은 연동이 정한다. */
async function assertLotsAdjustable(tx: Tx, workOrderId: number, locked: LockedWorkOrder): Promise<void> {
  const refuse = (message: string) => one(field('workOrderId', ERROR_CODE.STATE_LOCKED, message));
  if (locked.released_at === null) throw refuse('배포 전 W/O 입니다. 배포한 뒤에 바꿔 주세요.');
  if (locked.status_code === 'CLOSED') throw refuse('마감된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.');
  if (locked.status_code === 'CANCELLED') throw refuse('취소된 W/O 입니다. W/O 목록을 새로 고쳐 확인하세요.');
  if ((await keepsReworkSourceLot(tx, BigInt(workOrderId))) || (await isTrackingSystemWorkOrder(tx, BigInt(workOrderId)))) {
    throw refuse('이 W/O 의 LOT 은 바꿀 수 없습니다.');
  }
}

async function record(
  tx: Tx, target: { type: 'WORK_ORDER' | 'LOT'; id: bigint }, before: Prisma.InputJsonObject, after: Prisma.InputJsonObject,
  workerId: bigint, context: LotResizeContext,
): Promise<void> {
  if (context.terminalAudit !== undefined) {
    await recordTerminalWorkerAudit(tx, {
      actor: { ...context.terminalAudit, workerId }, targetTypeCode: target.type, targetId: target.id, eventTypeCode: EVENT, before, after,
    });
    return;
  }
  await tx.audit_event.create({ data: {
    occurred_at: new Date(), target_type_code: target.type, target_id: target.id, event_type_code: EVENT,
    performed_by: context.appUserId ?? null, before_value: before, after_value: { ...after, workerNo: context.workerNo },
  } });
}
