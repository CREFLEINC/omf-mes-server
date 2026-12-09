import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { omitEmpty } from '../../common/http/omit-empty';
import { PrismaService } from '../../prisma/prisma.service';
import { WorkSessionQueryService } from '../work-session/work-session-query.service';
import { WORK_SESSION_EVENT_ORDER_BY, reasonKey } from '../work-session/work-session-view';
import { EVENT_TYPE } from '../work-session/work-session.constants';

const PERSON = { select: { worker_no: true, worker_name: true } } as const;
const EVENT_INCLUDE = {
  performed_worker: PERSON,
  app_user: { select: { user_name: true } },
  terminal: { select: { terminal_code: true } },
  work_session: {
    select: {
      session_no: true,
      work_session_worker: { where: { worker_role_code: 'MAIN' }, take: 1, select: { worker: PERSON } },
    },
  },
} satisfies Prisma.work_session_eventInclude;
type EventRow = Prisma.work_session_eventGetPayload<{ include: typeof EVENT_INCLUDE }>;

/** 세션을 여는 요청이 한 번에 남기는 사건 — 한 사람이 주작업자다(`work-session.service.ts` 의 `insertChildren`). */
const SESSION_START_EVENTS: ReadonlySet<string> = new Set([EVENT_TYPE.START, EVENT_TYPE.CONTROL_OVERRIDE]);

interface Person { name?: string; workerNo?: string }

/**
 * 사건을 한 사람 — POP 작업자(`performed_worker_id`), 없으면 관리웹 계정(강제 종료).
 * 작업자 칸이 생기기 전(2026-12-09)의 POP 사건은 둘 다 비어 있다 — 시작 사건만 그 세션의 주작업자로 채운다(같은 사람이다).
 */
function performerOf(row: EventRow): Person {
  const worker = row.performed_worker
    ?? (SESSION_START_EVENTS.has(row.event_type_code) ? row.work_session.work_session_worker[0]?.worker : undefined);
  return worker ? { name: worker.worker_name, workerNo: worker.worker_no } : { name: row.app_user?.user_name };
}

const entry = (typeCode: string, occurredAt: Date, by: Person, rest: object = {}) => omitEmpty({
  entryTypeCode: typeCode,
  occurredAt: occurredAt.toISOString(),
  ...rest,
  performedByName: by.name,
  performedByWorkerNo: by.workerNo,
});
export type WorkLogEntry = ReturnType<typeof entry>;

/**
 * W/O 작업 기록(POP 작업 이력 P-02-17 · 사용자 결정 2026-12-09) — 세션 사건과 W/O 마감을 한 번에 낸다.
 * 화면이 세션·사건·마감을 따로 읽어 짜면 요청이 세션 수만큼 늘고 사건의 사람 이름을 알 길이 없다.
 */
@Injectable()
export class WorkOrderWorkLogService {
  constructor(private readonly prisma: PrismaService, private readonly sessions: WorkSessionQueryService) {}

  async workLog(workOrderId: number): Promise<WorkLogEntry[]> {
    const workOrder = await this.prisma.work_order.findUnique({
      where: { work_order_id: workOrderId },
      select: { closed_at: true, updated_by: true, closed_worker: PERSON },
    });
    if (workOrder === null) throw new NotFoundException('없는 MES W/O 입니다. W/O 목록을 새로 고쳐 다시 고르세요.');

    const events = await this.prisma.work_session_event.findMany({
      where: { work_session: { work_order_id: workOrderId } }, orderBy: WORK_SESSION_EVENT_ORDER_BY, include: EVENT_INCLUDE,
    });
    const reasonNames = await this.sessions.loadReasonNames(events);
    const entries = events.map((row) => entry(row.event_type_code, row.occurred_at, performerOf(row), {
      workSessionId: Number(row.work_session_id),
      sessionNo: row.work_session.session_no,
      reasonCode: row.reason_code ?? undefined,
      reasonName: reasonNames.get(reasonKey(row) ?? ''),
      terminalCode: row.terminal?.terminal_code,
      remarks: row.remarks ?? undefined,
    }));
    // ⭐ 마감은 시각으로 끼우지 않고 맨 끝에 둔다 — 마감은 열린 세션이 없어야 되는데, 사건 시각은 단말 시계라 서버 시계의 마감 시각보다 늦을 수 있다.
    if (workOrder.closed_at !== null) entries.push(entry('CLOSE', workOrder.closed_at, await this.closerOf(workOrder)));
    return entries;
  }

  /** POP 마감은 작업자, 관리웹 마감은 계정(마감된 W/O 는 UPDATE 가 막혀 `updated_by` 가 곧 마감한 계정이다). 자동 마감은 둘 다 없다. */
  private async closerOf(workOrder: { updated_by: bigint | null; closed_worker: { worker_no: string; worker_name: string } | null }): Promise<Person> {
    if (workOrder.closed_worker !== null) return { name: workOrder.closed_worker.worker_name, workerNo: workOrder.closed_worker.worker_no };
    if (workOrder.updated_by === null) return {};
    const user = await this.prisma.app_user.findUnique({ where: { app_user_id: workOrder.updated_by }, select: { user_name: true } });
    return { name: user?.user_name };
  }
}
