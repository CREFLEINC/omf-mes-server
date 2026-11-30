import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { recordTerminalWorkerAudit } from '../../../audit/terminal-worker-audit';
import type { MaterialReturnActor } from '../../../auth/terminal-material-return-scope';
import { ConflictException, ContractException, ERROR_CODE, field, one } from '../../../common/errors';
import { IdempotencyService } from '../../../common/idempotency';
import { idempotencyContextOf } from '../../../common/master';
import { PrismaService } from '../../../prisma/prisma.service';
import { assertNotFinalized } from '../final-close-guard';
import { IssuedLot, loadIssuedLots } from '../issued-lots';
import { ADJUSTMENT_KIND, ADJUSTMENT_MESSAGES, AdjustmentKind, exceeds, inputStateOf, shapeError } from './close-adjustment-rules';
import { CloseAdjustmentView, closeAdjustmentView, loadCloseAdjustmentNames } from './close-adjustment-view';
import { CLOSE_ADJUSTMENT_DOCUMENT, FINAL_PERMISSION } from './close-adjustment.constants';

/** 계약 `WorkOrderCloseAdjustmentCreate`. */
export interface CloseAdjustmentCreate {
  kind: AdjustmentKind;
  lotId: number;
  qty?: number;
  reason?: string;
}

/** 단말(POP 반납 처리) 또는 관리웹 계정 — 계정은 권한 목록을 함께 든다(현장 반납 화면 권한만 있으면 현장 반납만). */
export type CloseAdjustmentActor = MaterialReturnActor & { permissions?: readonly string[] };

type Db = Prisma.TransactionClient;
const MATERIAL_LOT = 'MATERIAL';

/** 등록 판정이 돌려주는 것 — 그 LOT 과 단위. */
interface Judged { lotId: bigint; itemId: bigint; uomId: bigint; issued: IssuedLot | undefined }

/**
 * 최종 마감 소모 조정 기록(피처 020 FR-007·009·022a·025·026 · contracts §3) — 019 반납 입고 틀:
 * 형식 → 멱등 재생 → 트랜잭션 밖 판정(400·409 를 미리) → `idempotency.run` → W/O `FOR SHARE`(최종 마감과 줄 세우기)·LOT
 * `FOR NO KEY UPDATE`(같은 LOT 의 현장 반납·019 반납과 줄 세우기) → 다시 판정 → INSERT·감사.
 * ⛔ 현장 반납·폐기·투입 확인은 재고를 움직이지 않는다.
 */
@Injectable()
export class CloseAdjustmentService {
  constructor(private readonly prisma: PrismaService, private readonly idempotency: IdempotencyService) {}

  async list(workOrderId: number): Promise<{ items: CloseAdjustmentView[] }> {
    const id = BigInt(workOrderId);
    if ((await this.prisma.work_order.count({ where: { work_order_id: id } })) === 0) throw new NotFoundException('없는 MES W/O 입니다.');
    const rows = await this.prisma.work_order_close_adjustment.findMany({
      where: { work_order_id: id }, orderBy: { work_order_close_adjustment_id: 'desc' },
    });
    const names = await loadCloseAdjustmentNames(this.prisma as unknown as Db, rows);
    return { items: rows.map((row) => closeAdjustmentView(row, names)) };
  }

  async create(request: Request, workOrderId: number, body: CloseAdjustmentCreate, actor: CloseAdjustmentActor): Promise<CloseAdjustmentView> {
    const shape = shapeError(body.kind, body.qty, body.reason);
    if (shape !== null) throw one(field(shape.field, ERROR_CODE.INVALID, shape.message));
    assertKindAllowed(body.kind, actor);
    const context = idempotencyContextOf(request, HttpStatus.CREATED);
    const replay = await this.idempotency.replayExisting<CloseAdjustmentView>(context);
    if (replay !== undefined) return replay.body;
    const id = BigInt(workOrderId);
    await this.judge(this.prisma as unknown as Db, id, body);
    return (await this.idempotency.run(context, async (tx) => {
      await assertNotFinalized(tx, id, actionOf(body.kind));
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${BigInt(body.lotId)} FOR NO KEY UPDATE`;
      const judged = await this.judge(tx, id, body);
      const terminal = actor.terminalAudit !== undefined;
      const created = await tx.work_order_close_adjustment.create({
        data: {
          work_order_id: id, kind_code: body.kind, item_id: judged.itemId, lot_id: judged.lotId,
          ...(body.kind === ADJUSTMENT_KIND.INPUT_CONFIRM ? {} : { qty: new Prisma.Decimal(body.qty as number), uom_id: judged.uomId }),
          reason_text: body.reason?.trim() === '' ? null : body.reason?.trim() ?? null,
          terminal_kind_code: terminal ? 'POP' : null, worker_id: actor.workerId ?? null,
          created_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId),
        },
      });
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: actor.terminalAudit, targetTypeCode: CLOSE_ADJUSTMENT_DOCUMENT, targetId: created.work_order_close_adjustment_id, eventTypeCode: 'CREATE',
        });
      }
      return closeAdjustmentView(created, await loadCloseAdjustmentNames(tx, [created]));
    })).body;
  }

  async cancel(request: Request, workOrderId: number, adjustmentId: number, actor: CloseAdjustmentActor): Promise<CloseAdjustmentView> {
    const id = BigInt(workOrderId);
    const target = await this.prisma.work_order_close_adjustment.findUnique({ where: { work_order_close_adjustment_id: BigInt(adjustmentId) } });
    if (target === null || target.work_order_id !== id) throw new NotFoundException('없는 소모 조정 기록입니다.');
    assertKindAllowed(target.kind_code as AdjustmentKind, actor);
    if (actor.terminalAudit !== undefined && !(await this.createdByTerminal(target.work_order_close_adjustment_id, actor.terminalAudit.terminalId))) {
      throw new ContractException(HttpStatus.FORBIDDEN, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: ADJUSTMENT_MESSAGES.NOT_OWN }]);
    }
    return (await this.idempotency.run(idempotencyContextOf(request, HttpStatus.OK), async (tx) => {
      await assertNotFinalized(tx, id, actionOf(target.kind_code as AdjustmentKind));
      const updated = await tx.work_order_close_adjustment.updateMany({
        where: { work_order_close_adjustment_id: target.work_order_close_adjustment_id, cancelled_at: null },
        data: { cancelled_at: new Date(), cancelled_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId) },
      });
      if (updated.count === 0) throw new ConflictException('user', ADJUSTMENT_MESSAGES.ALREADY_CANCELLED, { code: ERROR_CODE.ALREADY_CANCELLED });
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: actor.terminalAudit, targetTypeCode: CLOSE_ADJUSTMENT_DOCUMENT, targetId: target.work_order_close_adjustment_id, eventTypeCode: 'CANCEL',
        });
      }
      const row = await tx.work_order_close_adjustment.findUniqueOrThrow({ where: { work_order_close_adjustment_id: target.work_order_close_adjustment_id } });
      return closeAdjustmentView(row, await loadCloseAdjustmentNames(tx, [row]));
    })).body;
  }

  /** 등록 판정 — 최종 마감(400) → LOT(400) → 출고 귀속(400) → 상한·투입 확인(400·409). */
  private async judge(db: Db, workOrderId: bigint, body: CloseAdjustmentCreate): Promise<Judged> {
    await assertNotFinalized(db, workOrderId, actionOf(body.kind));
    const lot = await db.lot.findUnique({
      where: { lot_id: BigInt(body.lotId) }, select: { lot_id: true, item_id: true, uom_id: true, lot_type_code: true, uom: { select: { decimal_scale: true } } },
    });
    if (lot === null) throw one(field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
    if (lot.lot_type_code !== MATERIAL_LOT) throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_MATERIAL_LOT));
    if (body.qty !== undefined && new Prisma.Decimal(body.qty).decimalPlaces() > lot.uom.decimal_scale) {
      throw one(field('qty', ERROR_CODE.RANGE, `소수 ${lot.uom.decimal_scale}자리까지 적을 수 있습니다.`));
    }
    const facts = await loadIssuedLots(db, workOrderId);
    const issued = facts.lots.find((row) => row.lotId === lot.lot_id);
    const judged = { lotId: lot.lot_id, itemId: lot.item_id, uomId: lot.uom_id, issued };
    if (body.kind === ADJUSTMENT_KIND.FILL) return judged;
    if (issued === undefined || issued.tally.issued.lessThanOrEqualTo(0)) throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_ISSUED));
    if (body.kind === ADJUSTMENT_KIND.INPUT_CONFIRM) {
      if (!facts.inputScan) throw one(field('kind', ERROR_CODE.STATE_LOCKED, ADJUSTMENT_MESSAGES.INPUT_SCAN_OFF));
      if (inputStateOf(issued.tally) !== 'NONE') throw new ConflictException('user', ADJUSTMENT_MESSAGES.ALREADY_CONFIRMED, { code: 'ALREADY_CONFIRMED' });
      return judged;
    }
    const available = exceeds(issued.tally, body.kind, new Prisma.Decimal(body.qty as number));
    if (available !== null) {
      throw new ConflictException('user', ADJUSTMENT_MESSAGES.exceeded(available.toString()), { code: 'QTY_EXCEEDED', meta: { availableQty: available.toNumber() } });
    }
    return judged;
  }

  /** 그 기록을 이 단말이 만들었는가 — 단말 등록은 감사 기록(단말 id)에 남는다. */
  private async createdByTerminal(adjustmentId: bigint, terminalId: bigint): Promise<boolean> {
    const row = await this.prisma.audit_event.findFirst({
      where: { target_type_code: CLOSE_ADJUSTMENT_DOCUMENT, target_id: adjustmentId, event_type_code: 'CREATE', terminal_id: terminalId },
      select: { target_id: true },
    });
    return row !== null;
  }
}

const actionOf = (kind: AdjustmentKind) => (kind === ADJUSTMENT_KIND.FIELD_RETURN ? 'FIELD_RETURN' : 'ADJUST');

/** 현장 POP·현장 반납 화면 권한만 있는 계정은 현장 반납만(FR-026 · contracts §3). 최종 마감 권한은 넷 다. */
function assertKindAllowed(kind: AdjustmentKind, actor: CloseAdjustmentActor): void {
  if (kind === ADJUSTMENT_KIND.FIELD_RETURN) return;
  if (actor.terminalAudit === undefined && (actor.permissions ?? []).includes(FINAL_PERMISSION)) return;
  const message = actor.terminalAudit === undefined ? '최종 마감 권한(W-02-05-FINAL)이 없습니다.' : ADJUSTMENT_MESSAGES.TERMINAL_KIND;
  throw new ContractException(HttpStatus.FORBIDDEN, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message }]);
}
