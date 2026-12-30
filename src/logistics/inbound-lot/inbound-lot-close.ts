import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { assertUpdated } from '../../common/optimistic-lock';
import {
  INBOUND_LOT_RECEIVING, type InboundLotActor, IqcHandoverNotifier, LotLifecycleService, PutawayPendingNotifier, voidSurplusUnprintedLotsWithin,
} from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { findInspectionPlanVersion } from '../../core/quality/inspection-plan-version';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { assertInstant } from '../../trace/lot/lot-rules';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { CloseFacts, LockedForClose, closeFactsOf, linkReplacements, lockCandidates, lockForClose, plannedQtyByLot } from './inbound-lot-close-facts';
import { recordInboundLotEvent } from './inbound-lot-event';
import { withoutPoQtyOf } from './inbound-lot-replacement';
import { InboundLotView, loadInboundLotViews } from './inbound-lot-view';
import { AutoAllocationResult, allocateByOrderAge } from './po-auto-allocate';

/** 계약 `InboundLotCloseReceipt`. */
export interface InboundLotCloseReceipt {
  versionNo: number;
  occurredAt: string;
}

/** 계약 `InboundLotClosed`. */
export interface InboundLotClosedView extends InboundLotView {
  iqcRequestId: number | null;
}

export interface CloseInboundLotInput {
  inboundLotId: bigint;
  /** null = 시스템(날짜 자동 마감) — 이벤트 행위자·`received_closed_by` 가 비고 `closed_automatically` 가 선다. */
  actor: InboundLotActor | null;
  auto: boolean;
  at: Date;
  /** IQC 기준 버전·생략 판단의 날짜(공장 현지). */
  effectiveDate: string;
  /** 트랜잭션 밖에서 미리 뽑은 IQC 요청 번호. 없으면 `IqcRequestNoNeeded`. */
  iqcRequestNo: string | null;
  terminalAudit?: LogisticsWriteActor['terminalAudit'];
}

export interface ClosedInboundLot {
  inboundLotNo: string;
  iqcRequestId: bigint;
  allocation: AutoAllocationResult;
}

/** 요청이 필요한데 번호가 없다 — 트랜잭션을 버리고 번호를 뽑아 다시 한다(채번은 트랜잭션 밖). */
export class IqcRequestNoNeeded extends Error {}

const RECEIVED = 'RECEIVED';
const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };

/**
 * 입하 마감 코어(R-5a) — 수동(`:close-receipt`)·날짜 자동 마감(받기 때 확인 · S6 러너)이 같은 코어를 쓴다.
 * P/O 부모를 오름차순으로 잠그고 자동 배정(R-22) → 받은 양 증가 → `RECEIVED` → IQC 요청(또는 생략 기록)·인계 알림 → 이벤트.
 */
@Injectable()
export class InboundLotCloseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly idempotency: IdempotencyService,
    private readonly iqcNotices: IqcHandoverNotifier,
    private readonly putawayNotices: PutawayPendingNotifier,
    private readonly lifecycle: LotLifecycleService,
  ) {}

  /** `POST /logistics/inbound-lots/{id}:close-receipt`. */
  async close(request: Request, inboundLotId: number, body: InboundLotCloseReceipt, actor: LogisticsWriteActor): Promise<InboundLotClosedView> {
    const errors: ErrorItem[] = [];
    assertInstant('occurredAt', body.occurredAt, errors);
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    const context = idempotencyContextOf(request, HttpStatus.OK);
    const replay = await this.idempotency.replayExisting<InboundLotClosedView>(context);
    if (replay !== undefined) return replay.body;

    const id = BigInt(inboundLotId);
    const head = await this.prisma.inbound_lot.findUnique({
      where: { inbound_lot_id: id },
      select: { plant_id: true, plant: { select: { timezone_code: true } } },
    });
    if (head === null) throw notFound();
    const effectiveDate = localDate(new Date(body.occurredAt), head.plant.timezone_code);
    const iqcRequestNo = await this.numbering.next('INSPECTION_REQUEST', head.plant_id, effectiveDate);
    const outcome = await this.idempotency.run(context, async (tx) => {
      const locked = await lockOne(tx, id);
      assertUpdated(locked.version_no === body.versionNo ? 1 : 0);
      const closed = await this.closeInboundLot(tx, {
        inboundLotId: id, actor, auto: false, at: new Date(body.occurredAt), effectiveDate, iqcRequestNo, terminalAudit: actor.terminalAudit,
      });
      const [view] = await loadInboundLotViews(tx, { inbound_lot_id: id });
      return { ...view, iqcRequestId: Number(closed.iqcRequestId) };
    }, TRANSACTION_OPTIONS);
    return outcome.body;
  }

  async closeInboundLot(tx: Prisma.TransactionClient, input: CloseInboundLotInput): Promise<ClosedInboundLot> {
    const locked = await lockOne(tx, input.inboundLotId);
    if (locked.status_code !== INBOUND_LOT_RECEIVING) throw stateLocked('입하 중인 입하 LOT 만 마감할 수 있습니다.');
    const factsByLot = await closeFactsOf(tx, [locked]);
    const facts = factsByLot.get(locked.inbound_lot_id) as CloseFacts;
    const { lotCount, receivedQty } = facts;
    if (lotCount === 0) throw stateLocked('자재 관리 LOT 이 없는 입하 LOT 은 마감할 수 없습니다.');
    if (input.iqcRequestNo === null) throw new IqcRequestNoNeeded();
    const iqc = await iqcRecordOf(tx, locked.item_id, facts.inspectionRequired, input.effectiveDate);

    const by = input.actor?.appUserId === undefined ? null : BigInt(input.actor.appUserId);
    const replacements = (await linkReplacements(tx, [locked], factsByLot, by)).get(locked.inbound_lot_id) ?? [];
    const candidates = await lockCandidates(tx, [locked]);
    const planned = await plannedQtyByLot(tx, [locked]);
    // P/O 자리를 비우지 않은 반품의 교환품은 P/O 에 배정하지 않는다 — ERP 가 이미 받은 것으로 아는 수량이다.
    const allocation = allocateByOrderAge(
      receivedQty.minus(withoutPoQtyOf(replacements)), candidates.get(locked.inbound_lot_id) ?? [], planned.get(locked.inbound_lot_id),
    );
    for (const row of allocation.allocations) {
      await tx.purchase_order_line.update({
        where: { purchase_order_line_id: row.purchaseOrderLineId }, data: { received_qty: { increment: row.qty }, updated_by: by },
      });
      await tx.inbound_receipt_po_allocation.create({
        data: { inbound_receipt_line_id: locked.inbound_receipt_line_id, purchase_order_line_id: row.purchaseOrderLineId,
          allocated_qty: row.qty, created_by: by, updated_by: by },
      });
    }
    await tx.inbound_lot.update({
      where: { inbound_lot_id: locked.inbound_lot_id },
      data: {
        status_code: RECEIVED, open_since_date: null, received_closed_at: input.at,
        // 마감한 사람은 작업자(PDA)다 — 계정 세션·시스템이면 비고, 행위자는 이벤트가 남긴다.
        received_closed_by: input.actor?.workerId ?? null, closed_automatically: input.auto,
        version_no: { increment: 1 }, updated_by: by,
      },
    });
    const voidedLotIds = await voidSurplusUnprintedLotsWithin(tx, this.lifecycle, {
      plantId: locked.plant_id, supplierId: locked.supplier_id, itemId: locked.item_id,
    }, allocation.allocations.map((row) => row.purchaseOrderLineId), input.at);
    const iqcRequestId = await this.createIqcRequest(tx, locked, input, {
      ...iqc, requestNo: input.iqcRequestNo, qty: receivedQty, lotCount,
      inboundReceiptId: facts.inboundReceiptId, inboundReceiptNo: facts.inboundReceiptNo,
    });
    // 검사 불필요·생략 품목은 마감으로 LOT 이 바로 적치 대기다 — 「적치 대기」 알림(피처 009 · 검사 대상이면 판정 확정 때).
    await this.putawayNotices.inboundLot(tx, locked.inbound_lot_id, input.actor ?? null);
    await recordInboundLotEvent(tx, locked.inbound_lot_id, 'RECEIPT_CLOSED', input.actor, {
      auto: input.auto, lotCount, qty: receivedQty.toString(),
      allocations: allocation.allocations.map((row) => ({ purchaseOrderLineId: String(row.purchaseOrderLineId), qty: row.qty.toString() })),
      unallocatedQty: allocation.unallocatedQty.toString(),
      replacements: replacements.map((link) => ({ goodsIssueId: String(link.goodsIssueId), qty: link.qty.toString(), withoutPo: link.withoutPo })),
      voidedLotIds: voidedLotIds.map(String),
      iqcRequestId: String(iqcRequestId),
    }, input.at);
    if (input.terminalAudit !== undefined) {
      await recordTerminalWorkerAudit(tx, {
        actor: input.terminalAudit, targetTypeCode: 'INBOUND_LOT', targetId: locked.inbound_lot_id, eventTypeCode: 'RECEIPT_CLOSED',
      });
    }
    return { inboundLotNo: locked.inbound_lot_no, iqcRequestId, allocation };
  }

  /** 입하 LOT 요청 — 대상은 자재 관리 LOT 전부(`lot_id` 없음 · 「요청의 LOT 들」), 수량은 그 합(= 줄 수량). */
  private async createIqcRequest(
    tx: Prisma.TransactionClient, locked: LockedForClose, input: CloseInboundLotInput,
    iqc: IqcRecord & { requestNo: string; qty: Prisma.Decimal; lotCount: number; inboundReceiptId: bigint; inboundReceiptNo: string },
  ): Promise<bigint> {
    const skipped = iqc.statusCode === 'SKIPPED';
    const request = await tx.inspection_request.create({
      data: {
        inspection_request_no: iqc.requestNo, inspection_type_code: 'IQC', inspection_plan_version_id: iqc.planVersionId,
        target_type_code: 'INBOUND_LOT', target_id: locked.inbound_lot_id, inbound_lot_id: locked.inbound_lot_id, lot_id: null,
        item_id: locked.item_id, target_qty: iqc.qty, uom_id: locked.uom_id, status_code: iqc.statusCode,
        skip_basis_code: skipped ? 'DEFAULT' : null, requested_at: input.at,
        created_by: input.actor?.appUserId === undefined ? null : BigInt(input.actor.appUserId),
      },
      select: { inspection_request_id: true },
    });
    if (input.terminalAudit !== undefined) {
      await recordTerminalWorkerAudit(tx, {
        actor: input.terminalAudit, targetTypeCode: 'INSPECTION_REQUEST', targetId: request.inspection_request_id, eventTypeCode: 'CREATED',
      });
    }
    if (!skipped) {
      await this.iqcNotices.notify(tx, {
        // 마감 취소 뒤 다시 마감하면 같은 입하에 새 IQC 요청이 서므로 첫 마감과 같은 알림을 다시 낸다.
        aggregateTypeCode: 'INBOUND_RECEIPT', aggregateId: iqc.inboundReceiptId, plantId: locked.plant_id,
        receiptNo: input.auto ? `${iqc.inboundReceiptNo} (자동 마감)` : iqc.inboundReceiptNo,
        lotCount: iqc.lotCount, inboundReceiptId: iqc.inboundReceiptId, repeatable: true,
      });
    }
    return request.inspection_request_id;
  }
}

interface IqcRecord {
  statusCode: 'REQUESTED' | 'SKIPPED';
  planVersionId: bigint | null;
}

/**
 * 마감이 세울 IQC 요청(#101·#212·#215). 검사 필요로 받은 입하 LOT 은 검사 요청, 아니면 생략(DEFAULT) 기록이다 — 검사 대상이
 * 아니거나 기준이 없는 품목도 모든 입하가 생략 기록을 남긴다(사용자 결정 2026-11-27 · omf-all-around#366).
 */
async function iqcRecordOf(
  db: Prisma.TransactionClient, itemId: bigint, inspectionNeeded: boolean, effectiveDate: string,
): Promise<IqcRecord> {
  return {
    statusCode: inspectionNeeded ? 'REQUESTED' : 'SKIPPED',
    planVersionId: await findInspectionPlanVersion(db, 'IQC', Number(itemId), effectiveDate),
  };
}

async function lockOne(tx: Prisma.TransactionClient, inboundLotId: bigint): Promise<LockedForClose> {
  const [locked] = await lockForClose(tx, [inboundLotId]);
  if (locked === undefined) throw notFound();
  return locked;
}

function notFound(): NotFoundException {
  return new NotFoundException('없는 입하 LOT 입니다.');
}

function stateLocked(message: string): ContractException {
  return new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}
