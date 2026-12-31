import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit, type TerminalWorkerAuditActor } from '../../audit/terminal-worker-audit';
import { ConflictException, ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { WriteTransaction, assertCodeValues, resolveWorkerId } from '../../common/master';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { assertNotCancelled } from '../material-consumption/input-judgment';
import { ADJUSTMENT_MESSAGES, remainingQty } from '../work-order/close-adjustment/close-adjustment-rules';
import { assertNotFinalized } from '../work-order/final-close-guard';
import { loadIssuedLots } from '../work-order/issued-lots';
import { MaterialPurgeView, PURGE_REASON_GROUP, materialPurgeViews } from './material-purge-view';

/** 계약 `MaterialPurgeCreate`. */
export interface MaterialPurgeCreate {
  workOrderId: number;
  workSessionId?: number;
  lotId: number;
  purgeQty: number;
  uomId: number;
  reasonCode: string;
  occurredAt: string;
  remarks?: string;
}

/** 형·범위는 계약 검증 가드가 이미 본다 — 질의 값이 글자로 올 수 있어 `String` 을 거쳐 바꾼다. */
export interface MaterialPurgeListQuery {
  workOrderId?: number | string;
  occurredFrom?: string;
  occurredTo?: string;
  page?: number;
  size?: number;
}

/** 본문 밖에서 오는 것 — 사번은 헤더, 주체는 세션, 단말이면 감사 기록과 설비를 단말에서 푼다. */
export interface MaterialPurgeContext {
  workerNo: string | undefined;
  idempotencyKey: string;
  appUserId: number | undefined;
  terminalAudit?: Omit<TerminalWorkerAuditActor, 'workerId'>;
}

export const PURGE_MESSAGES = {
  SESSION_GONE: '작업 시작이 취소된 W/O 입니다. 작업지시 목록에서 다시 시작하세요.',
  OTHER_SESSION: '이 W/O 의 작업 세션이 아닙니다.',
  UOM: 'LOT 단위로 적어야 합니다.',
  exceeded: (available: string) => `이 W/O 에 남은 양보다 많이 퍼지할 수 없습니다 (가능 ${available})`,
  ALREADY_CANCELLED: '이미 취소된 퍼지입니다.',
} as const;

const MATERIAL_LOT = 'MATERIAL';
const PURGE_TARGET = 'MATERIAL_PURGE';

/**
 * POP 퍼지 기록(사용자 결정 2026-12-11) — 사출기에서 빼내 버린 자재 양. ⛔ 재고 원장을 남기지 않는다 — 수지는 W/O 출고 때 이미
 * 창고 재고에서 빠졌다. 퍼지는 그 W/O 의 남은 LOT 양(`remainingQty`)에서 빠지고, 최종 마감 대조에서 폐기처럼 실제 사용량에서 빠진다.
 * 잠금은 소모 조정과 같다 — W/O `FOR SHARE`(최종 마감과 줄 세우기) → LOT `FOR NO KEY UPDATE`(같은 LOT 의 반납·폐기·넘김과 줄 세우기).
 */
@Injectable()
export class MaterialPurgeService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: MaterialPurgeListQuery): Promise<PagedResponse<MaterialPurgeView>> {
    const page = pageRequest(query);
    const occurredAt = {
      ...(query.occurredFrom === undefined ? {} : { gte: new Date(query.occurredFrom) }),
      ...(query.occurredTo === undefined ? {} : { lt: new Date(query.occurredTo) }),
    };
    const where: Prisma.material_purgeWhereInput = {
      ...(query.workOrderId === undefined ? {} : { work_order_id: BigInt(String(query.workOrderId)) }),
      ...(Object.keys(occurredAt).length === 0 ? {} : { occurred_at: occurredAt }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.material_purge.findMany({
        where, orderBy: [{ occurred_at: 'desc' }, { material_purge_id: 'desc' }], skip: page.skip, take: page.take,
      }),
      this.prisma.material_purge.count({ where }),
    ]);
    return pagedResponse(await materialPurgeViews(this.prisma, rows), total, page);
  }

  async create(body: MaterialPurgeCreate, context: MaterialPurgeContext, transact: WriteTransaction<MaterialPurgeView>): Promise<MaterialPurgeView> {
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    await assertCodeValues(this.prisma, [{ field: 'reasonCode', value: body.reasonCode, groupCode: PURGE_REASON_GROUP }]);
    const workOrderId = BigInt(body.workOrderId);
    if ((await this.prisma.work_order.count({ where: { work_order_id: workOrderId } })) === 0) throw new NotFoundException('없는 MES W/O 입니다.');
    const lot = await this.assertLot(body);
    const equipmentId = await this.equipmentOf(body, workOrderId, context);
    const qty = new Prisma.Decimal(body.purgeQty);
    return transact(async (tx) => {
      await assertNotFinalized(tx, workOrderId, 'PURGE');
      // 취소된 W/O 는 최종 마감이 없어 퍼지가 장부에서 빠지지 않는다(결함 10) — 투입과 같은 문구로 막는다.
      assertNotCancelled((await tx.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, select: { status_code: true } })).status_code);
      // 위 잠금이 작업 시작 취소(W/O FOR UPDATE)와 줄을 세운다 — 그사이 세션이 지워졌으면 FK 500 대신 여기서 거절한다(투입과 같다).
      if (body.workSessionId !== undefined
        && (await tx.work_session.count({ where: { work_session_id: BigInt(body.workSessionId) } })) === 0) {
        throw one(field('workSessionId', ERROR_CODE.STATE_LOCKED, PURGE_MESSAGES.SESSION_GONE));
      }
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lot.lot_id} FOR NO KEY UPDATE`;
      const issued = (await loadIssuedLots(tx, workOrderId)).lots.find((row) => row.lotId === lot.lot_id);
      // 넘겨받은 LOT 도 이 W/O 가 가진 것이다 — 소모 조정과 같은 판정.
      if (issued === undefined || issued.tally.issued.plus(issued.tally.transferredIn).lessThanOrEqualTo(0)) {
        throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_ISSUED));
      }
      const available = remainingQty(issued.tally);
      if (qty.greaterThan(available)) {
        throw new ConflictException('user', PURGE_MESSAGES.exceeded(available.toString()), { code: 'QTY_EXCEEDED', meta: { availableQty: available.toNumber() } });
      }
      const created = await tx.material_purge.create({
        data: {
          work_order_id: workOrderId, work_session_id: body.workSessionId === undefined ? null : BigInt(body.workSessionId),
          lot_id: lot.lot_id, item_id: lot.item_id, purge_qty: qty, uom_id: lot.uom_id, reason_code: body.reasonCode,
          equipment_id: equipmentId, worker_id: workerId, occurred_at: new Date(body.occurredAt),
          idempotency_key: context.idempotencyKey, remarks: body.remarks?.trim() || null,
          created_by: context.appUserId === undefined ? null : BigInt(context.appUserId),
        },
      });
      if (context.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: { ...context.terminalAudit, workerId }, targetTypeCode: PURGE_TARGET, targetId: created.material_purge_id, eventTypeCode: 'CREATED',
        });
      }
      return (await materialPurgeViews(tx, [created]))[0];
    });
  }

  async cancel(purgeId: number, context: MaterialPurgeContext, transact: WriteTransaction<MaterialPurgeView>): Promise<MaterialPurgeView> {
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    const target = await this.prisma.material_purge.findUnique({ where: { material_purge_id: BigInt(purgeId) } });
    if (target === null) throw new NotFoundException('없는 퍼지입니다.');
    return transact(async (tx) => {
      await assertNotFinalized(tx, target.work_order_id, 'CANCEL_PURGE');
      const updated = await tx.material_purge.updateMany({
        where: { material_purge_id: target.material_purge_id, cancelled_at: null },
        data: {
          cancelled_at: new Date(), cancelled_worker_id: workerId,
          cancelled_by: context.appUserId === undefined ? null : BigInt(context.appUserId),
        },
      });
      if (updated.count === 0) throw new ConflictException('user', PURGE_MESSAGES.ALREADY_CANCELLED, { code: ERROR_CODE.ALREADY_CANCELLED });
      if (context.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: { ...context.terminalAudit, workerId }, targetTypeCode: PURGE_TARGET, targetId: target.material_purge_id, eventTypeCode: 'CANCELLED',
        });
      }
      const row = await tx.material_purge.findUniqueOrThrow({ where: { material_purge_id: target.material_purge_id } });
      return (await materialPurgeViews(tx, [row]))[0];
    });
  }

  /** 자재 LOT · LOT 단위 · 소수 자리 — 한 번에 모아 400. */
  private async assertLot(body: MaterialPurgeCreate) {
    const lot = await this.prisma.lot.findUnique({
      where: { lot_id: BigInt(body.lotId) },
      select: { lot_id: true, item_id: true, uom_id: true, lot_type_code: true, uom: { select: { decimal_scale: true } } },
    });
    if (lot === null) throw one(field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
    const errors: ErrorItem[] = [];
    if (lot.lot_type_code !== MATERIAL_LOT) errors.push(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_MATERIAL_LOT));
    if (BigInt(body.uomId) !== lot.uom_id) errors.push(field('uomId', ERROR_CODE.INVALID, PURGE_MESSAGES.UOM));
    if (new Prisma.Decimal(body.purgeQty).decimalPlaces() > lot.uom.decimal_scale) {
      errors.push(field('purgeQty', ERROR_CODE.RANGE, `소수 ${lot.uom.decimal_scale}자리까지 적을 수 있습니다.`));
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    return lot;
  }

  /** 설비 = 작업 세션 설비 → 없으면 단말 설비 → 둘 다 없으면 비운다(막지 않는다). 세션은 그 W/O 의 것이어야 한다. */
  private async equipmentOf(body: MaterialPurgeCreate, workOrderId: bigint, context: MaterialPurgeContext): Promise<bigint | null> {
    if (body.workSessionId !== undefined) {
      const session = await this.prisma.work_session.findUnique({
        where: { work_session_id: BigInt(body.workSessionId) }, select: { work_order_id: true, equipment_id: true },
      });
      if (session === null) throw one(field('workSessionId', ERROR_CODE.STATE_LOCKED, PURGE_MESSAGES.SESSION_GONE));
      if (session.work_order_id !== workOrderId) throw one(field('workSessionId', ERROR_CODE.INVALID, PURGE_MESSAGES.OTHER_SESSION));
      if (session.equipment_id !== null) return session.equipment_id;
    }
    if (context.terminalAudit === undefined) return null;
    const terminal = await this.prisma.terminal.findUnique({
      where: { terminal_id: context.terminalAudit.terminalId }, select: { equipment_id: true },
    });
    return terminal?.equipment_id ?? null;
  }
}
