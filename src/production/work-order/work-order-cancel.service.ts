import { HttpStatus, Injectable } from '@nestjs/common';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { assertCodeValues, assertNotBlank } from '../../common/master';
import { DocumentStateService } from '../../core/document-state';
import { LotLifecycleService, Tx, WORK_ORDER_LOT_SOURCE } from '../../core/lot';
import { SettledPlan } from '../../core/material-issue/carryover-settle';
import { settleDemandRequests, settleWorkOrderRequests } from '../../core/material-issue/request-lifecycle';
import { PrismaService } from '../../prisma/prisma.service';
import { TransferPlanSettleService } from './close-adjustment/transfer-plan-settle.service';
import { hasLiveInputs, hasLivePurges, startedByResultOnly, workOrdersWithResults } from './live-inputs';
import { keepsReworkSourceLot } from './rework-source-lot';
import { cancelPqcRequests } from './work-order-pqc-request';
import { ReleaseMaterialRequest } from './release-material-request';
import { assertVersion, lockWorkOrder } from './work-order-write.service';

/** 계약 `WorkOrderCancel` — required 는 `reasonCode` 하나다. */
export interface WorkOrderCancel {
  reasonCode: string;
  /** ⛔ 받되 **버린다** — 담을 칸이 없고 `remarks` 에 덧붙이지도 않는다(§6-1 · 「알려둘 것」). */
  note?: string;
}

/** 취소가 커밋 «뒤»에 남기는 일 — `afterCancel` 에 넘긴다. */
export interface CancelledWorkOrder {
  workOrderId: bigint;
  /** 닫은 이관 예정 — 받는 W/O 가 창고에서 다시 집는다. */
  settled: SettledPlan[];
  /** 함께 취소한 자재창고 요청의 품목 — 그 요청에 기대던 다른 W/O 의 부족분을 다시 요청한다(#538). */
  itemIds: bigint[];
}

const STATUS_COLUMN = 'production.work_order.status_code';
const CANCEL_ACTION = 'work-order-cancel';
const CANCEL_REASON_GROUP = 'WORK_ORDER_CANCEL_REASON';
/** L3 의 `from` — ⌜선발행 슬롯 **전건**⌝(DR-007). 이미 `VOIDED` 인 것은 집합에서 빠진다. */
const PRE_ISSUED = ['WAITING', 'ACTIVE'];
const WORK_ORDER_DOCUMENT = 'WORK_ORDER';
/** 관리웹 취소가 막는 작업 시작 뒤 상태 — 전이 표는 추적 시스템 연동 취소 때문에 이 둘도 받는다. */
const STARTED = ['IN_PROGRESS', 'SUSPENDED'];

/**
 * W/O 취소 + 선발행 슬롯 전건 폐번. 마감과 «대상 집합이 다르다» — 마감은 실적 없는 슬롯만,
 * 취소는 전건이다(계약이 직접 대비해 적었다).
 * ⛔ `app.document_cancellation` 다형 표를 쓰지 않는다 — 그 표는 `CD-CANCELABLE-DOCUMENT-TYPE`
 *    3값(입하·입고·출고)으로 닫힌 축이고 W/O 는 그 목록에 없다(§6-1).
 * ⭐ 생산 창고 규칙의 출고 요청은 같은 트랜잭션에서 정리한다 — 진행 없음은 취소, 진행 있음은 미출고분을 닫는다
 *    (피처 003 FR-028 · 문의 038 결정을 바꿨다). 지금 방식 요청(출발 창고 없음)은 여전히 건드리지 않는다.
 * ⭐ 그 W/O 의 PQC 의뢰도 같은 트랜잭션에서 취소한다(결함 15) — 확정까지 끝난 의뢰는 남긴다.
 * ⛔ 아웃박스에 적재하지 않는다(마감만 ERP 로 나간다).
 */
@Injectable()
export class WorkOrderCancelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly documentState: DocumentStateService,
    private readonly lots: LotLifecycleService,
    private readonly plans: TransferPlanSettleService,
    private readonly materialRequests: ReleaseMaterialRequest,
  ) {}

  /** 돌려준 것은 멱등 트랜잭션까지 끝난 «뒤» `afterCancel` 에 넘긴다 — 재요청이 오래 걸려도 끝난 취소가 오류로 보이지 않게 한다. */
  async cancel(workOrderId: number, version: number, body: WorkOrderCancel, appUserId?: number): Promise<CancelledWorkOrder> {
    assertNotBlank([['reasonCode', body.reasonCode]]);
    await assertCodeValues(this.prisma, [
      { field: 'reasonCode', value: body.reasonCode, groupCode: CANCEL_REASON_GROUP },
    ]);
    return this.prisma.$transaction((tx) => this.commit(tx, workOrderId, version, body, appUserId, true));
  }

  /**
   * 호출자의 트랜잭션 안에서 취소한다 — 추적 시스템 연동(계정 없음 · `updated_by` 비움)과 편성 수정이 부른다.
   * 돌려준 것은 커밋 «뒤» `afterCancel` 에 넘긴다.
   */
  async cancelWithin(tx: Tx, workOrderId: number, body: WorkOrderCancel, appUserId?: number): Promise<CancelledWorkOrder> {
    await assertCodeValues(tx, [{ field: 'reasonCode', value: body.reasonCode, groupCode: CANCEL_REASON_GROUP }]);
    return this.commit(tx, workOrderId, undefined, body, appUserId, false);
  }

  /**
   * 커밋 «뒤»에 부른다 — 취소한 W/O 가 보내기로 했던 자재를 받는 W/O 가 창고에서 다시 집게 하고,
   * 함께 취소한 자재창고 요청에 기대던 W/O 의 부족분을 새로 요청한다(#538).
   */
  async afterCancel(cancelled: readonly CancelledWorkOrder[], appUserId: number | null): Promise<void> {
    await this.plans.repickReceivers(cancelled.flatMap((row) => row.settled), appUserId);
    await this.materialRequests.afterCancel(cancelled, appUserId);
  }

  private async commit(
    tx: Tx,
    workOrderId: number,
    version: number | undefined,
    body: WorkOrderCancel,
    appUserId: number | undefined,
    guarded: boolean,
  ): Promise<CancelledWorkOrder> {
    const locked = await lockWorkOrder(tx, workOrderId);
    assertVersion(locked, version);
    // ⛔ 400 이다 — `COMPLETED`·`CLOSED` 는 `from` 밖이라 여기서 `STATE_LOCKED` 로 걸린다.
    //    마감된 W/O 가 UPDATE 까지 가면 `trg_work_order_closed_immutable` 이 500 을 낸다.
    const transition = this.documentState.assertTransition(STATUS_COLUMN, CANCEL_ACTION, locked.status_code, HttpStatus.BAD_REQUEST);
    if (guarded) await assertNotStarted(tx, workOrderId, locked.status_code);

    const changedAt = new Date();
    await tx.work_order.update({
      where: { work_order_id: BigInt(workOrderId) },
      // 취소 시각 칸은 없다 — 「누가·언제」는 `updated_by`·`updated_at` 만 남는다(§6-1).
      data: {
        status_code: transition.to,
        cancellation_reason_code: body.reasonCode,
        updated_by: appUserId ?? null,
        version_no: { increment: 1 },
      },
    });
    await settleWorkOrderRequests(tx, this.documentState, { workOrderId: BigInt(workOrderId), reason: 'WO_CANCELLED', appUserId: appUserId ?? null });
    const itemIds = await settleDemandRequests(tx, this.documentState, { workOrderId: BigInt(workOrderId), reason: 'WO_CANCELLED', appUserId: appUserId ?? null });
    await cancelPqcRequests(tx, this.documentState, BigInt(workOrderId), appUserId ?? null);
    // 이관 예정 — 보내는 쪽으로 잡힌 것은 받는 W/O 가 창고에서 다시 집게 돌려주고(커밋 뒤), 받는 쪽으로 잡힌 것은 닫기만 한다.
    const actor = { appUserId: appUserId ?? null, workerId: null };
    const settled = await this.plans.within(tx, { from: BigInt(workOrderId) }, 'SENDER_CANCELLED', actor);
    await this.plans.within(tx, { to: BigInt(workOrderId) }, 'RECEIVER_CLOSED', actor);

    const cancelled = { workOrderId: BigInt(workOrderId), settled, itemIds };
    const slots = await tx.lot.findMany({
      where: {
        source_type_code: WORK_ORDER_LOT_SOURCE,
        source_id: BigInt(workOrderId),
        lifecycle_status_code: { in: PRE_ISSUED },
      },
      select: { lot_id: true },
    });
    if (slots.length === 0) return cancelled;
    await this.lots.moveWithin(tx, {
      lotIds: slots.map((slot) => slot.lot_id),
      action: CANCEL_ACTION,
      sourceDocumentTypeCode: WORK_ORDER_DOCUMENT,
      sourceDocumentId: BigInt(workOrderId),
      changedAt,
    });
    return cancelled;
  }
}

/**
 * 관리웹 취소는 작업 시작 뒤·투입 뒤·퍼지 뒤(결함 10)·실적 뒤를 막는다(사용자 결정 2026-12-17) — 편성 수정과 같은 기준이다.
 * 실적이 남은 채 취소하면 실적이 붙은 LOT 이 재고를 둔 채 폐번된다. 원래 LOT 을 쓰는 재작업 W/O 는 실적이 원래 LOT 에 붙어
 * 그 걱정이 없고, 일부만 손본 뒤 취소해 남은 수량을 다시 발행하는 흐름이 있어 실적으로는 막지 않는다(사용자 결정 2026-12-17).
 * 추적 시스템 연동·편성 수정 안의 취소(`cancelWithin`)는 거치지 않는다 — 연동은 배포 상태로 실적을 받고, 편성 수정은 먼저 판정한다.
 */
async function assertNotStarted(tx: Tx, workOrderId: number, status: string): Promise<void> {
  const id = BigInt(workOrderId);
  const started = STARTED.includes(status) && !(await startedByResultOnly(tx, [id])).has(id);
  const message = started ? '작업을 시작한 작업지시는 취소할 수 없습니다. 작업 시작을 취소하거나 마감하세요.'
    : await hasLiveInputs(tx, [id]) ? '투입한 자재가 있어 작업지시를 취소할 수 없습니다. 투입을 먼저 취소하세요.'
    : await hasLivePurges(tx, [id]) ? '퍼지 기록이 있어 작업지시를 취소할 수 없습니다. 잘못 넣은 퍼지면 취소하고, 실제로 버렸으면 마감으로 끝내세요.'
    : (await workOrdersWithResults(tx, [id])).size > 0 && !await keepsReworkSourceLot(tx, id) ? '실적이 있어 작업지시를 취소할 수 없습니다. 마감으로 끝내세요.'
    : null;
  if (message !== null) throw new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}
