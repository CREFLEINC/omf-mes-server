import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { PrismaService } from '../../prisma/prisma.service';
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
}

const NOT_RUNNING = '작업 중인 세션만 시작을 취소할 수 있습니다. 목록을 새로 고쳐 확인하세요.';
const NOT_FIRST = '전에 작업한 적이 있는 W/O 라 시작을 취소할 수 없습니다. 생산 작업 화면에서 작업을 종료하세요.';
const HAS_RECORDS = '이미 실적·자재 투입·불량 등 기록이 있어 시작을 취소할 수 없습니다. 생산 작업 화면에서 작업을 종료하세요.';

/**
 * 작업 시작 취소(omf-all-around#484) — 잘못 시작한 W/O 를 «시작 전»으로 되돌린다.
 *
 * - 그 W/O 의 첫 세션이 작업 중(RUNNING)이고, 그 W/O 에 현장 기록이 하나도 없을 때만 된다. 그 밖은 [작업 종료]의 몫이다.
 * - 세션·사건·참여 행을 지운다 — 「종료」로 남기면 가동 시간·작업 이력에 빈 작업이 잡힌다(사용자 결정 2026-12-10).
 *   누가 언제 취소했는지는 `audit.audit_event` 에 남긴다.
 * - W/O 는 IN_PROGRESS → RELEASED. 시작이 보낸 알림은 되돌리지 않는다.
 */
@Injectable()
export class WorkSessionCancelStartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly documentState: DocumentStateService,
  ) {}

  async cancelStart(workSessionId: number, context: WorkSessionCancelStartContext): Promise<void> {
    const sessionId = BigInt(workSessionId);
    await this.prisma.$transaction(async (tx: Tx) => {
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
          after_value: { eventCode: AUDIT_EVENT_CODE, detail: { statusCode: transition.to } },
        },
      });
    });
  }
}

type LockedSession = {
  status_code: string;
  ended_at: Date | null;
  started_at: Date;
  session_no: number;
  terminal_id: bigint | null;
  equipment_id: bigint | null;
};

async function lockSession(tx: Tx, workSessionId: bigint): Promise<LockedSession> {
  const rows = await tx.$queryRaw<LockedSession[]>`
    SELECT status_code, ended_at, started_at, session_no, terminal_id, equipment_id
      FROM production.work_session
     WHERE work_session_id = ${workSessionId}
       FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundException('없는 작업 세션입니다.');
  return rows[0];
}

/**
 * 작업을 시작한 뒤에만 생기는 W/O 의 현장 기록. 하나라도 있으면 «시작 전»이 아니다 — 취소된 투입·정정된 실적도 기록이다.
 * 배포 때 생기는 것(PQC 의뢰·선발행 LOT·자원 배정·보충 요청)과 시작 전 점검(`precheck_decision`)은 보지 않는다.
 */
async function hasFieldRecords(tx: Tx, workOrderId: bigint): Promise<boolean> {
  const where = { work_order_id: workOrderId };
  const counts = await Promise.all([
    tx.production_result.count({ where }),
    tx.material_consumption.count({ where }),
    tx.defect_record.count({ where }),
    tx.material_loss.count({ where }),
    tx.material_return.count({ where }),
    tx.tool_usage.count({ where }),
    tx.serial_component_relation.count({ where }),
    tx.shopfloor_receipt.count({ where }),
  ]);
  return counts.some((count) => count > 0);
}

function locked(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}
