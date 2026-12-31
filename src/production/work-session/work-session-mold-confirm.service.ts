import { Injectable } from '@nestjs/common';

import { ERROR_CODE, field, one } from '../../common/errors';
import { WriteTransaction, resolveWorkerId } from '../../common/master';
import { PrismaService } from '../../prisma/prisma.service';
import { assertNotEnded, lockWorkSession } from './work-session-rules';
import { WORK_SESSION_DISPLAY_INCLUDE, WorkSessionView, workSessionView } from './work-session-view';

/** 계약 `WorkSessionMoldConfirm`. */
export interface WorkSessionMoldConfirm {
  moldId: number;
  occurredAt: string;
}

/**
 * 금형 확인(사용자 결정 2026-12-26) — POP·PDA 가 계획 금형을 스캔하면 열린 세션에 확인 시각을 남겨 두 단말이 같은 상태를 본다.
 * 계획 금형과 같은 금형만 받는다. 이미 확인한 세션은 처음 기록 그대로 돌려준다(큐 재전송 · 두 단말이 잇달아 스캔).
 */
@Injectable()
export class WorkSessionMoldConfirmService {
  constructor(private readonly prisma: PrismaService) {}

  async confirm(
    workSessionId: number,
    body: WorkSessionMoldConfirm,
    context: { workerNo: string | undefined; terminalId: bigint | null; appUserId: number | undefined },
    transact: WriteTransaction<WorkSessionView>,
  ): Promise<WorkSessionView> {
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    return transact(async (tx) => {
      const locked = await lockWorkSession(tx, workSessionId);
      assertNotEnded(locked.status_code);
      const where = { work_session_id: BigInt(workSessionId) };
      const session = await tx.work_session.findUniqueOrThrow({
        where, select: { mold_confirmed_at: true, work_order: { select: { mold: { select: { mold_id: true, mold_code: true } } } } },
      });
      const planned = session.work_order.mold;
      if (planned === null) throw one(field('moldId', ERROR_CODE.INVALID, '이 작업지시에는 계획한 금형이 없습니다.'));
      if (planned.mold_id !== BigInt(body.moldId)) {
        throw one(field('moldId', ERROR_CODE.INVALID, `이 작업지시의 금형이 아닙니다. 계획 금형은 ${planned.mold_code} 입니다.`));
      }
      if (session.mold_confirmed_at !== null) {
        return workSessionView(await tx.work_session.findUniqueOrThrow({ where, include: WORK_SESSION_DISPLAY_INCLUDE }));
      }
      // ⛔ version_no 를 올리지 않는다 — 다른 단말(PDA)의 확인이 세션을 연 POP 의 종료·중단(If-Match)을 409 로 만들면 안 된다.
      return workSessionView(await tx.work_session.update({
        where,
        data: {
          mold_id: planned.mold_id,
          // 단말 시계 그대로 — 서버가 덮지 않는다(C-12).
          mold_confirmed_at: new Date(body.occurredAt),
          mold_confirmed_terminal_id: context.terminalId,
          mold_confirmed_worker_id: workerId,
          updated_by: context.appUserId ?? null,
        },
        include: WORK_SESSION_DISPLAY_INCLUDE,
      }));
    });
  }
}
