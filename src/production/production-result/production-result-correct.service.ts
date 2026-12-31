import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, production_result } from '@prisma/client';

import { type TerminalWorkerAuditActor, recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { WriteTransaction, assertCodeValues, assertNotBlank, optional, resolveWorkerId } from '../../common/master';
import { Tx } from '../../core/lot';
import { NumberingService } from '../../core/numbering';
import { siteToday } from '../../planning/routing/routing.service';
import { PrismaService } from '../../prisma/prisma.service';
import { assertNotFinalized } from '../work-order/final-close-guard';
import { assertReworkResultQty, keepsReworkSourceLot } from '../work-order/rework-source-lot';
import { CANCELLED_RESULT_MESSAGE, isCancelledResult } from '../work-order/work-order-progress';
import { workOrderProgressWithin } from '../work-order/work-order-progress-load';
import { lockWorkOrder } from '../work-order/work-order-write.service';
import { assertWithinLotSize } from './lot-size-limit';
import { assertNewLot, assertQtyScale, resultQuantities } from './production-result-rules';
import { NUMBERING_DOCUMENT, ProductionResultService, RESULT_STATUS } from './production-result.service';
import { RecordedResultView, SplitResultView, loadLotAllocations, productionResultView } from './production-result-view';
import { ResultDefectInput, assertDefectCodes, copyDefects, loadDefects, resolveDefectQty, writeDefects } from './result-defect';
import { assertOqcAcceptsCorrection } from './oqc-lot-guard';
import { ChosenLot, assertNoLotHistory, lockLots, planAllocations, rejudgeCompletedLots } from './result-correct-lots';
import { assertReworkCorrectable } from './rework-defect-split';
import { allocateLikeOriginal, loadAllocations } from './worker-allocation';

/** 정정 사유 — 서버가 대조하고 OTHER 에만 자유 입력(`note`)을 강제한다. */
const CORRECT_REASON_GROUP = 'PRODUCTION_RESULT_CORRECT_REASON';
const OTHER_REASON = 'OTHER';
/** POP 마감(`:close`)이 ERP 생산입고를 송신 대기열에 쌓는다 — 그 뒤 정정분을 보내는 규격이 없어 마감 전까지만 정정한다. */
export const CLOSED_CORRECT_MESSAGE = '이 작업지시는 마감되어 수량을 정정할 수 없습니다. ERP 생산입고가 이미 송신 대기 중입니다.';

/** required 1. 다섯 수량은 «정정 후 값»이고, 안 준 칸은 원본을 승계한다(§5-3). */
export interface ProductionResultCorrect {
  reasonCode: string;
  note?: string;
  goodQty?: number;
  defectQty?: number;
  holdQty?: number;
  scrapQty?: number;
  reworkQty?: number;
  defects?: ResultDefectInput[];
  /** 배분 없던 실적(양품 0 원본)에 양품을 넣을 때만 — 정정 양품 전량을 받을 이 W/O 의 생산 LOT. */
  lotId?: number;
  /** 같은 자리에서 `lotId` 대신 — 서버가 LOT 을 새로 만들어 담는다. */
  newLot?: boolean;
}

/** 실적 취소(사용자 결정 2026-12-21) — 사유만 받는다. 사유 코드와 OTHER 의 자유 입력 규칙은 정정과 같다. */
export interface ProductionResultCancel {
  reasonCode: string;
  note?: string;
}

const CANCELLED_QUANTITIES = { good_qty: 0, defect_qty: 0, hold_qty: 0, scrap_qty: 0, rework_qty: 0 };

/** 본문 밖에서 오는 것. 정정한 사람은 POP 작업자(`X-Worker-No`)이고 단말이면 단말 감사에 남는다. */
export interface CorrectContext {
  workerNo: string | undefined;
  idempotencyKey: string;
  appUserId: number | undefined;
  terminalAudit?: Omit<TerminalWorkerAuditActor, 'workerId'>;
}

/**
 * POP 실적 정정 — W/O 마감(`:close`) 전까지만, 승인 없이 사유를 받아 기록한다. 원본을 고치지 않고 «새 행»을 덧붙인다(G-18).
 *
 * ⛔ 원본을 UPDATE 하지 않는다 — 잠글 것이 없어 If-Match 도 ETag 도 없다.
 * ⭐ 정정본은 늘 LOT 배분 행을 새로 쓴다(사유만·불량만 정정도) — 원본이 배분한 LOT 에 같은 비율로 정정 양품을 나눈다.
 *    LOT 수량은 «현재 배분»(`core/lot/result-allocation.ts`)만 세므로 원본 배분이 두 번 세지지 않는다.
 *    수량이 바뀌는 LOT 에 입고·포장·출하·제품 분리·다음 공정 투입 이력이 있으면 거절한다.
 * ⛔ L1(`moveWithin`)을 부르지 않는다 — 원본이 이미 그 슬롯을 활성으로 옮겼다.
 */
@Injectable()
export class ProductionResultCorrectService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly results: ProductionResultService,
  ) {}

  correct(
    productionResultId: number, body: ProductionResultCorrect, context: CorrectContext,
    transact: WriteTransaction<RecordedResultView> = (work, options) => this.prisma.$transaction(work, options),
  ): Promise<RecordedResultView> {
    return this.append(productionResultId, body, context, false, transact);
  }

  /**
   * 실적 취소(사용자 결정 2026-12-21) — 다섯 수량이 모두 0 인 정정 행을 덧붙인다. 정정과 같은 길이라 LOT 배분·재공 재고·자동 차감이
   * 실적 전으로 돌아가고, 같은 막음(마감·최종 마감·이미 정정됨·LOT 이력·재작업 분리)을 탄다.
   */
  cancel(
    productionResultId: number, body: ProductionResultCancel, context: CorrectContext, transact: WriteTransaction<RecordedResultView>,
  ): Promise<RecordedResultView> {
    return this.append(productionResultId, { reasonCode: body.reasonCode, note: body.note }, context, true, transact);
  }

  private async append(
    productionResultId: number,
    body: ProductionResultCorrect,
    context: CorrectContext,
    cancelling: boolean,
    transact: WriteTransaction<RecordedResultView>,
  ): Promise<RecordedResultView> {
    assertNotBlank([['reasonCode', body.reasonCode]]);
    await assertCodeValues(this.prisma, [{ field: 'reasonCode', value: body.reasonCode, groupCode: CORRECT_REASON_GROUP }]);
    if (body.reasonCode === OTHER_REASON && (body.note ?? '').trim() === '') {
      throw one(field('note', ERROR_CODE.REQUIRED, '사유가 기타이면 정정 내용을 입력해 주세요.'));
    }
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    const original = await this.prisma.production_result.findUnique({
      where: { production_result_id: BigInt(productionResultId) },
    });
    if (original === null) throw new NotFoundException('없는 생산 실적입니다.');
    await assertQtyScale(this.prisma, original.uom_id, body);
    // ⛔ 채번은 `$transaction` 밖이다(I-2 R-2). 기간은 «원본» 사건 시각의 현장 날짜 — 오늘로 다시
    //    잡으면 같은 사건의 정정이 며칠 뒤 번호를 받는다.
    const period = siteToday(original.occurred_at);
    const productionResultNo = await this.numbering.next(NUMBERING_DOCUMENT, null, period);
    const workOrderId = Number(original.work_order_id);
    const defectQty = resolveDefectQty(body);
    const defectProcessId = await assertDefectCodes(this.prisma, workOrderId, body.defects ?? []);
    const quantities = cancelling ? CANCELLED_QUANTITIES : correctedQuantities(original, body, defectQty);
    assertNewLot(body.newLot, body.lotId !== undefined, quantities.good_qty);
    const nonconformanceNo = await this.results.reworkNonconformanceNo(original.work_order_id, quantities, period);
    return transact(async (tx) => ({
      ...(await this.commit(tx, {
        productionResultId, workOrderId, body, context, workerId, productionResultNo, quantities, defectProcessId, nonconformanceNo, cancelling,
      })),
      // 정정된 원본은 빠지고 정정본이 들어간 누계다(`ACTIVE_RESULT_WHERE`).
      workOrderProgress: await workOrderProgressWithin(tx, BigInt(workOrderId)),
    }));
  }

  private async commit(tx: Tx, prepared: PreparedCorrection): Promise<SplitResultView> {
    const { productionResultId, workOrderId, body, context } = prepared;
    // ⭐ 자물쇠 «순서»가 W/O → 실적이다 — 두 자물쇠를 반대로 쥐면 등록(PR ②)과 교착한다
    //    (I-4 R-1 「잠금 오름차순」의 이 도메인판).
    const locked = await lockWorkOrder(tx, workOrderId);
    // 최종 마감 뒤에는 매칭 재료(생산 수량)가 바뀌지 않는다 — 정정을 받지 않는다(피처 017 FR-012).
    await assertNotFinalized(tx, BigInt(workOrderId), 'CORRECT');
    if (locked.status_code === 'CLOSED') {
      throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: CLOSED_CORRECT_MESSAGE }]);
    }
    await lockResult(tx, productionResultId);
    const original = await tx.production_result.findUniqueOrThrow({
      where: { production_result_id: BigInt(productionResultId) },
    });
    // ⛔ 이미 정정된 행은 다시 정정하지 못한다 — 형제 정정본이 서면 잎 규칙(§5-3)이 «둘 다» 세어
    //    누계가 두 배가 된다. 체인(잎을 정정)은 그대로 허용한다(§5-4). 물리에 유일 제약이 없어
    //    자물쇠를 쥔 여기서 막는다(R-21 · 리뷰 #241).
    const corrected = await tx.production_result.count({
      where: { corrects_production_result_id: original.production_result_id },
    });
    if (corrected > 0) {
      throw badRequest(ERROR_CODE.STATE_LOCKED, '이미 정정된 실적입니다. 최신 정정본을 정정하십시오.');
    }
    if (isCancelledResult(original)) throw badRequest(ERROR_CODE.STATE_LOCKED, CANCELLED_RESULT_MESSAGE);

    const { quantities } = prepared;
    const keepsSourceLot = await keepsReworkSourceLot(tx, original.work_order_id);
    if (keepsSourceLot) {
      await assertReworkCorrectable(tx, original);
      await assertReworkResultQty(tx, {
        workOrderId: original.work_order_id, uomId: original.uom_id, quantities, replacingResultId: original.production_result_id,
      });
    }
    const plan = await planAllocations(
      tx,
      { productionResultId: original.production_result_id, workOrderId: original.work_order_id, uomId: original.uom_id, keepsSourceLot },
      { before: original.good_qty, after: new Prisma.Decimal(quantities.good_qty) },
      this.chosenLot(tx, prepared, original),
    );
    // 자물쇠 순서 W/O → 실적 → LOT — LOT 완료도 원천 W/O → LOT 순이다.
    await lockLots(tx, plan.changed);
    await assertNoLotHistory(tx, plan.changed);
    await assertOqcAcceptsCorrection(tx, plan.deltas);
    await assertWithinLotSize(tx, 'goodQty', plan.deltas);

    const max = await tx.production_result.aggregate({
      where: { work_order_id: original.work_order_id },
      _max: { result_sequence: true },
    });
    const row = await tx.production_result.create({
      data: {
        production_result_no: prepared.productionResultNo,
        corrects_production_result_id: original.production_result_id,
        ...quantities,
        // 사건 칸 열 — 정정은 «같은 사건»의 보정이라 바뀔 이유가 없다(§5-2). ⛔ `late_entry_reason_code`
        // 는 그 열이 아니다(원본의 지연 사유가 정정본의 사유가 되지 않는다).
        work_order_id: original.work_order_id,
        uom_id: original.uom_id,
        result_source_code: original.result_source_code,
        occurred_at: original.occurred_at,
        worker_id: original.worker_id,
        ...inherited('work_session_id', original.work_session_id),
        ...inherited('equipment_id', original.equipment_id),
        ...inherited('mold_id', original.mold_id),
        // 정정은 같은 사건이라 그때의 사용 캐비티를 잇는다 — 금형의 지금 값으로 다시 읽지 않는다.
        ...optional('mold_active_cavity_count', original.mold_active_cavity_count ?? undefined),
        ...inherited('shift_id', original.shift_id),
        ...inherited('terminal_id', original.terminal_id),
        result_sequence: (max._max.result_sequence ?? 0) + 1,
        status_code: RESULT_STATUS,
        correct_reason_code: body.reasonCode,
        // ⚠ 계약이 이름을 달리 적었다 — 본문 `note` 가 물리 `remarks` 다(§5-2 ⓖ).
        ...optional('remarks', body.note),
        idempotency_key: context.idempotencyKey,
        created_by: context.appUserId,
      },
    });
    if (plan.rows.length > 0) {
      await tx.production_result_lot_allocation.createMany({
        data: plan.rows.map((allocation) => ({
          production_result_id: row.production_result_id, lot_id: allocation.lotId, allocated_qty: allocation.qty,
          uom_id: allocation.uomId, created_by: context.appUserId,
        })),
      });
    }
    // 고른 LOT(배분 없던 실적의 첫 배분)은 실적 등록처럼 활성·정상으로 올린다 — 이미 활성인 슬롯은 코어가 건너뛴다.
    if (body.lotId !== undefined || body.newLot === true) {
      await this.results.activateLotsWithin(tx, {
        workOrderId, lotIds: plan.changed, productionResultId: row.production_result_id, occurredAt: original.occurred_at,
        appUserId: context.appUserId, workerId: prepared.workerId,
      });
    }
    // 재공 W/O 는 바뀐 만큼 재공 재고를 맞춘다 — 재공에서 이미 나간 LOT(투입·제품 입고)은 위 이력 검사가 막았다.
    await this.results.postInProcessWithin(tx, {
      workOrderId, productionResultId: row.production_result_id, productionResultNo: prepared.productionResultNo, changes: plan.deltas,
      uomId: original.uom_id, occurredAt: original.occurred_at, businessDate: undefined, correctsResultId: original.production_result_id,
      appUserId: context.appUserId,
    });
    await this.results.syncAutoDeductionWithin(tx, {
      workOrderId, productionResultId: row.production_result_id, productionResultNo: prepared.productionResultNo,
      occurredAt: original.occurred_at, businessDate: undefined, workerId: prepared.workerId, appUserId: context.appUserId,
    });
    await rejudgeCompletedLots(tx, plan.changed, context.appUserId);
    await allocateLikeOriginal(tx, row, original.production_result_id, context.appUserId);
    // 유형을 실으면 그것이 정정본의 내역이다. 안 실으면 불량수량이 같을 때만 원본 내역을 옮긴다 — 수량이 바뀌면
    // 옛 내역과 합이 어긋나 내역 없이 수량만 남긴다(관리웹 정정 화면이 유형을 받지 않는다 · 장부 P-95).
    const inputs = body.defects ?? [];
    if (inputs.length > 0) await writeDefects(tx, row, inputs, prepared.defectProcessId, context.appUserId);
    else if (row.defect_qty.equals(original.defect_qty)) await copyDefects(tx, row, original.production_result_id, context.appUserId);
    const reworkSplit = await this.results.splitReworkDefectWithin(tx, quantities, {
      workOrderId: original.work_order_id, productionResultId: row.production_result_id, productionResultNo: prepared.productionResultNo,
      nonconformanceNo: prepared.nonconformanceNo,
      occurredAt: original.occurred_at, businessDate: undefined, workerId: prepared.workerId, appUserId: context.appUserId,
    });
    await this.audit(tx, row.production_result_id, prepared);
    const ids = [row.production_result_id];
    const allocations = await loadAllocations(tx, ids);
    const defects = await loadDefects(tx, ids);
    const lots = await loadLotAllocations(tx, ids);
    const view = productionResultView(
      row, allocations.get(row.production_result_id) ?? [], defects.get(row.production_result_id) ?? [], lots.get(row.production_result_id) ?? [],
    );
    return { ...view, reworkSplit };
  }

  private chosenLot(tx: Tx, { body, context }: PreparedCorrection, original: production_result): ChosenLot | undefined {
    const { lotId } = body;
    if (lotId !== undefined) return { field: 'lotId', lotId: () => Promise.resolve(BigInt(lotId)) };
    if (body.newLot !== true) return undefined;
    return { field: 'newLot', lotId: () => this.results.openLotWithin(tx, {
      workOrderId: original.work_order_id, occurredAt: original.occurred_at, appUserId: context.appUserId,
    }) };
  }

  /** 단말 정정은 누가·어느 단말에서 했는지 감사에 남는다 — 정정본의 `worker_id` 는 원본의 귀속 그대로다. */
  private async audit(tx: Tx, productionResultId: bigint, prepared: PreparedCorrection): Promise<void> {
    const audit = prepared.context.terminalAudit;
    if (audit === undefined) return;
    await recordTerminalWorkerAudit(tx, {
      actor: { ...audit, workerId: prepared.workerId },
      targetTypeCode: 'PRODUCTION_RESULT', targetId: productionResultId, eventTypeCode: prepared.cancelling ? 'CANCELLED' : 'CORRECTED',
    });
  }
}

interface PreparedCorrection {
  productionResultId: number;
  workOrderId: number;
  body: ProductionResultCorrect;
  context: CorrectContext;
  workerId: bigint;
  productionResultNo: string;
  /** 정정 후 다섯 수량 — 취소면 모두 0. */
  quantities: Record<string, number>;
  defectProcessId: bigint | null;
  /** 원래 LOT 을 쓰는 재작업의 정정에 못 고친 수량이 있을 때만. */
  nonconformanceNo: string | null;
  cancelling: boolean;
}

/** 정정 후 다섯 수량 — 안 준 칸은 원본을 잇는다. 원본은 고쳐지지 않으므로 트랜잭션 밖에서 읽어도 같다. */
function correctedQuantities(
  original: Pick<production_result, 'good_qty' | 'defect_qty' | 'hold_qty' | 'scrap_qty' | 'rework_qty'>,
  body: ProductionResultCorrect, defectQty: number | undefined,
): Record<string, number> {
  return resultQuantities({
    goodQty: body.goodQty ?? original.good_qty.toNumber(),
    defectQty: defectQty ?? original.defect_qty.toNumber(),
    holdQty: body.holdQty ?? original.hold_qty.toNumber(),
    scrapQty: body.scrapQty ?? original.scrap_qty.toNumber(),
    reworkQty: body.reworkQty ?? original.rework_qty.toNumber(),
  });
}

function badRequest(code: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code, message }]);
}

/** 사건 칸 승계 — 원본이 비운 칸은 정정본도 비운다(널을 명시로 넣지 않는다). */
function inherited(column: string, value: bigint | null): Record<string, unknown> {
  return optional(column, value ?? undefined);
}

/** 대상 행 잠금. 밖에서 존재를 이미 봤으므로 사라진 경우만 404 로 되돌린다. */
async function lockResult(tx: Tx, productionResultId: number): Promise<void> {
  const rows = await tx.$queryRaw<{ production_result_id: bigint }[]>`
    SELECT production_result_id
      FROM production.production_result
     WHERE production_result_id = ${BigInt(productionResultId)}
       FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundException('없는 생산 실적입니다.');
}
