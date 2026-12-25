import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { TerminalWorkerAuditActor, recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ConflictException, ERROR_CODE, field, one } from '../../common/errors';
import { IdempotencyContext, IdempotencyService } from '../../common/idempotency';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { LotQualityStatusService } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { DocumentIssueWriteService } from '../../app/document-issue/document-issue-write.service';
import { PrismaService } from '../../prisma/prisma.service';
import { DefectRecordWriteService, InspectionDefectInput } from '../defect/defect-record-write.service';
import { InspectionConfirmService } from './inspection-confirm.service';
import { writeMeasurementsWithin } from './inspection-measurement-write';
import { recordInspectionRequestEvent } from './inspection-request-event';
import { InspectionMeasurementInput } from './inspection-result-write-input';
import { assertCodes } from './inspection-result-write-rules';
import { CONFIRMED, RESULT_CANCELLED, assertMeasurementValues, remarksWithJudgmentChange } from './inspection-rules';
import { assertXrfJudgmentChange, restampXrfWithin, withXrfJudgments } from './inspection-xrf';
import { replaceMatchedLotsWithin, resultSummaryWithin } from './iqc-inbound-lot-result';
import { lotOqcState } from './lot-oqc-facts';
import { LotOqcFindings, openLotOqcNonconformanceWithin, prepareLotOqcFindings, writeLotOqcDefectsWithin } from './lot-oqc-rejection';
import { LotOqcLabelView, issueLotOqcLabelsWithin } from './lot-oqc-labels';
import { LotOqcRefillView, lotOqcRefillInputs, refillViews } from './lot-oqc-refill';
import { LotOqcDefectLotView, LotOqcRemovalBody, lotOqcRemovalWithin, lotOqcRemovedQty, removeLotOqcDefectsWithin } from './lot-oqc-removal';
import { closeForRetestWithin } from './lot-oqc-retest';
import { LOT_OQC_BLOCKED_MESSAGE } from './lot-oqc-rules';
import { OQC } from './oqc-lot-result';

/** 계약 `LotOqcInspectionCreate`. */
export interface LotOqcInspectionCreate extends LotOqcRemovalBody {
  lotId: number;
  overallJudgmentCode: 'ACCEPTED' | 'REJECTED' | 'HELD';
  inspectedAt: string;
  reinspectionReasonCode?: string;
  measurements?: InspectionMeasurementInput[];
  defects?: InspectionDefectInput[];
  remarks?: string;
  /** XRF 불합격 부위가 있는데 합격으로 판정할 때의 사유(사용자 결정 2026-12-17). */
  judgmentChangeReason?: string;
}

/** 계약 `LotOqcInspectionResult`. */
export interface LotOqcInspectionView {
  inspectionRequestId: number;
  inspectionResultId: number;
  resultNo: string;
  round: number;
  overallJudgmentCode: string;
  lotStatusCode: string;
  nonconformanceNo: string | null;
  /** 뺀 수량으로 만든 불량 LOT — 빼지 않았으면 null. */
  defectLot: LotOqcDefectLotView | null;
  refills: LotOqcRefillView[];
  labels: LotOqcLabelView[];
}

/**
 * 판정하는 주체 — POP 단말(작업자 감사까지 남는다)이거나 관리웹 계정(사용자 결정 2026-12-21)이다. 둘 중 하나만 채운다.
 * 계정이면 공장은 LOT 의 공장이고 검사자는 계정에 지정된 작업자다.
 */
export interface LotOqcActor {
  plantId: bigint;
  workerId: bigint;
  terminal?: TerminalWorkerAuditActor;
  appUserId?: number;
}

const LOT_TARGET = 'LOT';

/**
 * 생산 창고 OQC 판정 저장(POP P-04-11 · 사용자 결정 2026-12-16) — 바로 확정한다. LOT 마다 의뢰 하나에 회차를 쌓고,
 * 의뢰 완료 · LOT 전이는 다른 검사와 같은 확정 효과(`applyConfirmEffects`)가 한다.
 */
@Injectable()
export class LotOqcWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly idempotency: IdempotencyService,
    private readonly confirms: InspectionConfirmService,
    private readonly defects: DefectRecordWriteService,
    private readonly states: DocumentStateService,
    private readonly lots: LotQualityStatusService,
    private readonly posting: InventoryPostingService,
    private readonly issues: DocumentIssueWriteService,
  ) {}

  async create(body: LotOqcInspectionCreate, context: IdempotencyContext, actor: LotOqcActor): Promise<LotOqcInspectionView> {
    const replay = await this.idempotency.replayExisting<LotOqcInspectionView>(context);
    if (replay !== undefined) return replay.body;
    await assertCodes(this.prisma, undefined, undefined, body.measurements);
    assertMeasurementValues(body.measurements);
    const removedQty = lotOqcRemovedQty(body, actor.terminal !== undefined);
    lotOqcRefillInputs(body.refills, removedQty);
    const inspectedAt = new Date(body.inspectedAt);
    // ⛔ 채번은 트랜잭션 «밖»이다 — 의뢰가 이미 있으면 의뢰 번호 하나가 결번으로 남는다(허용).
    const period = inspectedAt.toISOString().slice(0, 10);
    const requestNo = await this.numbering.next('INSPECTION_REQUEST', null, period);
    const resultNo = await this.numbering.next('INSPECTION_RESULT', null, period);
    const findings = await prepareLotOqcFindings({ prisma: this.prisma, numbering: this.numbering, defects: this.defects }, body, {
      plantId: actor.plantId, period, needsNonconformance: body.overallJudgmentCode === 'REJECTED' || removedQty !== null,
    });
    // XRF 불합격 부위의 합격 판정은 사유가 있어야 한다 — 결과 `:confirm` 과 같은 규칙(사용자 결정 2026-12-17).
    const changeReason = await assertXrfJudgmentChange(
      this.prisma, body.overallJudgmentCode, await withXrfJudgments(this.prisma, body.measurements), body.judgmentChangeReason,
    );
    const remarks = changeReason === undefined ? body.remarks : remarksWithJudgmentChange(changeReason, body.remarks);
    return (await this.idempotency.run(context, (tx) =>
      this.createWithin(tx, { ...body, remarks }, { inspectedAt, requestNo, resultNo, key: context.key, findings, removedQty }, actor))).body;
  }

  private async createWithin(
    tx: Prisma.TransactionClient,
    body: LotOqcInspectionCreate,
    made: { inspectedAt: Date; requestNo: string; resultNo: string; key: string; findings: LotOqcFindings; removedQty: Prisma.Decimal | null },
    actor: LotOqcActor,
  ): Promise<LotOqcInspectionView> {
    const lotId = BigInt(body.lotId);
    // LOT 을 먼저 잠그고 읽는다 — 같은 LOT 의 동시 판정이 한 줄로 서야 의뢰가 하나고 회차가 안 겹친다.
    // 제품을 가져올 LOT 도 함께, id 순으로 잠근다 — 두 판정이 서로의 LOT 에서 가져와도 엇갈려 기다리지 않는다.
    const lotIds = [lotId, ...(body.refills ?? []).map((row) => BigInt(row.sourceLotId))];
    await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ANY(${lotIds}::bigint[]) ORDER BY lot_id FOR UPDATE`;
    const { lot, stocks, preReceiptQty, last, planVersionId, retestOf, withDefect } = await this.judgeable(tx, lotId, actor.plantId, made.inspectedAt);
    if (last !== null && last.judgmentCode !== 'ACCEPTED' && !body.reinspectionReasonCode?.trim()) {
      throw one(field('reinspectionReasonCode', 'REINSPECTION_REASON_REQUIRED', '마지막 판정이 보류·불합격입니다. 재검 사유를 고르세요.'));
    }
    await assertPlanItems(tx, planVersionId, body.measurements);

    const now = new Date();
    const qty = stocks.reduce((sum, row) => sum.plus(row.qty), preReceiptQty);
    const removal = made.removedQty === null ? null
      : await lotOqcRemovalWithin(tx, body, made.removedQty, { plantId: actor.plantId, terminalId: (actor.terminal as TerminalWorkerAuditActor).terminalId, lot, withDefect, inspectedQty: qty });
    const removed = removal?.qty ?? 0;
    const { requestId, previous, round } = await openRequestWithin(tx, lot, { inspection_plan_version_id: planVersionId, target_qty: qty }, made.requestNo, now);
    const result = await tx.inspection_result.create({
      data: {
        inspection_result_no: made.resultNo, inspection_request_id: requestId, inspection_round: round,
        inspected_qty: qty, accepted_qty: body.overallJudgmentCode === 'ACCEPTED' ? qty.minus(removed) : 0,
        // 합격한 LOT 에서 뺀 수량은 그 검사의 불합격 수량이다.
        rejected_qty: body.overallJudgmentCode === 'REJECTED' ? qty : removed,
        held_qty: body.overallJudgmentCode === 'HELD' ? qty : 0, uom_id: lot.uom_id,
        overall_judgment_code: body.overallJudgmentCode, inspector_id: actor.workerId, inspected_at: made.inspectedAt, confirmed_at: now,
        terminal_id: actor.terminal?.terminalId ?? null, status_code: CONFIRMED, previous_result_id: previous?.inspection_result_id ?? null,
        reinspection_reason_code: body.reinspectionReasonCode ?? null, idempotency_key: made.key, remarks: body.remarks ?? null,
      },
      select: { inspection_result_id: true, rejected_qty: true },
    });
    const resultId = result.inspection_result_id;
    await replaceMatchedLotsWithin(tx, resultId, [lotId]);
    await writeMeasurementsWithin(tx, resultId, body.measurements, undefined);
    await restampXrfWithin(tx, resultId);
    if (retestOf !== null) {
      await closeForRetestWithin(tx, { states: this.states, lots: this.lots }, { nonconformanceId: retestOf, lotId, resultId, actor, at: now });
    }
    await this.confirms.applyConfirmEffects(tx, {
      inspectionResultId: resultId, inspectionRequestId: requestId, judgment: body.overallJudgmentCode,
      rejectedQty: result.rejected_qty.toNumber(),
      appUserId: actor.appUserId, terminalAudit: actor.terminal, changedAt: now,
    });
    await writeLotOqcDefectsWithin(tx, this.defects, made.findings.defects, { resultId, lotId, inspectedAt: made.inspectedAt, workerId: actor.workerId });
    const reserved = made.findings.nonconformanceNo as string;
    const opened = body.overallJudgmentCode !== 'REJECTED' ? null : await openLotOqcNonconformanceWithin(tx, {
      nonconformanceNo: reserved, title: '출하검사 불합격 — 생산 창고 OQC', requestId, resultId, lot, qty, at: now,
    });
    const defectLot = removal === null ? null : await removeLotOqcDefectsWithin(tx, { posting: this.posting, qualities: this.lots }, removal, {
      requestId, resultId, resultNo: made.resultNo, nonconformanceNo: reserved, workerId: actor.workerId, at: now, lot,
    });
    await recordInspectionRequestEvent(tx, {
      inspectionRequestId: requestId, eventTypeCode: 'RESULT_ADDED', inspectionResultId: resultId, actor: { workerId: actor.workerId },
      at: now, summaryAfter: await resultSummaryWithin(tx, resultId), reason: body.reinspectionReasonCode ?? null,
    });
    if (actor.terminal !== undefined) {
      await recordTerminalWorkerAudit(tx, { actor: actor.terminal, targetTypeCode: 'INSPECTION_RESULT', targetId: resultId, eventTypeCode: 'CREATED' });
    }
    const refills = refillViews(removal?.refills ?? []);
    // 전부 채운 판정 LOT 은 수량이 그대로라 라벨도 그대로다.
    const shrunk = removal !== null && removal.refills.reduce((sum, row) => sum.plus(row.qty), new Prisma.Decimal(0)).lt(removal.qty);
    const labels = defectLot === null ? [] : await issueLotOqcLabelsWithin(tx, this.issues, [
      { lotId: BigInt(defectLot.lotId), lotNo: defectLot.lotNo },
      ...refills.map((row) => ({ lotId: BigInt(row.sourceLotId), lotNo: row.sourceLotNo })), ...(shrunk ? [{ lotId, lotNo: lot.lot_no }] : []),
    ], actor.terminal as TerminalWorkerAuditActor);
    const moved = await tx.lot.findUniqueOrThrow({ where: { lot_id: lotId }, select: { status_code: true } });
    return {
      inspectionRequestId: Number(requestId), inspectionResultId: Number(resultId), resultNo: made.resultNo, round,
      overallJudgmentCode: body.overallJudgmentCode, lotStatusCode: moved.status_code, nonconformanceNo: opened === null ? null : reserved, defectLot,
      refills, labels,
    };
  }

  private async judgeable(tx: Prisma.TransactionClient, lotId: bigint, plantId: bigint, at: Date) {
    const state = await lotOqcState(tx, plantId, { lot_id: lotId }, at);
    if (state === null) throw one(field('lotId', ERROR_CODE.INVALID, '이 공장의 LOT 이 아닙니다.'));
    if (state.blocked !== null) throw new ConflictException('user', LOT_OQC_BLOCKED_MESSAGE[state.blocked], { code: state.blocked });
    return { ...state, planVersionId: state.planVersionId as bigint };
  }
}

/** LOT 의 의뢰 하나 — 없으면 세우고, 있으면 이번 판정의 기준 버전과 수량으로 맞춘다. `previous` 는 취소하지 않은 마지막 판정이고, `round` 는 취소한 판정의 회차도 건너뛴다. */
async function openRequestWithin(
  tx: Prisma.TransactionClient,
  lot: { lot_id: bigint; item_id: bigint; uom_id: bigint },
  facts: { inspection_plan_version_id: bigint; target_qty: Prisma.Decimal },
  requestNo: string,
  now: Date,
) {
  const found = await tx.inspection_request.findFirst({
    where: { inspection_type_code: OQC, target_type_code: LOT_TARGET, lot_id: lot.lot_id, status_code: { not: 'CANCELLED' } },
    select: {
      inspection_request_id: true,
      inspection_result: { orderBy: { inspection_round: 'desc' }, select: { inspection_result_id: true, inspection_round: true, status_code: true } },
    },
  });
  if (found !== null) {
    await tx.inspection_request.update({ where: { inspection_request_id: found.inspection_request_id }, data: facts });
    const results = found.inspection_result;
    return {
      requestId: found.inspection_request_id, previous: results.find((row) => row.status_code !== RESULT_CANCELLED),
      round: (results[0]?.inspection_round ?? 0) + 1,
    };
  }
  const created = await tx.inspection_request.create({
    data: {
      ...facts, inspection_request_no: requestNo, inspection_type_code: OQC, target_type_code: LOT_TARGET, target_id: lot.lot_id,
      lot_id: lot.lot_id, item_id: lot.item_id, uom_id: lot.uom_id, status_code: 'REQUESTED', requested_at: now,
    },
    select: { inspection_request_id: true },
  });
  return { requestId: created.inspection_request_id, previous: undefined, round: 1 };
}

/** 측정치는 지금 쓰는 기준 버전의 항목이어야 한다 — 화면이 옛 기준을 띄운 채 저장하면 다른 기준으로 검사한 결과가 남는다. */
async function assertPlanItems(tx: Prisma.TransactionClient, planVersionId: bigint, measurements: LotOqcInspectionCreate['measurements']): Promise<void> {
  const ids = [...new Set((measurements ?? []).map((row) => BigInt(row.inspectionItemSpecId)))];
  if (ids.length === 0) return;
  const owned = await tx.inspection_item_spec.count({ where: { inspection_item_spec_id: { in: ids }, inspection_plan_version_id: planVersionId } });
  if (owned !== ids.length) throw one(field('measurements', ERROR_CODE.INVALID, '이 OQC 검사기준의 항목이 아닙니다.'));
}
