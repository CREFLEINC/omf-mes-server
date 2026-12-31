import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { type WriteTransaction, assertNotBlank, optional, resolveWorkerId } from '../../common/master';
import {
  LotHoldService,
  LotRegistryService,
  LotLifecycleService,
  LotQualityStatusService,
  lotsFreeOfOpenHolds,
  Tx,
  WORK_ORDER_LOT_SOURCE,
} from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { assertNotFinalized } from '../work-order/final-close-guard';
import { assertReworkResultQty, keepsReworkSourceLot } from '../work-order/rework-source-lot';
import { isTrackingSystemWorkOrder } from '../work-order/tracking-work-order';
import { workOrderProgressWithin } from '../work-order/work-order-progress-load';
import { assertVersion, lockWorkOrder } from '../work-order/work-order-write.service';
import { AutoDeduction, syncInProcessAutoDeduction } from './in-process-auto-deduction';
import { InProcessOutput, postInProcessStock } from './in-process-stock';
import { assertWithinLotSize } from './lot-size-limit';
import { openResultLot } from './new-result-lot';
import { assertOqcAcceptsResult, lotsNotHeldByOqc } from './oqc-lot-guard';
import {
  ProductionResultCreate,
  ResultLotAllocation,
  assertAllocations,
  assertNewLot,
  assertNotClosed,
  assertQtyScale,
  assertResultAccepted,
  assertResultTime,
  assertSlots,
  assertWorkOrderUom,
  resultQuantities,
  VOIDED,
} from './production-result-rules';
import { ProductionResultView, RecordedResultView, SplitResultView, loadLotAllocations, productionResultView } from './production-result-view';
import { usableLots } from './result-correct-lots';
import { assertDefectCodes, loadDefects, resolveDefectQty, writeDefects } from './result-defect';
import { ReworkDefect, ReworkSplitView, splitReworkDefect, unrepairedQty } from './rework-defect-split';
import { allocateBySession, loadAllocations } from './worker-allocation';

/** 채번 문서 유형 — `app.numbering_rule` 에 `PR-{YYMMDD}-{SEQ4}` 가 등재돼 있다. */
export const NUMBERING_DOCUMENT = 'PRODUCTION_RESULT';
/**
 * 계약 `LotLifecycleHistoryEvent.sourceDocumentTypeCode` enum 의 L1 값. 채번 유형과 문자열은
 * 같아도 **축이 다르다** — 묶으면 R-2(공용 상수를 써서 L2 에 틀린 값이 실린 자리)를 되풀이한다.
 */
const LOT_SOURCE_DOCUMENT = 'PRODUCTION_RESULT';
/** L1 대기→활성 — `transitions.ts:112` 에 이미 등록돼 있다. 부르기만 한다. */
const RECORD_ACTION = 'production-result-recorded';
/**
 * 태어나는 상태값. `PRODUCTION_RESULT_STATUS` 는 폐기 그룹(`x-no-code-key`)이라 값 목록이 없어
 * **이미 데이터에 있는 값**을 든다. ⛔ 이 값으로 «아무것도 거르지 않는다»(§2-3).
 */
export const RESULT_STATUS = 'CONFIRMED';
const PQC = 'PQC';
const RELEASED = 'RELEASED';
const CANCELLED = 'CANCELLED';
/** PQC 생략(배포가 생략 허용 기준으로 만든 의뢰 · #119). */
const SKIPPED = 'SKIPPED';
const ACCEPTED = 'ACCEPTED';

/** 본문 밖에서 오는 것. `version`(If-Match)은 **선택** — 없으면 대조를 건너뛴다(§4-6 · C-9). */
export interface ProductionResultContext {
  workerNo: string | undefined;
  idempotencyKey: string;
  version: number | undefined;
  appUserId: number | undefined;
}

/**
 * 서버 호출(추적 시스템 연동)의 실적 — 양품만, W/O 의 생산 LOT 하나에 전부 배분한다. 번호·작업자·멱등 키는 호출자가 준다.
 * 불량·작업 세션·설비는 없다.
 */
export interface ServerResult {
  workOrderId: number;
  goodQty: number;
  uomId: number;
  lotId: bigint;
  occurredAt: Date;
  resultSourceCode: string;
  workerId: bigint;
  idempotencyKey: string;
  productionResultNo: string;
}

/** 실적이 배분한 슬롯을 살리는 데 필요한 것 — 등록과 정정이 같이 쓴다. */
export interface LotActivation {
  workOrderId: number;
  lotIds: bigint[];
  productionResultId: bigint;
  occurredAt: Date;
  appUserId: number | undefined;
  /** 계정이 없을 때(단말·연동) 이력의 주체. */
  workerId: bigint;
}

interface PreparedResult {
  body: ProductionResultCreate;
  context: ProductionResultContext;
  workerId: bigint;
  quantities: Record<string, number>;
  allocations: readonly ResultLotAllocation[];
  occurredAt: Date;
  productionResultNo: string;
  /** 불량 유형이 있을 때만 정해진다 — 발생·검출 공정(W/O 공정). */
  defectProcessId: bigint | null;
  /** 원래 LOT 을 쓰는 재작업에서 못 고친 수량이 있을 때만 받아 둔다. */
  nonconformanceNo: string | null;
}

/**
 * 생산 실적 등록 + LOT 배분 + L1(I-7 PR ②). 순서는 §4-1 그대로다. ⛔ 진행률을 `work_order` 에 적지 않으며(실적을 «세어» 낸다)
 * ⛔ ETag 를 안 낸다(계약 미선언). `work_order` 는 작업 시작 없이 올린 첫 실적만 고친다(`startWorkOrderWithin`).
 * 원장은 재공 위치가 있는 W/O 만 지난다 — 배분한 양품이 재공 재고가 된다(`in-process-stock.ts`). 그 밖의 W/O 는 원장을 지나지 않는다.
 */
@Injectable()
export class ProductionResultService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly lots: LotLifecycleService,
    private readonly qualities: LotQualityStatusService,
    private readonly holds: LotHoldService,
    private readonly posting: InventoryPostingService,
    private readonly documentState: DocumentStateService,
    private readonly registry: LotRegistryService,
  ) {}

  async create(
    body: ProductionResultCreate, context: ProductionResultContext,
    transact: WriteTransaction<RecordedResultView> = (work, options) => this.prisma.$transaction(work, options),
  ): Promise<RecordedResultView> {
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    const quantities = resultQuantities({ ...body, defectQty: resolveDefectQty(body) });
    const allocations = body.lotAllocations ?? [];
    assertAllocations(allocations, quantities.good_qty);
    assertNewLot(body.newLot, body.lotAllocations !== undefined, quantities.good_qty);
    // 지연 사유는 그룹 값이 **0건**이라 대조를 걸지 않는다 — 걸면 모든 값이 400 이 된다(I-6 §9-1 #2).
    const late = body.lateEntryReasonCode;
    if (late !== undefined) assertNotBlank([['lateEntryReasonCode', late]]);
    await this.assertReferences(body);
    await assertQtyScale(this.prisma, BigInt(body.uomId), body);
    const defectProcessId = await assertDefectCodes(this.prisma, body.workOrderId, body.defects ?? []);
    const occurredAt = new Date(body.occurredAt);
    await assertResultTime(this.prisma, body, occurredAt);
    // ⛔ 채번은 `$transaction` 을 «열기 전»이다 — 안에서 부르면 커넥션을 둘 쥐고 풀이 마르면
    //    `P2024` 로 죽는다. 결번은 허용한다(I-2 R-2).
    // ⭐ `plantId`=`null`(실적에도 W/O 에도 공장 축이 없다 · `purchase-order.service.ts:288`) ·
    //    기간은 `occurredAt` 의 UTC 날짜(서버가 「오늘」로 다시 잡으면 재전송이 하루 뒤 번호를 받는다).
    const period = occurredAt.toISOString().slice(0, 10);
    const productionResultNo = await this.numbering.next(NUMBERING_DOCUMENT, null, period);
    const nonconformanceNo = await this.reworkNonconformanceNo(BigInt(body.workOrderId), quantities, period);
    const prepared: PreparedResult = {
      body,
      context,
      workerId,
      quantities,
      allocations,
      occurredAt,
      productionResultNo,
      defectProcessId,
      nonconformanceNo,
    };
    return transact(async (tx) => {
      const recorded = await this.commit(tx, prepared);
      await this.startWorkOrderWithin(tx, BigInt(body.workOrderId), context.appUserId);
      return { ...recorded, workOrderProgress: await workOrderProgressWithin(tx, BigInt(body.workOrderId)) };
    });
  }

  /**
   * 작업 시작 없이 올린 첫 실적이 배포 W/O 를 진행 중으로 옮긴다(사용자 결정 2026-12-20) — 배포 상태로는 마감도 최종 마감도 못 한다.
   * 추적 시스템 연동 W/O 는 배포 상태에서 마감하므로 그대로 둔다. W/O 는 `commit` 이 이미 잠갔다.
   */
  private async startWorkOrderWithin(tx: Tx, workOrderId: bigint, appUserId: number | undefined): Promise<void> {
    const { status_code: status } = await tx.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, select: { status_code: true } });
    if (status !== RELEASED || (await isTrackingSystemWorkOrder(tx, workOrderId))) return;
    const { to } = this.documentState.assertTransition(
      'production.work_order.status_code', 'work-order-first-result', status, HttpStatus.BAD_REQUEST,
    );
    await tx.work_order.update({
      where: { work_order_id: workOrderId }, data: { status_code: to, version_no: { increment: 1 }, updated_by: appUserId ?? null },
    });
  }

  /**
   * 호출자의 트랜잭션 안에서 쓴다 — 채번은 호출자가 트랜잭션을 열기 «전»에 `NUMBERING_DOCUMENT` 로 한다.
   * 계정이 없으므로 LOT 을 정상으로 올리는 이력의 주체는 `workerId` 다.
   */
  async recordWithin(tx: Tx, input: ServerResult): Promise<ProductionResultView> {
    const allocations = [{ lotId: Number(input.lotId), allocatedQty: input.goodQty }];
    const body: ProductionResultCreate = {
      workOrderId: input.workOrderId,
      goodQty: input.goodQty,
      uomId: input.uomId,
      resultSourceCode: input.resultSourceCode,
      occurredAt: input.occurredAt.toISOString(),
      lotAllocations: allocations,
    };
    const quantities = resultQuantities(body);
    assertAllocations(allocations, quantities.good_qty);
    return this.commit(tx, {
      body,
      context: { workerNo: undefined, idempotencyKey: input.idempotencyKey, version: undefined, appUserId: undefined },
      workerId: input.workerId,
      quantities,
      allocations,
      occurredAt: input.occurredAt,
      productionResultNo: input.productionResultNo,
      defectProcessId: null,
      nonconformanceNo: null,
    });
  }

  private async commit(tx: Tx, prepared: PreparedResult): Promise<SplitResultView> {
    const { body, context, occurredAt } = prepared;
    const locked = await lockWorkOrder(tx, body.workOrderId);
    // ⭐ 버전 대조가 상태 게이트보다 «먼저»다(형제 `:release`·`:close` 선례).
    assertVersion(locked, context.version);
    assertResultAccepted(locked.status_code);
    // 최종 마감된 W/O 는 그 문구가 먼저다(피처 017 FR-012) — 최종 마감 전이라도 마감된 W/O 는 받지 않는다.
    await assertNotFinalized(tx, BigInt(body.workOrderId), 'RESULT');
    assertNotClosed(locked.status_code);
    await assertWorkOrderUom(tx, body.workOrderId, body.uomId);
    const keepsSourceLot = await keepsReworkSourceLot(tx, BigInt(body.workOrderId));
    if (keepsSourceLot) {
      if (prepared.allocations.length > 0) throw one(field('lotAllocations', ERROR_CODE.INVALID, REWORK_KEEPS_LOT));
      await assertReworkResultQty(tx, { workOrderId: BigInt(body.workOrderId), uomId: BigInt(body.uomId), quantities: prepared.quantities });
    }
    const allocations = keepsSourceLot && body.newLot !== true ? [] : await this.allocationsOf(tx, prepared);
    assertSlots(allocations, await usableLots(tx, BigInt(body.workOrderId), allocations.map((allocation) => BigInt(allocation.lotId))));
    await assertOqcAcceptsResult(tx, BigInt(body.workOrderId), allocations.map((allocation) => BigInt(allocation.lotId)));
    const added = allocations.map((allocation) => ({ lotId: BigInt(allocation.lotId), qty: new Prisma.Decimal(allocation.allocatedQty) }));
    await assertWithinLotSize(tx, body.newLot === true ? 'goodQty' : 'lotAllocations', added);
    // ⑥ 이 W/O 를 `FOR UPDATE` 로 잠근 뒤라 경합이 없다 — `uq_production_result_seq` 를 손으로 채운다.
    const max = await tx.production_result.aggregate({
      where: { work_order_id: BigInt(body.workOrderId) },
      _max: { result_sequence: true },
    });
    const row = await this.insertHeader(tx, prepared, (max._max.result_sequence ?? 0) + 1);
    if (allocations.length > 0) {
      await tx.production_result_lot_allocation.createMany({
        data: allocations.map((allocation) => ({
          production_result_id: row.production_result_id,
          lot_id: BigInt(allocation.lotId),
          allocated_qty: allocation.allocatedQty,
          uom_id: BigInt(body.uomId),
          created_by: context.appUserId,
        })),
      });
    }
    await this.activateLotsWithin(tx, {
      workOrderId: body.workOrderId,
      lotIds: allocations.map((allocation) => BigInt(allocation.lotId)),
      productionResultId: row.production_result_id,
      occurredAt,
      appUserId: context.appUserId,
      workerId: prepared.workerId,
    });
    await this.postInProcessWithin(tx, {
      workOrderId: body.workOrderId,
      productionResultId: row.production_result_id,
      productionResultNo: prepared.productionResultNo,
      changes: added,
      uomId: BigInt(body.uomId),
      occurredAt,
      businessDate: body.businessDate,
      appUserId: context.appUserId,
    });
    await this.syncAutoDeductionWithin(tx, {
      workOrderId: body.workOrderId, productionResultId: row.production_result_id, productionResultNo: prepared.productionResultNo,
      occurredAt, businessDate: body.businessDate, workerId: prepared.workerId, appUserId: context.appUserId,
    });
    await allocateBySession(tx, row, context.appUserId);
    await writeDefects(tx, row, body.defects ?? [], prepared.defectProcessId, context.appUserId);
    const reworkSplit = await this.splitReworkDefectWithin(tx, prepared.quantities, {
      workOrderId: row.work_order_id, productionResultId: row.production_result_id, productionResultNo: prepared.productionResultNo,
      nonconformanceNo: prepared.nonconformanceNo, occurredAt, businessDate: body.businessDate,
      workerId: prepared.workerId, appUserId: context.appUserId,
    });
    const ids = [row.production_result_id];
    const workers = await loadAllocations(tx, ids);
    const defects = await loadDefects(tx, ids);
    const lots = await loadLotAllocations(tx, ids);
    const view = productionResultView(
      row, workers.get(row.production_result_id) ?? [], defects.get(row.production_result_id) ?? [], lots.get(row.production_result_id) ?? [],
    );
    return { ...view, reworkSplit };
  }

  /** 못 고친 수량을 나눌 실적이면 부적합 번호를 트랜잭션 «밖»에서 받는다. 아니면 null(번호를 태우지 않는다). */
  async reworkNonconformanceNo(workOrderId: bigint, quantities: Record<string, number>, period: string): Promise<string | null> {
    if (unrepairedQty(quantities).isZero() || !(await keepsReworkSourceLot(this.prisma, workOrderId))) return null;
    return this.numbering.next('NONCONFORMANCE', null, period);
  }

  /** 등록·정정이 같이 쓴다 — 부적합 번호를 받은 실적만 나눈다. */
  async splitReworkDefectWithin(
    tx: Tx, quantities: Record<string, number>, defect: Omit<ReworkDefect, 'qty' | 'nonconformanceNo'> & { nonconformanceNo: string | null },
  ): Promise<ReworkSplitView | null> {
    const { nonconformanceNo } = defect;
    if (nonconformanceNo === null) return null;
    return splitReworkDefect(tx, { posting: this.posting, qualities: this.qualities }, { ...defect, nonconformanceNo, qty: unrepairedQty(quantities) });
  }

  /**
   * 실적이 배분한 슬롯을 L1(대기 → 활성)로 옮기고 검사대기 → 정상으로 올린다. 실적 등록과, 배분 없던 실적에 LOT 을 처음 고른
   * 정정이 같은 처리를 쓴다. 호출자의 트랜잭션 안에서 쓴다.
   */
  async activateLotsWithin(tx: Tx, input: LotActivation): Promise<void> {
    // L1 — 배분한 슬롯«만». 이미 `ACTIVE` 인 슬롯은 코어가 건너뛰어 이력이 두 번 안 찍히고,
    // 0건이면 빈 집합으로 그냥 부른다(§3-1).
    await this.lots.moveWithin(tx, {
      lotIds: input.lotIds,
      action: RECORD_ACTION,
      sourceDocumentTypeCode: LOT_SOURCE_DOCUMENT,
      sourceDocumentId: input.productionResultId,
      // 전이 시각은 단말이 보낸 «사건» 시각 — 수신 시각을 쓰면 재전송이 하루 뒤 이력을 찍는다.
      changedAt: input.occurredAt,
    });
    // ⛔ 투입 자재 LOT → 생산 LOT 계보를 여기서 만들지 않는다 — 최종 마감 때 한 번에 만든다(피처 017 FR-004 · R-5).
    //    투입·실적이 서로 다른 단말에서 어떤 순서로 와도 결과가 같아야 한다(FR-001·002).
    await this.releaseUninspectedLots(tx, input);
  }

  /** 양품을 담을 새 LOT — 등록과, 양품이 없던 실적에 양품을 넣는 정정이 같이 쓴다. */
  openLotWithin(tx: Tx, input: Parameters<typeof openResultLot>[2]): Promise<bigint> {
    return openResultLot(tx, this.registry, input);
  }

  /** 바뀐 LOT 배분만큼 재공 재고를 맞춘다 — 등록은 배분 전량, 정정은 차이다. 호출자의 트랜잭션 안에서 쓴다. */
  postInProcessWithin(tx: Tx, output: InProcessOutput): Promise<void> {
    return postInProcessStock(tx, this.posting, output);
  }

  /** 투입 스캔을 쓰지 않는 공정의 W/O 는 실적 합에 맞춰 재공의 BOM 자재를 뺀다 — 등록·정정 뒤에 부른다. */
  syncAutoDeductionWithin(tx: Tx, input: AutoDeduction): Promise<void> {
    return syncInProcessAutoDeduction(tx, this.posting, input);
  }

  /**
   * 배분한 생산LOT 을 검사대기 → 정상으로 올린다(omf-all-around#105). PQC 의뢰가 없는 W/O 는
   * 검사를 하지 않으므로 실적이 곧 정상이고(C21), 이미 PQC 합격 확정이 난 W/O 는 그 판정을 따른다(C4).
   * PQC 가 열려 있거나 불합격·보류면 그대로 둔다 — 확정이 옮긴다.
   * PQC 기준이 생략 허용이라 의뢰가 생략(SKIPPED)뿐인 W/O 는 C26 이다(omf-all-around#119 · 장부 P-82).
   * ⚠ 이력 원천: C4 는 그 합격 검사 결과를 가리키고, C21 은 비운다 — 계약의 원천 유형 enum 에
   *   생산 실적이 없다(값을 늘리지 않는다 · 유형·id 는 함께 비는 것이 허용된다).
   */
  private async releaseUninspectedLots(tx: Tx, input: LotActivation): Promise<void> {
    if (input.lotIds.length === 0) return;
    // 앞 W/O 의 LOT 을 이어 채우면 그 W/O 의 PQC 도 끝나 있어야 한다 — 앞 교대가 만든 몫이 검사 없이 정상이 되지 않게.
    const lots = await tx.lot.findMany({ where: { lot_id: { in: input.lotIds } }, select: { lot_id: true, source_id: true } });
    for (const sourceId of new Set(lots.map((lot) => lot.source_id))) {
      const lotIds = lots.filter((lot) => lot.source_id === sourceId).map((lot) => lot.lot_id);
      await this.releaseLotsOf(tx, { ...input, lotIds }, [...new Set([BigInt(input.workOrderId), sourceId])]);
    }
  }

  private async releaseLotsOf(tx: Tx, input: LotActivation, workOrderIds: bigint[]): Promise<void> {
    const requests = await tx.inspection_request.findMany({
      where: { work_order_id: { in: workOrderIds }, inspection_type_code: PQC, status_code: { not: CANCELLED } },
      select: {
        status_code: true,
        inspection_result: {
          where: { status_code: RESULT_STATUS },
          orderBy: { inspection_round: 'desc' },
          take: 1,
          select: { inspection_result_id: true, overall_judgment_code: true },
        },
      },
    });
    // PQC 기준이 생략 허용이라 배포가 생략(SKIPPED)으로 만든 의뢰는 검사가 아니다 — 그것만 있으면 C26 으로 정상이다(#119 · P-82).
    const pqc = requests.filter((request) => request.status_code !== SKIPPED);
    const skippedOnly = pqc.length === 0 && requests.length > 0;
    // 허용 수를 넘은 합격도 사유를 받고 확정한 합격이다 — 확정과 같이 정상으로 올린다(omf-all-around#533).
    const accepted = pqc.every((request) => request.inspection_result[0]?.overall_judgment_code === ACCEPTED);
    if (pqc.length > 0 && !accepted) return;
    const source =
      pqc.length === 0
        ? {}
        : { sourceDocumentTypeCode: 'INSPECTION_RESULT', sourceDocumentId: pqc[0].inspection_result[0].inspection_result_id };
    const actor =
      input.appUserId !== undefined
        ? { changedBy: BigInt(input.appUserId) }
        : { changedWorkerId: input.workerId };
    // 다른 열린 보류(의심자재 등)가 있는 LOT 은 올리지 않는다 — IQC 확정과 같은 규율(#105 리뷰).
    const free = await lotsNotHeldByOqc(tx, await lotsFreeOfOpenHolds(tx, this.holds, input.lotIds));
    await this.qualities.moveWithin(
      tx,
      free,
      pqc.length > 0 ? 'inspection-accepted' : skippedOnly ? 'pqc-skipped' : 'inspection-not-required',
      { ...actor, changedAt: input.occurredAt, ...source },
    );
  }

  private async insertHeader(tx: Tx, prepared: PreparedResult, resultSequence: number) {
    const { body, context } = prepared;
    // 그때 금형의 사용 캐비티를 남긴다 — 금형을 고쳐 값을 되돌려도 지난 OEE 가 바뀌지 않게(사용자 2026-12-02).
    const mold = body.moldId == null
      ? null
      : await tx.mold.findUnique({ where: { mold_id: BigInt(body.moldId) }, select: { cavity_count: true, active_cavity_count: true } });
    return tx.production_result.create({
      data: {
        production_result_no: prepared.productionResultNo,
        work_order_id: BigInt(body.workOrderId),
        result_sequence: resultSequence,
        ...prepared.quantities,
        uom_id: BigInt(body.uomId),
        result_source_code: body.resultSourceCode,
        occurred_at: prepared.occurredAt,
        // `recorded_at` 은 DB 기본값(`clock_timestamp()`)에 맡긴다 — 서버 수신 시각이다.
        ...optional('late_entry_reason_code', body.lateEntryReasonCode),
        // 귀속(`worker_id`)은 헤더가, 주체(`created_by`)는 세션이 준다 — 두 칸이 다르다(§4-3).
        worker_id: prepared.workerId,
        ...ref('equipment_id', body.equipmentId),
        ...ref('mold_id', body.moldId),
        ...(mold === null ? {} : { mold_active_cavity_count: mold.active_cavity_count ?? mold.cavity_count }),
        ...ref('work_session_id', body.workSessionId),
        // `shift_id`·`terminal_id` 는 비운다 — 검증은 `src/auth/terminal-token.ts` 가 지지만 실적은 안 읽는다(D1).
        status_code: RESULT_STATUS,
        // 헤더 값 «그대로» — 멱등 기록이 만료된 뒤의 재전송을 이 UNIQUE 가 둘째 그물로 막는다(§4-4).
        idempotency_key: context.idempotencyKey,
        ...optional('remarks', body.remarks),
        created_by: context.appUserId,
      },
    });
  }

  /**
   * LOT 을 고르지 않은 양품은 생산 LOT 이 하나면 그 LOT 에 모두 담는다(사용자 결정 2026-12-20) — 아무 LOT 에도 담지 않으면 마감이 그 LOT 을
   * 폐번해 양품을 입고할 길이 없다. 여럿이면 고르게 하고, 하나도 없으면 받지 않는다(사용자 결정 2026-12-29). 일부만 담은 배분은 고치지 않는다.
   */
  private async allocationsOf(tx: Tx, prepared: PreparedResult): Promise<readonly ResultLotAllocation[]> {
    const { body, allocations, quantities } = prepared;
    if (body.newLot === true) {
      const lotId = await this.openLotWithin(tx, { workOrderId: BigInt(body.workOrderId), occurredAt: prepared.occurredAt, appUserId: prepared.context.appUserId });
      return [{ lotId: Number(lotId), allocatedQty: quantities.good_qty }];
    }
    if (allocations.length > 0 || quantities.good_qty === 0) return allocations;
    const lots = await tx.lot.findMany({
      where: {
        source_type_code: WORK_ORDER_LOT_SOURCE, source_id: BigInt(body.workOrderId),
        OR: [{ lifecycle_status_code: null }, { lifecycle_status_code: { not: VOIDED } }],
      },
      select: { lot_id: true }, take: 2,
    });
    if (lots.length === 0) throw one(field('lotAllocations', ERROR_CODE.REQUIRED, '양품을 담을 LOT 이 없습니다. 현재 LOT 을 다시 불러온 뒤 저장해 주세요.'));
    if (lots.length > 1) throw one(field('lotAllocations', ERROR_CODE.REQUIRED, '양품을 담을 생산 LOT 을 골라 주세요.'));
    return [{ lotId: Number(lots[0].lot_id), allocatedQty: quantities.good_qty }];
  }

  /** FK 존재 검증 — 없으면 400 `INVALID` 다. `P2003` 으로 흘리면 어느 칸인지 못 짚는다. */
  private async assertReferences(body: ProductionResultCreate): Promise<void> {
    const checks: [string, number | undefined, (id: bigint) => Promise<number>][] = [
      ['uomId', body.uomId, (id) => this.prisma.uom.count({ where: { uom_id: id } })],
      ['equipmentId', body.equipmentId, (id) => this.prisma.equipment.count({ where: { equipment_id: id } })],
      ['moldId', body.moldId, (id) => this.prisma.mold.count({ where: { mold_id: id } })],
      ['workSessionId', body.workSessionId, (id) => this.prisma.work_session.count({ where: { work_session_id: id } })],
    ];
    for (const [name, value, count] of checks) {
      if (value === undefined) continue;
      if ((await count(BigInt(value))) === 0) throw one(field(name, ERROR_CODE.INVALID, '없는 참조입니다.'));
    }
    // 세션은 참여자 배분·설비 귀속의 근거라 그 W/O 의 세션이어야 한다 — 다른 W/O 세션이면 배분이 엉뚱한 작업에 붙는다(장부 P-114).
    if (body.workSessionId !== undefined && (await this.prisma.work_session.count({
      where: { work_session_id: BigInt(body.workSessionId), work_order_id: BigInt(body.workOrderId) },
    })) === 0) {
      throw one(field('workSessionId', ERROR_CODE.INVALID, OTHER_WORK_ORDER_SESSION));
    }
  }
}

const REWORK_KEEPS_LOT = '재작업 실적은 원래 LOT 에 그대로 기록합니다 — 생산 LOT 을 고르지 않습니다.';
const OTHER_WORK_ORDER_SESSION = '이 작업 세션은 이 W/O 의 세션이 아닙니다 — 실적 화면에서 W/O 를 다시 고른 뒤 다시 등록하세요.';

/** 선택 FK — 본문의 `int64` 를 옮기되 없으면 칸 자체를 안 넣는다. */
function ref(column: string, value: number | undefined): Record<string, unknown> {
  return optional(column, value === undefined ? undefined : BigInt(value));
}
