import { HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request } from 'express';

import { recordTerminalWorkerAudits } from '../../audit/terminal-worker-audit';
import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { versionConflict } from '../../common/optimistic-lock';
import {
  INBOUND_LOT_RECEIVING, type InboundLotActor, IqcHandoverNotifier, LotLifecycleService, PutawayPendingNotifier, voidSurplusLotsOfCombosWithin,
} from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { findInspectionPlanVersions } from '../../core/quality/inspection-plan-version';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { assertInstant } from '../../trace/lot/lot-rules';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { CloseFacts, LockedForClose, closeFactsOf, linkReplacements, lockCandidates, lockForClose, plannedQtyByLot } from './inbound-lot-close-facts';
import { recordInboundLotEvents } from './inbound-lot-event';
import { ReplacementLink, withoutPoQtyOf } from './inbound-lot-replacement';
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

/** 한 번에 마감하는 입하 LOT 들 — 행위자·시각이 같다. */
export interface CloseInboundLotsInput {
  /** null = 시스템(날짜 자동 마감) — 이벤트 행위자·`received_closed_by` 가 비고 `closed_automatically` 가 선다. */
  actor: InboundLotActor | null;
  auto: boolean;
  at: Date;
  terminalAudit?: LogisticsWriteActor['terminalAudit'];
  lots: readonly CloseInboundLotTarget[];
}

export interface CloseInboundLotTarget {
  inboundLotId: bigint;
  /** 화면이 본 버전 — 다르면 거절한다. 시스템 마감은 보내지 않는다. */
  versionNo?: number;
  /** IQC 기준 버전의 날짜(공장 현지). */
  effectiveDate: string;
  /** 트랜잭션 밖에서 미리 뽑은 IQC 요청 번호. 없으면 `IqcRequestNoNeeded`. */
  iqcRequestNo: string | null;
}

export type CloseInboundLotInput = Omit<CloseInboundLotsInput, 'lots'> & CloseInboundLotTarget;

export interface ClosedInboundLot {
  versionNo: number;
  iqcRequestId: bigint;
}

/** 받아들일 수 없는 입하 LOT 은 까닭을 싣고, 나머지는 마감한다. */
export interface CloseInboundLotsResult {
  closed: Map<bigint, ClosedInboundLot>;
  rejected: Map<bigint, HttpException>;
}

/** 마감할 입하 LOT 하나의 읽은 값과 계산한 배정. */
interface ClosePlan {
  lot: LockedForClose;
  target: CloseInboundLotTarget;
  facts: CloseFacts;
  replacements: ReplacementLink[];
  allocation: AutoAllocationResult;
}

/** 요청이 필요한데 번호가 없다 — 트랜잭션을 버리고 번호를 뽑아 다시 한다(채번은 트랜잭션 밖). */
export class IqcRequestNoNeeded extends Error {}

const RECEIVED = 'RECEIVED';
export const TRANSACTION_OPTIONS = { timeout: 15_000, maxWait: 5_000 };

/**
 * 입하 마감 코어(R-5a) — 수동(`:close-receipt`)·날짜 자동 마감(받기 때 확인 · S6 러너)이 같은 코어를 쓴다.
 * P/O 부모를 오름차순으로 잠그고 자동 배정(R-22) → 받은 양 증가 → `RECEIVED` → IQC 요청(또는 생략 기록)·인계 알림 → 이벤트.
 * ⛔ 입하 LOT 마다 도는 질의를 넣지 않는다 — 300건을 한 번에 마감한다(client 요청 2026-12-30). 한 건 마감은 한 건짜리 묶음이다.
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
      where: { inbound_lot_id: id }, select: { plant_id: true, plant: { select: { timezone_code: true } } },
    });
    if (head === null) throw notFound();
    const effectiveDate = localDate(new Date(body.occurredAt), head.plant.timezone_code);
    const iqcRequestNo = await this.numbering.next('INSPECTION_REQUEST', head.plant_id, effectiveDate);
    const outcome = await this.idempotency.run(context, async (tx) => {
      const closed = await this.closeInboundLot(tx, {
        inboundLotId: id, versionNo: body.versionNo, actor, auto: false, at: new Date(body.occurredAt), effectiveDate, iqcRequestNo,
        terminalAudit: actor.terminalAudit,
      });
      const [view] = await loadInboundLotViews(tx, { inbound_lot_id: id });
      return { ...view, iqcRequestId: Number(closed.iqcRequestId) };
    }, TRANSACTION_OPTIONS);
    return outcome.body;
  }

  async closeInboundLot(tx: Prisma.TransactionClient, input: CloseInboundLotInput): Promise<ClosedInboundLot> {
    const { inboundLotId, versionNo, effectiveDate, iqcRequestNo, ...common } = input;
    const { closed, rejected } = await this.closeInboundLots(tx, { ...common, lots: [{ inboundLotId, versionNo, effectiveDate, iqcRequestNo }] });
    const refusal = rejected.get(inboundLotId);
    if (refusal !== undefined) throw refusal;
    return closed.get(inboundLotId) as ClosedInboundLot;
  }

  /** 거절할 것은 «쓰기 전»에 다 가려낸다 — 하나가 거절돼도 나머지는 마감된다. 쓰다 난 오류는 던져 전부 되돌린다. */
  async closeInboundLots(tx: Prisma.TransactionClient, input: CloseInboundLotsInput): Promise<CloseInboundLotsResult> {
    const { accepted, rejected } = await this.accept(tx, input.lots);
    if (accepted.length === 0) return { closed: new Map(), rejected };
    if (accepted.some((row) => row.target.iqcRequestNo === null)) throw new IqcRequestNoNeeded();

    const by = input.actor?.appUserId === undefined ? null : BigInt(input.actor.appUserId);
    const plans = await this.allocate(tx, accepted, by);
    await writeAllocations(tx, plans, by);
    const lotIds = plans.map((plan) => plan.lot.inbound_lot_id);
    await tx.inbound_lot.updateMany({
      where: { inbound_lot_id: { in: lotIds } },
      data: {
        status_code: RECEIVED, open_since_date: null, received_closed_at: input.at,
        // 마감한 사람은 작업자(PDA)다 — 계정 세션·시스템이면 비고, 행위자는 이벤트가 남긴다.
        received_closed_by: input.actor?.workerId ?? null, closed_automatically: input.auto,
        version_no: { increment: 1 }, updated_by: by,
      },
    });
    const voided = await voidSurplusLotsOfCombosWithin(tx, this.lifecycle, plans.map(({ lot, allocation }) => ({
      plantId: lot.plant_id, supplierId: lot.supplier_id, itemId: lot.item_id,
      lineIds: allocation.allocations.map((row) => row.purchaseOrderLineId),
    })), input.at);
    const requestIds = await createIqcRequests(tx, plans, input.at, by);
    await this.notify(tx, plans, input);
    await recordInboundLotEvents(tx, 'RECEIPT_CLOSED', input.actor, plans.map((plan) => ({
      inboundLotId: plan.lot.inbound_lot_id,
      summary: closedSummary(plan, input.auto, requestIds.get(plan.lot.inbound_lot_id) as bigint,
        plan.allocation.allocations.flatMap((row) => voided.get(row.purchaseOrderLineId) ?? [])),
    })), input.at);
    if (input.terminalAudit !== undefined) {
      await recordTerminalWorkerAudits(tx, input.terminalAudit, lotIds.flatMap((lotId) => [
        { targetTypeCode: 'INSPECTION_REQUEST', targetId: requestIds.get(lotId) as bigint, eventTypeCode: 'CREATED' },
        { targetTypeCode: 'INBOUND_LOT', targetId: lotId, eventTypeCode: 'RECEIPT_CLOSED' },
      ]));
    }
    return {
      rejected,
      closed: new Map(plans.map(({ lot }) => [lot.inbound_lot_id, {
        versionNo: lot.version_no + 1, iqcRequestId: requestIds.get(lot.inbound_lot_id) as bigint,
      }])),
    };
  }

  /** 잠그고 마감할 수 있는지 가린다 — 버전 → 상태 → LOT 수 순. */
  private async accept(tx: Prisma.TransactionClient, targets: readonly CloseInboundLotTarget[]) {
    const locked = await lockForClose(tx, targets.map((target) => target.inboundLotId));
    const facts = await closeFactsOf(tx, locked);
    const targetOf = new Map(targets.map((target) => [target.inboundLotId, target]));
    const rejected = new Map<bigint, HttpException>();
    for (const target of targets) rejected.set(target.inboundLotId, notFound());
    const accepted: Pick<ClosePlan, 'lot' | 'target' | 'facts'>[] = [];
    for (const lot of locked) {
      const target = targetOf.get(lot.inbound_lot_id) as CloseInboundLotTarget;
      const own = facts.get(lot.inbound_lot_id) as CloseFacts;
      const refusal = refusalOf(lot, own, target);
      if (refusal !== null) {
        rejected.set(lot.inbound_lot_id, refusal);
        continue;
      }
      rejected.delete(lot.inbound_lot_id);
      accepted.push({ lot, target, facts: own });
    }
    return { accepted, rejected };
  }

  private async allocate(tx: Prisma.TransactionClient, accepted: Pick<ClosePlan, 'lot' | 'target' | 'facts'>[], by: bigint | null): Promise<ClosePlan[]> {
    const lots = accepted.map((row) => row.lot);
    const replacements = await linkReplacements(tx, lots, new Map(accepted.map((row) => [row.lot.inbound_lot_id, row.facts])), by);
    const candidates = await lockCandidates(tx, lots);
    const planned = await plannedQtyByLot(tx, lots);
    return accepted.map((row) => {
      const lotId = row.lot.inbound_lot_id;
      const links = replacements.get(lotId) ?? [];
      return {
        ...row, replacements: links,
        // P/O 자리를 비우지 않은 반품의 교환품은 P/O 에 배정하지 않는다 — ERP 가 이미 받은 것으로 아는 수량이다.
        allocation: allocateByOrderAge(row.facts.receivedQty.minus(withoutPoQtyOf(links)), candidates.get(lotId) ?? [], planned.get(lotId)),
      };
    });
  }

  private async notify(tx: Prisma.TransactionClient, plans: readonly ClosePlan[], input: CloseInboundLotsInput): Promise<void> {
    const inspected = plans.filter((plan) => plan.facts.inspectionRequired);
    for (const plantId of new Set(inspected.map((plan) => plan.lot.plant_id))) {
      await this.iqcNotices.notifyClosedReceipts(tx, plantId, inspected.filter((plan) => plan.lot.plant_id === plantId).map(({ facts }) => ({
        inboundReceiptId: facts.inboundReceiptId, lotCount: facts.lotCount,
        receiptNo: input.auto ? `${facts.inboundReceiptNo} (자동 마감)` : facts.inboundReceiptNo,
      })));
    }
    // 검사 불필요·생략 품목은 마감으로 LOT 이 바로 적치 대기다 — 「적치 대기」 알림(피처 009 · 검사 대상이면 판정 확정 때).
    await this.putawayNotices.inboundLots(tx, plans.map((plan) => plan.lot.inbound_lot_id), input.actor);
  }
}

function refusalOf(lot: LockedForClose, facts: CloseFacts, target: CloseInboundLotTarget): HttpException | null {
  if (target.versionNo !== undefined && target.versionNo !== lot.version_no) return versionConflict();
  if (lot.status_code !== INBOUND_LOT_RECEIVING) return stateLocked('입하 중인 입하 LOT 만 마감할 수 있습니다.');
  if (facts.lotCount === 0) return stateLocked('자재 관리 LOT 이 없는 입하 LOT 은 마감할 수 없습니다.');
  return null;
}

/** 배정한 양을 P/O 라인 받은 양에 더하고 배정 줄을 남긴다. */
async function writeAllocations(tx: Prisma.TransactionClient, plans: readonly ClosePlan[], by: bigint | null): Promise<void> {
  const rows = plans.flatMap((plan) => plan.allocation.allocations.map((row) => ({ ...row, lineId: plan.lot.inbound_receipt_line_id })));
  if (rows.length === 0) return;
  await tx.$executeRaw`
    WITH a AS (
      SELECT * FROM unnest(${rows.map((row) => row.lineId)}::bigint[], ${rows.map((row) => row.purchaseOrderLineId)}::bigint[],
                           ${rows.map((row) => row.qty.toFixed())}::numeric[]) AS t(line_id, po_line_id, qty)
    ), added AS (
      UPDATE logistics.purchase_order_line l SET received_qty = l.received_qty + a.qty, updated_by = ${by}::bigint
        FROM a WHERE l.purchase_order_line_id = a.po_line_id
    )
    INSERT INTO logistics.inbound_receipt_po_allocation (inbound_receipt_line_id, purchase_order_line_id, allocated_qty, created_by, updated_by)
    SELECT line_id, po_line_id, qty, ${by}::bigint, ${by}::bigint FROM a`;
}

/**
 * 입하 LOT 요청 — 대상은 자재 관리 LOT 전부(`lot_id` 없음 · 「요청의 LOT 들」), 수량은 그 합(= 줄 수량). 검사 필요로 받은 입하 LOT 은
 * 검사 요청, 아니면 생략(DEFAULT) 기록이다 — 검사 대상이 아니거나 기준이 없는 품목도 모든 입하가 생략 기록을 남긴다(#101·#212·#215 ·
 * 사용자 결정 2026-11-27 · omf-all-around#366).
 */
async function createIqcRequests(tx: Prisma.TransactionClient, plans: readonly ClosePlan[], at: Date, by: bigint | null): Promise<Map<bigint, bigint>> {
  const versions = new Map<string, Map<bigint, bigint>>();
  for (const date of new Set(plans.map((plan) => plan.target.effectiveDate))) {
    const items = plans.filter((plan) => plan.target.effectiveDate === date).map((plan) => plan.lot.item_id);
    versions.set(date, await findInspectionPlanVersions(tx, 'IQC', items, date));
  }
  const rows = await tx.$queryRaw<{ inspection_request_id: bigint; target_id: bigint }[]>`
    INSERT INTO quality.inspection_request (inspection_request_no, inspection_type_code, inspection_plan_version_id, target_type_code, target_id,
           inbound_lot_id, item_id, target_qty, uom_id, status_code, skip_basis_code, requested_at, created_by)
    SELECT r.no, 'IQC', r.version_id, 'INBOUND_LOT', r.lot_id, r.lot_id, r.item_id, r.qty, r.uom_id,
           CASE WHEN r.inspected THEN 'REQUESTED' ELSE 'SKIPPED' END, CASE WHEN r.inspected THEN NULL ELSE 'DEFAULT' END, ${at}::timestamptz, ${by}::bigint
      FROM unnest(${plans.map((plan) => plan.target.iqcRequestNo)}::text[],
                  ${plans.map(({ lot, target }) => versions.get(target.effectiveDate)?.get(lot.item_id) ?? null)}::bigint[],
                  ${plans.map((plan) => plan.lot.inbound_lot_id)}::bigint[], ${plans.map((plan) => plan.lot.item_id)}::bigint[],
                  ${plans.map((plan) => plan.facts.receivedQty.toFixed())}::numeric[], ${plans.map((plan) => plan.lot.uom_id)}::bigint[],
                  ${plans.map((plan) => plan.facts.inspectionRequired)}::boolean[]) AS r(no, version_id, lot_id, item_id, qty, uom_id, inspected)
    RETURNING inspection_request_id, target_id`;
  return new Map(rows.map((row) => [row.target_id, row.inspection_request_id]));
}

function closedSummary({ facts, allocation, replacements }: ClosePlan, auto: boolean, iqcRequestId: bigint, voidedLotIds: bigint[]): Prisma.InputJsonObject {
  return {
    auto, lotCount: facts.lotCount, qty: facts.receivedQty.toString(),
    allocations: allocation.allocations.map((row) => ({ purchaseOrderLineId: String(row.purchaseOrderLineId), qty: row.qty.toString() })),
    unallocatedQty: allocation.unallocatedQty.toString(),
    replacements: replacements.map((link) => ({ goodsIssueId: String(link.goodsIssueId), qty: link.qty.toString(), withoutPo: link.withoutPo })),
    voidedLotIds: voidedLotIds.map(String),
    iqcRequestId: String(iqcRequestId),
  };
}

function notFound(): NotFoundException {
  return new NotFoundException('없는 입하 LOT 입니다.');
}

function stateLocked(message: string): ContractException {
  return new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}
