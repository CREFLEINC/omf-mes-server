import type { Prisma } from '@prisma/client';

import type { TerminalContext } from '../../auth/terminal-context';

/** POP 「작업 이력」의 「진행 중」 — 작업이 시작됐고 마감·취소되지 않은 상태. 배포만 된 W/O(RELEASED)는 이력이 아니다. */
export const WORK_HISTORY_ACTIVE_STATUSES: readonly string[] = ['IN_PROGRESS', 'SUSPENDED'];

/**
 * POP 「작업 이력」(P-02-17 · 사용자 결정 2026-12-09)에서 이 단말이 읽는 W/O — 이력 목록(`workHistory=true`)과 같은 범위다:
 * 단말 공장 · 배포됨 · 마감됐거나 진행·중단 중 · 그 공정에 작업 시작·자재 투입·실적 입력 중 하나라도 켠 매핑(W/O 목록 P-02-01 과 같은 세 플래그).
 */
export function workHistoryWorkOrderWhere(terminal: TerminalContext): Prisma.work_orderWhereInput {
  return {
    production_line: { plant_id: terminal.plantId },
    released_at: { not: null },
    status_code: { in: ['CLOSED', ...WORK_HISTORY_ACTIVE_STATUSES] },
    routing_operation: { process: { terminal_process: { some: {
      terminal_id: terminal.terminalId,
      OR: [{ can_start_work: true }, { can_input_material: true }, { can_input_result: true }],
    } } } },
  };
}
