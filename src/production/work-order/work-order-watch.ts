import { NotFoundException } from '@nestjs/common';

import { omitEmpty } from '../../common/http/omit-empty';
import { PrismaService } from '../../prisma/prisma.service';

/** 계약 `WorkOrderWatch`. */
export interface WorkOrderWatch {
  workOrderId: number;
  workOrderNo: string;
  statusCode: string;
  versionNo: number;
  openSessions: { workSessionId: number; terminalId: number; moldConfirmedAt?: string }[];
}

/** POP 이 10초마다 부른다 — 진행 누계·표시명을 붙이지 않는다. */
export async function watchWorkOrder(prisma: PrismaService, workOrderId: number): Promise<WorkOrderWatch> {
  const row = await prisma.work_order.findUnique({
    where: { work_order_id: workOrderId },
    select: {
      work_order_no: true,
      status_code: true,
      version_no: true,
      work_session: {
        where: { ended_at: null },
        orderBy: { work_session_id: 'desc' },
        select: { work_session_id: true, terminal_id: true, mold_confirmed_at: true },
      },
    },
  });
  if (row === null) throw new NotFoundException('없는 MES W/O 입니다.');
  return {
    workOrderId,
    workOrderNo: row.work_order_no,
    statusCode: row.status_code,
    versionNo: row.version_no,
    openSessions: row.work_session.map((session) => omitEmpty({
      workSessionId: Number(session.work_session_id),
      terminalId: Number(session.terminal_id),
      moldConfirmedAt: session.mold_confirmed_at?.toISOString(),
    })),
  };
}
