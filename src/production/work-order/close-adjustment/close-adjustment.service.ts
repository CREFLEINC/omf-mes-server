import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { recordTerminalWorkerAudit } from '../../../audit/terminal-worker-audit';
import type { MaterialReturnActor } from '../../../auth/terminal-material-return-scope';
import { ConflictException, ContractException, ERROR_CODE, field, one } from '../../../common/errors';
import { IdempotencyConflictCode, IdempotencyService } from '../../../common/idempotency';
import { assertCodeValues, idempotencyContextOf } from '../../../common/master';
import { InventoryPostingService } from '../../../core/inventory-posting';
import type { PostingLine } from '../../../core/inventory-posting';
import { PRODUCTION_LOT_TYPE } from '../../../core/lot';
import { DocumentStateService } from '../../../core/document-state';
import { MaterialIssueRepicker } from '../../../core/material-issue/repick';
import { cancelCoveredPickings } from '../../../core/material-issue/request-lifecycle';
import { NumberingService } from '../../../core/numbering';
import { localDate } from '../../../planning/production-plan/plan-window';
import { PrismaService } from '../../../prisma/prisma.service';
import { assertNotFinalized } from '../final-close-guard';
import { loadFinalCloseFacts } from '../final-close-load';
import { inProcessInputLines } from '../in-process-inputs';
import { IssuedLot, loadIssuedLots } from '../issued-lots';
import { ADJUSTMENT_KIND, ADJUSTMENT_MESSAGES, AdjustmentKind, ZERO, blockedLotReasons, exceeds, inputStateOf, nonNegative, remainingQty, shapeError } from './close-adjustment-rules';
import { lockOpenRequests } from '../../material-consumption/open-request-fill';
import { planReceiverInput, recordReceiverInput } from '../../material-consumption/transfer-auto-input';
import { TRANSFER_MESSAGES, assertTransferCancellable, assertTransferTarget, repickWorkOrderRequests } from './close-adjustment-transfer';
import { CloseAdjustmentView, closeAdjustmentView, loadCloseAdjustmentNames } from './close-adjustment-view';
import { FillStock, fillStock } from './close-adjustment-fill';
import { LotReturnDestination, LotReturnPlan, assertReturnStillInProcess, judgeLotReturn, receiveReturnedLot } from './close-adjustment-lot-return';
import { CloseAdjustmentBatch, atLine } from './close-adjustment-batch';
import { CLOSE_ADJUSTMENT_DOCUMENT, CLOSE_FILL_TRANSACTION, CLOSE_LOT_RETURN_TRANSACTION, FINAL_PERMISSION, SCRAP_REASON_GROUP } from './close-adjustment.constants';

/** 계약 `WorkOrderCloseAdjustmentCreate`. */
export interface CloseAdjustmentCreate {
  kind: AdjustmentKind;
  lotId: number;
  qty?: number;
  reason?: string;
  /** 폐기 사유 코드(SCRAP_REASON) — 폐기에만. POP 단말 폐기는 필수(사용자 결정 2026-12-12). */
  reasonCode?: string;
  /** 채움 — 줄일 잔액 행(없으면 생산 창고 행 먼저). */
  balanceId?: number;
  /** 채움 — 재고가 모자라도 「재고 미확인」으로 기록만 남긴다(확인 대화 뒤). */
  stockUnconfirmed?: boolean;
  /** 채움 차감·되돌림 원장 업무일(C-8) — 없으면 공장 현지 오늘. */
  businessDate?: string;
  /** 남은 생산 LOT 되돌림 — 도착지. 없으면 그 LOT 을 만든 W/O 의 생산품 입고 위치(WAREHOUSE). */
  destination?: LotReturnDestination;
  /** 넘김 — 받는 W/O(같은 라인 · 배포됨). 넘김에만 적는다. */
  toWorkOrderId?: number;
}

/** 단말(POP 반납 처리) 또는 관리웹 계정 — 계정은 권한 목록을 함께 든다(현장 반납 화면 권한만 있으면 현장 반납만). */
export type CloseAdjustmentActor = MaterialReturnActor & { permissions?: readonly string[] };

type Db = Prisma.TransactionClient;
const MATERIAL_LOT = 'MATERIAL';

/** 등록 판정이 돌려주는 것 — 그 LOT 과 단위, 채움이면 차감 계획. */
interface Judged {
  lotId: bigint; itemId: bigint; uomId: bigint; plantId: bigint; issued: IssuedLot | undefined; fill?: FillStock; lotReturn?: LotReturnPlan; timezone: string;
}

/**
 * 최종 마감 소모 조정 기록(피처 020 FR-007·009·022a·025·026 · contracts §3) — 019 반납 입고 틀:
 * 형식 → 멱등 재생 → 트랜잭션 밖 판정(400·409 를 미리) → `idempotency.run` → W/O `FOR SHARE`(최종 마감과 줄 세우기)·LOT
 * `FOR NO KEY UPDATE`(같은 LOT 의 현장 반납·019 반납과 줄 세우기) → 다시 판정 → INSERT·감사.
 * ⛔ 현장 반납·폐기·투입 확인·넘김은 재고를 움직이지 않는다. 채움은 재고를 줄이고, 남은 생산 LOT 되돌림은 재고를 되돌린다.
 */
@Injectable()
export class CloseAdjustmentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly posting: InventoryPostingService,
    private readonly numbering: NumberingService,
    private readonly documentState: DocumentStateService,
    private readonly repicker: MaterialIssueRepicker,
  ) {}

  async list(workOrderId: number, kind?: string): Promise<{ items: CloseAdjustmentView[] }> {
    const id = BigInt(workOrderId);
    if ((await this.prisma.work_order.count({ where: { work_order_id: id } })) === 0) throw new NotFoundException('없는 MES W/O 입니다.');
    // 받은 넘김도 함께 낸다 — 그 줄은 `toWorkOrderId` 가 이 W/O 다.
    const rows = await this.prisma.work_order_close_adjustment.findMany({
      where: { OR: [{ work_order_id: id }, { to_work_order_id: id }], ...(kind === undefined ? {} : { kind_code: kind }) },
      orderBy: { work_order_close_adjustment_id: 'desc' },
    });
    const names = await loadCloseAdjustmentNames(this.prisma as unknown as Db, rows);
    return { items: rows.map((row) => closeAdjustmentView(row, names)) };
  }

  async create(
    request: Request, workOrderId: number, input: CloseAdjustmentCreate, actor: CloseAdjustmentActor, conflictCode: IdempotencyConflictCode,
  ): Promise<CloseAdjustmentView> {
    const shape = shapeError(input.kind, input.qty, input.reason, input.reasonCode, actor.terminalAudit !== undefined);
    if (shape !== null) throw one(field(shape.field, ERROR_CODE.INVALID, shape.message));
    await assertCodeValues(this.prisma, [{ field: 'reasonCode', value: input.reasonCode, groupCode: SCRAP_REASON_GROUP }]);
    const transfer = input.kind === ADJUSTMENT_KIND.TRANSFER;
    if (transfer !== (input.toWorkOrderId !== undefined)) {
      throw one(field('toWorkOrderId', ERROR_CODE.INVALID, transfer ? TRANSFER_MESSAGES.TARGET_REQUIRED : TRANSFER_MESSAGES.TARGET_ONLY_TRANSFER));
    }
    assertKindAllowed(input.kind, actor);
    const context = idempotencyContextOf(request, HttpStatus.CREATED, conflictCode);
    const replay = await this.idempotency.replayExisting<CloseAdjustmentView>(context);
    if (replay !== undefined) return replay.body;
    const id = BigInt(workOrderId);
    const pre = await this.judge(this.prisma as unknown as Db, id, input, false);
    // 창고로 넣는 되돌림은 제품 입고 전표가 선다 — 번호는 트랜잭션 밖에서 뽑고(안에서 부르면 커넥션을 둘 쥔다), 원장과 전표가 한 업무일을 쓴다.
    const toWarehouse = pre.lotReturn !== undefined && pre.lotReturn.fg !== null;
    const body: CloseAdjustmentCreate = toWarehouse ? { ...input, businessDate: input.businessDate ?? localDate(new Date(), pre.timezone) } : input;
    const receiptNo = toWarehouse ? await this.numbering.next('GOODS_RECEIPT', pre.plantId, body.businessDate as string) : null;
    // 이미 시작한 W/O 로 이관하면 그 자리에서 투입으로 적는다(사용자 결정 2026-12-17) — 판정·채번은 트랜잭션 밖이다.
    const receiver = body.toWorkOrderId === undefined ? null : await planReceiverInput(this.prisma, this.numbering, BigInt(body.toWorkOrderId), {
      lotId: pre.lotId, itemId: pre.itemId, qty: new Prisma.Decimal(body.qty as number), uomId: pre.uomId,
    });
    return (await this.idempotency.run(context, async (tx) => {
      if (body.kind === ADJUSTMENT_KIND.FILL) await lockForFill(tx, id);
      await assertNotFinalized(tx, id, actionOf(body.kind));
      const created = await this.insertOne(tx, id, body, actor, receiptNo);
      if (receiver !== null) {
        await recordReceiverInput(tx, receiver, {
          appUserId: actor.appUserId, workerId: actor.workerId, idempotencyKey: context.key,
          ...(actor.terminalAudit === undefined ? {} : { terminalAudit: actor.terminalAudit }),
        });
      }
      return closeAdjustmentView(created, await loadCloseAdjustmentNames(tx, [created]));
    })).body;
  }

  /**
   * 조정안 한 번에 등록(사용자 결정 2026-12-12 · 개편 ④b) — 채움·투입 확인만, 관리웹 W-02-05-FINAL 만. 한 줄이라도 실패하면 아무것도 넣지 않는다.
   * 줄마다 등록과 «같은» 판정·잠금·INSERT 를 한 트랜잭션에서 차례로 탄다 — 앞 줄이 넣은 것을 뒤 줄이 본다(같은 LOT 채움 뒤 투입 확인은 409).
   * 오류는 몇 번째 줄인지 붙인다 — 400 은 field `items[i].…`, 409 는 meta.itemIndex.
   */
  async createBatch(
    request: Request, workOrderId: number, input: CloseAdjustmentBatch, actor: CloseAdjustmentActor, conflictCode: IdempotencyConflictCode,
  ): Promise<{ items: CloseAdjustmentView[] }> {
    const bodies = input.items.map((item): CloseAdjustmentCreate => ({ ...item, ...(input.businessDate === undefined ? {} : { businessDate: input.businessDate }) }));
    bodies.forEach((body, index) => {
      const shape = shapeError(body.kind, body.qty, body.reason);
      if (shape !== null) throw one(field(`items[${index}].${shape.field}`, ERROR_CODE.INVALID, shape.message));
    });
    for (const body of bodies) assertKindAllowed(body.kind, actor);
    const context = idempotencyContextOf(request, HttpStatus.CREATED, conflictCode);
    const replay = await this.idempotency.replayExisting<{ items: CloseAdjustmentView[] }>(context);
    if (replay !== undefined) return replay.body;
    const id = BigInt(workOrderId);
    for (const [index, body] of bodies.entries()) await atLine(index, () => this.judge(this.prisma as unknown as Db, id, body, false));
    return (await this.idempotency.run(context, async (tx) => {
      await lockForFill(tx, id);
      await assertNotFinalized(tx, id, actionOf(ADJUSTMENT_KIND.FILL));
      const created: Prisma.work_order_close_adjustmentGetPayload<object>[] = [];
      for (const [index, body] of bodies.entries()) created.push(await atLine(index, () => this.insertOne(tx, id, body, actor, null)));
      const names = await loadCloseAdjustmentNames(tx, created);
      return { items: created.map((row) => closeAdjustmentView(row, names)) };
    })).body;
  }

  /** 트랜잭션 안 한 건 — LOT 을 잡고 다시 판정해 원장·기록·입고·감사를 넣는다(등록·일괄 등록 공통). W/O 잠금은 부르는 쪽이 한다. */
  private async insertOne(tx: Db, id: bigint, body: CloseAdjustmentCreate, actor: CloseAdjustmentActor, receiptNo: string | null) {
    if (body.toWorkOrderId !== undefined) await lockOpenRequests(tx, BigInt(body.toWorkOrderId));
    await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${BigInt(body.lotId)} FOR NO KEY UPDATE`;
    const judged = await this.judge(tx, id, body, true);
    const terminal = actor.terminalAudit !== undefined;
    const posting = judged.fill?.lines ?? judged.lotReturn?.lines ?? null;
    // 원장의 원천이 이 기록이라 id 를 먼저 받는다 — 「차감·되돌림이면 원장 id 가 있다」 CHECK 를 INSERT 한 번에 채운다.
    const [{ next }] = await tx.$queryRaw<{ next: bigint }[]>`
      SELECT nextval(pg_get_serial_sequence('production.work_order_close_adjustment', 'work_order_close_adjustment_id')) AS next`;
    const ledger = posting === null ? null : await this.postLedger(tx, next, judged, posting, body, actor);
    const created = await tx.work_order_close_adjustment.create({
      data: {
        work_order_close_adjustment_id: next, work_order_id: id, kind_code: body.kind, item_id: judged.itemId, lot_id: judged.lotId,
        ...(body.kind === ADJUSTMENT_KIND.INPUT_CONFIRM ? {} : { qty: new Prisma.Decimal(body.qty as number), uom_id: judged.uomId }),
        reason_text: body.reason?.trim() === '' ? null : body.reason?.trim() ?? null,
        reason_code: body.reasonCode ?? null,
        ...(body.kind === ADJUSTMENT_KIND.FILL ? { stock_posted: ledger !== null } : {}),
        ...(body.toWorkOrderId === undefined ? {} : { to_work_order_id: BigInt(body.toWorkOrderId) }),
        ...(ledger === null ? {} : { inventory_transaction_id: ledger.id, posting_business_date: new Date(`${ledger.businessDate}T00:00:00.000Z`) }),
        terminal_kind_code: terminal ? 'POP' : null, worker_id: actor.workerId ?? null,
        created_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId),
      },
    });
    // 넘겨받아 요청이 다 채워졌으면 아직 아무것도 집지 않은 지시서는 더 볼 것이 없다.
    if (body.toWorkOrderId !== undefined) await cancelCoveredPickings(tx, this.documentState, BigInt(body.toWorkOrderId), actor.appUserId ?? null);
    const fg = judged.lotReturn?.fg ?? null;
    if (judged.lotReturn !== undefined && fg !== null && ledger !== null) {
      if (receiptNo === null) throw new ConflictException('user', '도착 창고가 바뀌었습니다. 다시 시도해 주세요.');
      await receiveReturnedLot(tx, this.posting, {
        adjustmentId: next, plan: judged.lotReturn, fg, businessDate: ledger.businessDate, receiptNo, appUserId: actor.appUserId,
      });
    }
    if (actor.terminalAudit !== undefined) {
      await recordTerminalWorkerAudit(tx, {
        actor: actor.terminalAudit, targetTypeCode: CLOSE_ADJUSTMENT_DOCUMENT, targetId: created.work_order_close_adjustment_id, eventTypeCode: 'CREATE',
      });
    }
    return created;
  }

  async cancel(
    request: Request, workOrderId: number, adjustmentId: number, actor: CloseAdjustmentActor, conflictCode: IdempotencyConflictCode,
  ): Promise<CloseAdjustmentView> {
    const id = BigInt(workOrderId);
    const target = await this.prisma.work_order_close_adjustment.findUnique({ where: { work_order_close_adjustment_id: BigInt(adjustmentId) } });
    if (target === null || target.work_order_id !== id) throw new NotFoundException('없는 소모 조정 기록입니다.');
    assertKindAllowed(target.kind_code as AdjustmentKind, actor);
    if (target.auto_consumption_id !== null) throw new ConflictException('user', TRANSFER_MESSAGES.AUTO, { code: ERROR_CODE.STATE_LOCKED });
    if (actor.terminalAudit !== undefined && !(await this.createdByTerminal(target.work_order_close_adjustment_id, actor.terminalAudit.terminalId))) {
      throw new ContractException(HttpStatus.FORBIDDEN, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: ADJUSTMENT_MESSAGES.NOT_OWN }]);
    }
    const cancelled = (await this.idempotency.run(idempotencyContextOf(request, HttpStatus.OK, conflictCode), async (tx) => {
      if (target.kind_code === ADJUSTMENT_KIND.FIELD_RETURN && target.cancelled_at === null) {
        await assertFieldReturnCancellable(tx, id, target.lot_id, target.work_order_close_adjustment_id);
      }
      await assertNotFinalized(tx, id, actionOf(target.kind_code as AdjustmentKind));
      if (target.to_work_order_id !== null) {
        await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${target.lot_id} FOR NO KEY UPDATE`;
        await assertTransferCancellable(tx, target.to_work_order_id, target.lot_id);
      }
      const updated = await tx.work_order_close_adjustment.updateMany({
        where: { work_order_close_adjustment_id: target.work_order_close_adjustment_id, cancelled_at: null },
        data: { cancelled_at: new Date(), cancelled_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId) },
      });
      if (updated.count === 0) throw new ConflictException('user', ADJUSTMENT_MESSAGES.ALREADY_CANCELLED, { code: ERROR_CODE.ALREADY_CANCELLED });
      // 차감한 채움은 역전기로 재고를 되돌린다(FR-013 · I-6). 재고 미확인 채움은 기록만 취소한다.
      // 되돌림 취소는 되돌린 양을 재공에서 다시 뺀다 — 재공에 남아 있어야 한다.
      if (target.kind_code === ADJUSTMENT_KIND.PRODUCTION_LOT_RETURN) await assertReturnStillInProcess(tx, target.lot_id, target.qty as Prisma.Decimal);
      if (target.inventory_transaction_id !== null && target.posting_business_date !== null) {
        await this.posting.reverse(tx, {
          inventoryTransactionId: target.inventory_transaction_id, businessDate: target.posting_business_date.toISOString().slice(0, 10), occurredAt: new Date(),
          ...(actor.appUserId === undefined ? {} : { createdBy: actor.appUserId }),
        });
      }
      if (actor.terminalAudit !== undefined) {
        await recordTerminalWorkerAudit(tx, {
          actor: actor.terminalAudit, targetTypeCode: CLOSE_ADJUSTMENT_DOCUMENT, targetId: target.work_order_close_adjustment_id, eventTypeCode: 'CANCEL',
        });
      }
      const row = await tx.work_order_close_adjustment.findUniqueOrThrow({ where: { work_order_close_adjustment_id: target.work_order_close_adjustment_id } });
      return closeAdjustmentView(row, await loadCloseAdjustmentNames(tx, [row]));
    })).body;
    // 넘김이 취소됐으니 받은 W/O 의 요청은 그만큼 다시 창고에서 나가야 한다 — 채번이 트랜잭션 밖이라 커밋 뒤에 한다.
    if (target.to_work_order_id !== null) {
      await repickWorkOrderRequests({ prisma: this.prisma, numbering: this.numbering, repicker: this.repicker }, target.to_work_order_id, actor.appUserId ?? null);
    }
    return cancelled;
  }

  /** 등록 판정 — 최종 마감(400) → LOT(400) → 출고 귀속(400) → 상한·투입 확인(400·409), 채움은 LOT 상태(400) → 모자람·상한·재고(409), 넘김은 상한 뒤 받는 W/O(400). */
  private async judge(db: Db, workOrderId: bigint, body: CloseAdjustmentCreate, lock: boolean): Promise<Judged> {
    await assertNotFinalized(db, workOrderId, actionOf(body.kind));
    const lot = await db.lot.findUnique({
      where: { lot_id: BigInt(body.lotId) },
      select: {
        lot_id: true, item_id: true, uom_id: true, plant_id: true, lot_type_code: true, status_code: true, source_type_code: true, source_id: true,
        uom: { select: { decimal_scale: true } },
      },
    });
    if (lot === null) throw one(field('lotId', ERROR_CODE.INVALID, '없는 LOT 입니다.'));
    const lotReturn = body.kind === ADJUSTMENT_KIND.PRODUCTION_LOT_RETURN;
    // 채움은 생산 LOT 도 받는다(사용자 결정 2026-12-09) — 재공이나 창고에 있는 반제품으로 모자란 소모를 채운다. 공정 반제품(WIP)은 재고가 없다.
    if (body.kind === ADJUSTMENT_KIND.FILL && lot.lot_type_code !== MATERIAL_LOT && lot.lot_type_code !== PRODUCTION_LOT_TYPE) {
      throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_FILLABLE_LOT));
    }
    // 창고에서 W/O 로 출고받은 반제품(생산 LOT)도 자재처럼 반납·폐기·넘김을 받는다(omf-all-around#513).
    if (!lotReturn && body.kind !== ADJUSTMENT_KIND.FILL && lot.lot_type_code !== MATERIAL_LOT && lot.lot_type_code !== PRODUCTION_LOT_TYPE) {
      throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.NOT_MATERIAL_LOT));
    }
    if (body.qty !== undefined && new Prisma.Decimal(body.qty).decimalPlaces() > lot.uom.decimal_scale) {
      throw one(field('qty', ERROR_CODE.RANGE, `소수 ${lot.uom.decimal_scale}자리까지 적을 수 있습니다.`));
    }
    if (body.kind === ADJUSTMENT_KIND.FILL) return this.judgeFill(db, workOrderId, body, lot, lock);
    if (lotReturn) {
      const held = (await loadIssuedLots(db, workOrderId)).lots.find((row) => row.lotId === lot.lot_id)?.tally;
      const plan = await judgeLotReturn(db, workOrderId, lot, new Prisma.Decimal(body.qty as number), body.destination ?? 'WAREHOUSE', held);
      return { lotId: lot.lot_id, itemId: lot.item_id, uomId: lot.uom_id, plantId: plan.plantId, issued: undefined, lotReturn: plan, timezone: plan.timezone };
    }
    const facts = await loadIssuedLots(db, workOrderId);
    const issued = facts.lots.find((row) => row.lotId === lot.lot_id);
    const judged = { lotId: lot.lot_id, itemId: lot.item_id, uomId: lot.uom_id, plantId: lot.plant_id, issued, timezone: '' };
    // 넘겨받은 LOT 도 이 W/O 가 가진 것이다 — 출고가 없어도 반납·폐기·투입 확인·다시 넘김을 받는다.
    if (issued === undefined || issued.tally.issued.plus(issued.tally.transferredIn).lessThanOrEqualTo(0)) {
      // 이 W/O 가 가진 적 없는 생산 LOT 은 지금처럼 「자재 LOT 이 아닙니다」.
      throw one(field('lotId', ERROR_CODE.INVALID, lot.lot_type_code === PRODUCTION_LOT_TYPE ? ADJUSTMENT_MESSAGES.NOT_MATERIAL_LOT : ADJUSTMENT_MESSAGES.NOT_ISSUED));
    }
    // 넘김은 재공에서 바로 투입받은 몫도 받는다(사용자 결정 2026-12-21) — 받는 W/O 가 그 몫을 출고처럼 갖고, 재공 재고는 투입 때 이미 빠졌다.
    const reserved = lot.lot_type_code === PRODUCTION_LOT_TYPE && body.kind !== ADJUSTMENT_KIND.TRANSFER
      ? await this.inProcessShare(db, workOrderId, lot.lot_id, issued) : ZERO;
    if (body.kind === ADJUSTMENT_KIND.INPUT_CONFIRM) {
      if (!facts.inputScan) throw one(field('kind', ERROR_CODE.STATE_LOCKED, ADJUSTMENT_MESSAGES.INPUT_SCAN_OFF));
      if (inputStateOf(issued.tally) !== 'NONE') throw new ConflictException('user', ADJUSTMENT_MESSAGES.ALREADY_CONFIRMED, { code: 'ALREADY_CONFIRMED' });
      return judged;
    }
    if (body.kind === ADJUSTMENT_KIND.TRANSFER) {
      if ((await blockedLotReasons(db, [lot.lot_id])).size > 0) throw one(field('lotId', ERROR_CODE.STATE_LOCKED, TRANSFER_MESSAGES.BLOCKED));
      // LOT 하나는 한 번에 한 곳으로만 — 살아 있는 넘김이 있으면 보낸 넘김이 0 보다 크다.
      // 투입 스캔의 자동 교환은 세지 않는다 — 다녀온 봉지도 사람이 다시 넘길 수 있다.
      const sent = await db.work_order_close_adjustment.count({
        where: { work_order_id: workOrderId, lot_id: issued.lotId, kind_code: ADJUSTMENT_KIND.TRANSFER, cancelled_at: null, auto_consumption_id: null },
      });
      if (sent > 0) throw new ConflictException('user', TRANSFER_MESSAGES.ALREADY, { code: 'ALREADY_TRANSFERRED' });
      const left = nonNegative(remainingQty(issued.tally).minus(reserved));
      if (new Prisma.Decimal(body.qty as number).greaterThan(left)) {
        throw new ConflictException('user', TRANSFER_MESSAGES.exceeded(left.toString()), { code: 'QTY_EXCEEDED', meta: { availableQty: left.toNumber() } });
      }
      await assertTransferTarget(db, workOrderId, BigInt(body.toWorkOrderId as number), lot.item_id, lock);
      return judged;
    }
    const available = exceeds(issued.tally, body.kind as 'FIELD_RETURN' | 'SCRAP', new Prisma.Decimal(body.qty as number), reserved);
    if (available !== null) {
      throw new ConflictException('user', ADJUSTMENT_MESSAGES.exceeded(available.toString()), { code: 'QTY_EXCEEDED', meta: { availableQty: available.toNumber() } });
    }
    return judged;
  }

  /**
   * 생산 LOT 가운데 재공에서 바로 투입받아 아직 되돌리지 않은 몫 — 이 몫은 되돌림으로만 처리한다.
   * 창고 출고·받은 넘김으로 가진 몫이 없으면(재공 투입뿐) 반납·폐기·넘김 대상이 아니다(omf-all-around#513).
   */
  private async inProcessShare(db: Db, workOrderId: bigint, lotId: bigint, issued: IssuedLot): Promise<Prisma.Decimal> {
    const input = (await inProcessInputLines(db, workOrderId)).filter((row) => row.lotId === lotId).reduce((sum, row) => sum.plus(row.qty), ZERO);
    if (issued.tally.issued.plus(issued.tally.transferredIn).minus(input).lessThanOrEqualTo(0)) {
      throw one(field('lotId', ERROR_CODE.INVALID, ADJUSTMENT_MESSAGES.IN_PROCESS_ONLY));
    }
    return nonNegative(input.minus(issued.tally.stockReturn));
  }

  /**
   * 채움(FR-010~012) — 그 LOT 품목이 대조에서 모자라야 한다(아니면 409 NOT_SHORT · US3-4). 재고가 수량 이상이면 차감 계획,
   * 모자라면 `stockUnconfirmed` 가 없을 때 409 STOCK_UNCONFIRMED(meta.availableQty), 있으면 원장 없이 기록만.
   */
  private async judgeFill(
    db: Db, workOrderId: bigint, body: CloseAdjustmentCreate, lot: { lot_id: bigint; item_id: bigint; uom_id: bigint; plant_id: bigint }, lock: boolean,
  ): Promise<Judged> {
    if ((await blockedLotReasons(db, [lot.lot_id])).size > 0) throw one(field('lotId', ERROR_CODE.STATE_LOCKED, ADJUSTMENT_MESSAGES.FILL_BLOCKED));
    const facts = await loadFinalCloseFacts(db, workOrderId);
    const row = facts.reconcile.rows.find((candidate) => candidate.itemId === lot.item_id);
    if (row === undefined || row.judgement !== 'SHORTAGE' || row.diffQty === null) {
      throw new ConflictException('user', ADJUSTMENT_MESSAGES.NOT_SHORT, { code: 'NOT_SHORT' });
    }
    const qty = new Prisma.Decimal(body.qty as number);
    // 상한은 지금 모자란 양이다(사용자 결정 2026-12-21) — 앞서 채운 양은 실제 소모에 이미 들어 있다. 넘기면 소모가 부풀고 재고가 그만큼 더 빠진다.
    const short = row.diffQty.negated();
    if (qty.greaterThan(short)) {
      throw new ConflictException('user', ADJUSTMENT_MESSAGES.fillExceeded(short.toString()), { code: 'QTY_EXCEEDED', meta: { availableQty: short.toNumber() } });
    }
    const fill = await fillStock(db, { itemId: lot.item_id, lotId: lot.lot_id, uomId: lot.uom_id }, qty, body.balanceId, lock);
    if (fill.lines === null && body.stockUnconfirmed !== true) {
      throw new ConflictException('user', ADJUSTMENT_MESSAGES.STOCK_UNCONFIRMED, { code: 'STOCK_UNCONFIRMED', meta: { availableQty: fill.available.toNumber() } });
    }
    return {
      lotId: lot.lot_id, itemId: lot.item_id, uomId: lot.uom_id, plantId: lot.plant_id, timezone: facts.timezone,
      issued: facts.issuedLots.lots.find((candidate) => candidate.lotId === lot.lot_id), fill,
    };
  }

  /**
   * 채움 차감 원장(거래 유형 CLOSE_FILL · R-7) 또는 되돌림 원장(CLOSE_PRODUCTION_LOT_RETURN) — 원천 = 이 기록.
   * 출고 전표를 만들지 않아 019 귀속·요청 출고량을 건드리지 않는다.
   */
  private async postLedger(
    tx: Db, adjustmentId: bigint, judged: Judged, lines: PostingLine[], body: CloseAdjustmentCreate, actor: CloseAdjustmentActor,
  ): Promise<{ id: bigint; businessDate: string }> {
    const businessDate = body.businessDate ?? localDate(new Date(), judged.timezone);
    const [type, prefix] = judged.lotReturn === undefined ? [CLOSE_FILL_TRANSACTION, 'CF'] : [CLOSE_LOT_RETURN_TRANSACTION, 'CR'];
    const posted = await this.posting.post(tx, {
      businessDate, occurredAt: new Date(), transactionTypeCode: type, transactionNo: `${prefix}-${adjustmentId}`, statusCode: 'POSTED',
      plantId: Number(judged.plantId), sourceDocumentTypeCode: CLOSE_ADJUSTMENT_DOCUMENT, sourceDocumentId: Number(adjustmentId),
      idempotencyKey: `${type}:${adjustmentId}`, ...(actor.appUserId === undefined ? {} : { createdBy: actor.appUserId }), lines,
    });
    if (posted.alreadyPosted) throw new Error(`소모 조정 원장이 이미 있다: ${adjustmentId}`);
    return { id: posted.inventoryTransactionId, businessDate: posted.businessDate };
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

// 창고 입고와 같은 LOT 잠금 뒤에 본다. 입고 줄에 현장 반납 id 가 없어 같은 W/O · LOT 의 앞선 반납부터 받은 것으로 센다(사용자 결정 2026-12-25 · #1855).
export async function assertFieldReturnCancellable(tx: Db, id: bigint, lotId: bigint, adjustmentId: bigint): Promise<void> {
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${lotId} FOR NO KEY UPDATE`;
  const [row] = await tx.$queryRaw<{ received: boolean }[]>`
    SELECT COALESCE((SELECT SUM(r.return_qty) FROM production.material_return_line r
                      JOIN production.material_return m ON m.material_return_id = r.material_return_id
                     WHERE r.work_order_id = ${id} AND r.lot_id = ${lotId} AND m.auto_consumption_id IS NULL), 0)
         > COALESCE((SELECT SUM(f.qty) FROM production.work_order_close_adjustment f
                     WHERE f.work_order_id = ${id} AND f.lot_id = ${lotId} AND f.kind_code = 'FIELD_RETURN'
                       AND f.cancelled_at IS NULL AND f.work_order_close_adjustment_id < ${adjustmentId}), 0) AS received`;
  if (row.received) throw new ConflictException('user', '창고에서 이미 반납 입고한 반납은 취소할 수 없습니다.', { code: ERROR_CODE.STATE_LOCKED });
}

const actionOf = (kind: AdjustmentKind) => (kind === ADJUSTMENT_KIND.FIELD_RETURN ? 'FIELD_RETURN' : 'ADJUST');

/**
 * 채움끼리 줄을 세운다 — 상한이 LOT 이 아니라 W/O 의 모자란 양이라, 다른 LOT 두 개로 동시에 채우면 둘 다 통과한다.
 * `assertNotFinalized` 의 FOR SHARE 보다 먼저 잡는다(나중에 올리면 서로 기다린다).
 */
async function lockForFill(tx: Db, workOrderId: bigint): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM production.work_order WHERE work_order_id = ${workOrderId} FOR NO KEY UPDATE`;
}

/**
 * 현장 POP 은 현장 반납 · 넘김 · 폐기 · 남은 생산 LOT 되돌림만(폐기는 사유 코드로 · 사용자 결정 2026-12-12), 현장 반납 화면 권한만 있는 계정은 현장 반납 · 되돌림만(FR-026 · contracts §3).
 * 최종 마감 권한은 전부. 되돌림은 현장 반납과 같은 범위다 — POP 「남은 자재」 단계·반납 처리에서 작업자가 한다(사용자 결정 2026-12-12).
 * 이관 예정 확정(`transfer-plans:settle`)도 넘김과 같은 사람이 부른다.
 */
export function assertKindAllowed(kind: AdjustmentKind, actor: CloseAdjustmentActor): void {
  if (kind === ADJUSTMENT_KIND.FIELD_RETURN || kind === ADJUSTMENT_KIND.PRODUCTION_LOT_RETURN) return;
  if ((kind === ADJUSTMENT_KIND.TRANSFER || kind === ADJUSTMENT_KIND.SCRAP) && actor.terminalAudit !== undefined) return;
  if (actor.terminalAudit === undefined && (actor.permissions ?? []).includes(FINAL_PERMISSION)) return;
  const message = actor.terminalAudit === undefined ? '최종 마감 권한(W-02-05-FINAL)이 없습니다.' : ADJUSTMENT_MESSAGES.TERMINAL_KIND;
  throw new ContractException(HttpStatus.FORBIDDEN, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message }]);
}
