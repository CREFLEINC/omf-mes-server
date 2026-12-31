import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException, ERROR_CODE } from '../../common/errors';
import { WriteTransaction, resolveWorkerId } from '../../common/master';
import { DocumentStateService } from '../../core/document-state';
import { InventoryPostingService } from '../../core/inventory-posting';
import { CONSUMPTION_CANCELLED, CONSUMPTION_TYPE_CANCEL } from '../../core/lot/counted-consumption';
import { reopenCarryover } from '../../core/material-issue/carryover-settle';
import { preInputDefects } from '../../core/material-issue/pre-input-defect';
import { cancelCoveredPickings } from '../../core/material-issue/request-lifecycle';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { restoreInProcessInput } from '../material-consumption/in-process-input';
import { CONSUMPTION_STATUS } from '../material-consumption/material-consumption.constants';
import { hasLivePurges } from '../work-order/live-inputs';
import { lockWorkOrder } from '../work-order/work-order-write.service';

type Tx = Prisma.TransactionClient;
const STATUS_COLUMN = 'production.work_order.status_code';
const CANCEL_START_ACTION = 'work-session-cancel-start';
const RUNNING = 'RUNNING';
const AUDIT_TARGET = 'WORK_ORDER';
const AUDIT_EVENT_CODE = 'WORK_SESSION_START_CANCELLED';

/** 단말에서 오는 것 — 행위자 기록에만 쓴다. 단말 범위(이 단말이 연 세션)는 입구 검사가 이미 보았다. */
export interface WorkSessionCancelStartContext {
  appUserId: number | undefined;
  terminalId: bigint | null;
  /** 함께 취소하는 자재 투입의 취소 기록에 적을 작업자. */
  workerNo: string | undefined;
  /** 취소 기록마다 `<키>:<원 투입 id>` 로 멱등 키를 만든다. */
  idempotencyKey: string;
}

const NUMBERING_DOCUMENT = 'MATERIAL_CONSUMPTION';
const CANCEL_REASON = 'OTHER';
const CANCEL_REMARKS = '작업 시작 취소';

const NOT_RUNNING = '작업 중인 세션만 시작을 취소할 수 있습니다. 목록을 새로 고쳐 확인하세요.';
const NOT_FIRST = '전에 작업한 적이 있는 W/O 라 시작을 취소할 수 없습니다. 생산 작업 화면에서 작업을 종료하세요.';
const HAS_RECORDS = '이미 실적·불량 등 기록이 있어 시작을 취소할 수 없습니다. 생산 작업 화면에서 작업을 종료하세요.';
const INPUTS_CHANGED = '그사이 자재 투입이 바뀌었습니다. 다시 시도하세요.';
const HAS_PURGE = '퍼지 기록이 있어 시작을 취소할 수 없습니다. 퍼지를 먼저 취소하세요.';

/**
 * 작업 시작 취소(omf-all-around#484) — 잘못 시작한 W/O 를 «시작 전»으로 되돌린다.
 *
 * - 그 W/O 의 첫 세션이 작업 중(RUNNING)이고, 그 W/O 에 생산 작업 화면의 기록(실적·불량 등)이 하나도 없을 때만 된다. 그 밖은 [작업 종료]의 몫이다.
 * - 자재 투입 화면의 기록(자재 투입)은 막지 않고 함께 취소한다(사용자 결정 2026-12-10) — [투입 취소]와 같게 원 투입은 CANCELLED,
 *   취소 기록(CANCEL)을 덧붙이고, 재공에서 뺀 재고는 되돌린다. 지우는 세션을 가리키던 투입·취소된 퍼지는 세션 칸을 비운다.
 * - 취소하지 않은 퍼지가 있으면 막는다(결함 10) — 실제로 버린 자재라 함께 취소하지 않는다.
 * - 세션·사건·참여 행을 지운다 — 「종료」로 남기면 가동 시간·작업 이력에 빈 작업이 잡힌다(사용자 결정 2026-12-10).
 *   누가 언제 취소했는지는 `audit.audit_event` 에 남긴다.
 * - 그 시작이 닫은 이관 예정을 되살리고(`reopenCarryover`), 예정으로 다 채워져 더 집을 것이 없는 피킹 지시는 아무것도 안 집었으면 취소한다
 *   (사용자 결정 2026-12-22).
 * - W/O 는 IN_PROGRESS → RELEASED. 시작이 보낸 알림은 되돌리지 않는다.
 */
@Injectable()
export class WorkSessionCancelStartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly documentState: DocumentStateService,
    private readonly numbering: NumberingService,
    private readonly posting: InventoryPostingService,
  ) {}

  async cancelStart(
    workSessionId: number, context: WorkSessionCancelStartContext,
    transact: WriteTransaction<void> = (work, options) => this.prisma.$transaction(work, options),
  ): Promise<void> {
    const sessionId = BigInt(workSessionId);
    const occurredAt = new Date();
    // 채번은 트랜잭션 밖(투입 취소와 같다). 안에서 다시 읽어 그사이 투입이 바뀌었으면 거절한다. 결번은 허용한다.
    const planned = await this.planInputCancels(sessionId, occurredAt);
    const workerId = planned.size === 0 ? null : await resolveWorkerId(this.prisma, context.workerNo);
    await transact(async (tx: Tx) => {
      const found = await tx.work_session.findUnique({ where: { work_session_id: sessionId }, select: { work_order_id: true } });
      if (found === null) throw new NotFoundException('없는 작업 세션입니다.');
      // 작업 시작과 같은 차례(W/O → 세션)로 잠근다 — 거꾸로 잠그면 동시에 온 시작과 서로 기다린다.
      const workOrder = await lockWorkOrder(tx, Number(found.work_order_id));
      const session = await lockSession(tx, sessionId);
      if (session.status_code !== RUNNING || session.ended_at !== null) throw locked(NOT_RUNNING);
      const transition = this.documentState.assertTransition(
        STATUS_COLUMN, CANCEL_START_ACTION, workOrder.status_code, HttpStatus.BAD_REQUEST,
      );
      const workOrderId = found.work_order_id;
      const others = await tx.work_session.count({ where: { work_order_id: workOrderId, NOT: { work_session_id: sessionId } } });
      if (others > 0) throw locked(NOT_FIRST);
      if (await hasFieldRecords(tx, workOrderId)) throw locked(HAS_RECORDS);
      // 퍼지는 실제로 버린 자재라 투입처럼 함께 취소하지 않는다(결함 10) — 잘못 넣었으면 작업자가 먼저 취소한다.
      if (await hasLivePurges(tx, [workOrderId])) throw locked(HAS_PURGE);
      const cancelledInputs = await this.cancelInputs(tx, workOrderId, planned, { workerId, occurredAt, context });
      await tx.material_consumption.updateMany({ where: { work_session_id: sessionId }, data: { work_session_id: null } });
      await tx.material_purge.updateMany({ where: { work_session_id: sessionId }, data: { work_session_id: null } });

      const reopened = await reopenCarryover(tx, workOrderId, session.created_at);
      if (reopened.length > 0) await cancelCoveredPickings(tx, this.documentState, workOrderId, context.appUserId ?? null);

      const events = await tx.work_session_event.findMany({
        where: { work_session_id: sessionId }, select: { event_type_code: true, occurred_at: true, reason_code: true },
      });
      const workers = await tx.work_session_worker.findMany({
        where: { work_session_id: sessionId }, select: { worker_id: true, worker_role_code: true },
      });
      await tx.work_session_event.deleteMany({ where: { work_session_id: sessionId } });
      await tx.work_session_worker.deleteMany({ where: { work_session_id: sessionId } });
      await tx.work_session.delete({ where: { work_session_id: sessionId } });
      await tx.work_order.update({
        where: { work_order_id: workOrderId },
        data: { status_code: transition.to, version_no: { increment: 1 }, updated_by: context.appUserId ?? null },
      });
      await tx.audit_event.create({
        data: {
          occurred_at: new Date(),
          target_type_code: AUDIT_TARGET,
          target_id: workOrderId,
          event_type_code: 'UPDATE',
          performed_by: context.appUserId === undefined ? null : BigInt(context.appUserId),
          terminal_id: context.terminalId,
          before_value: {
            statusCode: workOrder.status_code,
            workSession: {
              workSessionId: String(sessionId),
              sessionNo: session.session_no,
              startedAt: session.started_at.toISOString(),
              terminalId: session.terminal_id === null ? null : String(session.terminal_id),
              equipmentId: session.equipment_id === null ? null : String(session.equipment_id),
              events: events.map((event) => ({
                eventTypeCode: event.event_type_code, occurredAt: event.occurred_at.toISOString(), reasonCode: event.reason_code,
              })),
              workers: workers.map((worker) => ({ workerId: String(worker.worker_id), roleCode: worker.worker_role_code })),
            },
          },
          after_value: {
            eventCode: AUDIT_EVENT_CODE,
            detail: {
              statusCode: transition.to, cancelledMaterialConsumptionIds: cancelledInputs.map(String), reopenedTransferPlanIds: reopened.map(String),
            },
          },
        },
      });
    });
  }

  /** 살아 있는 투입마다 취소 기록 번호를 미리 받는다. 세션이 없으면 빈 것 — 404 는 트랜잭션 안에서 낸다. */
  private async planInputCancels(sessionId: bigint, occurredAt: Date): Promise<Map<bigint, string>> {
    const session = await this.prisma.work_session.findUnique({
      where: { work_session_id: sessionId },
      select: { work_order: { select: { work_order_id: true, production_plan: { select: { production_order: { select: { plant_id: true } } } } } } },
    });
    if (session === null) return new Map();
    const inputs = await liveInputs(this.prisma, session.work_order.work_order_id);
    const plantId = session.work_order.production_plan?.production_order.plant_id ?? null;
    const planned = new Map<bigint, string>();
    for (const input of inputs) {
      planned.set(input, await this.numbering.next(NUMBERING_DOCUMENT, plantId, occurredAt.toISOString().slice(0, 10)));
    }
    return planned;
  }

  private async cancelInputs(
    tx: Tx,
    workOrderId: bigint,
    planned: Map<bigint, string>,
    { workerId, occurredAt, context }: { workerId: bigint | null; occurredAt: Date; context: WorkSessionCancelStartContext },
  ): Promise<bigint[]> {
    const inputs = await liveInputs(tx, workOrderId);
    if (inputs.length !== planned.size || inputs.some((id) => !planned.has(id))) {
      throw new ConflictException('user', INPUTS_CHANGED, { code: ERROR_CODE.STATE_LOCKED });
    }
    for (const id of inputs) {
      const original = await tx.material_consumption.update({
        where: { material_consumption_id: id },
        data: { status_code: CONSUMPTION_CANCELLED, updated_at: new Date(), updated_by: context.appUserId ?? null, version_no: { increment: 1 } },
      });
      await restoreInProcessInput(tx, this.posting, { materialConsumptionId: id, occurredAt, appUserId: context.appUserId });
      await tx.material_consumption.create({
        data: {
          consumption_no: planned.get(id) ?? '',
          work_order_id: original.work_order_id,
          work_session_id: null,
          shopfloor_receipt_line_id: original.shopfloor_receipt_line_id,
          bom_component_id: original.bom_component_id,
          item_id: original.item_id,
          lot_id: original.lot_id,
          consumption_type_code: CONSUMPTION_TYPE_CANCEL,
          corrects_consumption_id: id,
          change_reason_code: CANCEL_REASON,
          remarks: CANCEL_REMARKS,
          actual_use_process_id: original.actual_use_process_id,
          input_qty: original.input_qty,
          uom_id: original.uom_id,
          occurred_at: occurredAt,
          worker_id: workerId,
          status_code: CONSUMPTION_STATUS,
          idempotency_key: `${context.idempotencyKey}:${String(id)}`,
          created_by: context.appUserId,
        },
      });
    }
    return inputs;
  }
}

/** 아직 취소하지 않은 원 투입(취소 기록 제외). */
async function liveInputs(prisma: Pick<Tx, 'material_consumption'>, workOrderId: bigint): Promise<bigint[]> {
  const rows = await prisma.material_consumption.findMany({
    where: { work_order_id: workOrderId, status_code: CONSUMPTION_STATUS, NOT: { consumption_type_code: CONSUMPTION_TYPE_CANCEL } },
    select: { material_consumption_id: true },
    orderBy: { material_consumption_id: 'asc' },
  });
  return rows.map((row) => row.material_consumption_id);
}

type LockedSession = {
  status_code: string;
  ended_at: Date | null;
  started_at: Date;
  created_at: Date;
  session_no: number;
  terminal_id: bigint | null;
  equipment_id: bigint | null;
};

async function lockSession(tx: Tx, workSessionId: bigint): Promise<LockedSession> {
  const rows = await tx.$queryRaw<LockedSession[]>`
    SELECT status_code, ended_at, started_at, created_at, session_no, terminal_id, equipment_id
      FROM production.work_session
     WHERE work_session_id = ${workSessionId}
       FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundException('없는 작업 세션입니다.');
  return rows[0];
}

/**
 * 생산 작업 화면 쪽 현장 기록. 하나라도 있으면 «시작 전»으로 못 돌린다 — 정정된 실적도 기록이다. 자재 투입은 함께 취소하므로, 라인 입고는 시작 전에도 하는 일이라 보지 않는다.
 * 배포 때 생기는 것(PQC 의뢰·선발행 LOT·자원 배정·보충 요청)과 시작 전 점검(`precheck_decision`)은 보지 않는다.
 */
async function hasFieldRecords(tx: Tx, workOrderId: bigint): Promise<boolean> {
  const where = { work_order_id: workOrderId };
  const counts = await Promise.all([
    tx.production_result.count({ where }),
    // 투입 전 불량(omf-all-around#540)은 라인에 받은 자재의 기록이라 시작 전에도 남긴다 — 그 시작이 한 일이 아니다.
    tx.defect_record.count({ where }).then(async (count) => count - (count === 0 ? 0 : (await preInputDefects(tx, [workOrderId])).length)),
    tx.material_loss.count({ where }),
    tx.material_return.count({ where }),
    tx.tool_usage.count({ where }),
    tx.serial_component_relation.count({ where }),
    // 살아 있는 소모 조정(채움·남은 LOT 되돌림)은 투입 양에 기대어 섰다 — 투입을 함께 취소하면 재공에 같은 재고가 두 번 돌아온다.
    // 투입 스캔이 자동으로 맞바꾼 이관은 작업자가 한 일이 아니고 취소할 길도 없다 — 바뀐 봉지는 스캔한 W/O 것이라 여기 투입과 상관없다.
    tx.work_order_close_adjustment.count({ where: { work_order_id: workOrderId, cancelled_at: null, auto_consumption_id: null } }),
  ]);
  return counts.some((count) => count > 0);
}

function locked(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}
