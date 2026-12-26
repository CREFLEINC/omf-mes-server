import { Prisma } from '@prisma/client';

import { ERROR_CODE, field, one } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { FOUR_M_CHANGE_INCLUDE, InspectionRequestRow } from './inspection-request-view';
import { OQC } from './oqc-lot-result';
import { oqcLotCounts } from './oqc-request-detail';

export type OqcWorkState = 'WAITING' | 'DONE';

/** 계약 `workStateCounts` — 화면의 「대기」·「완료」 단추에 둘 다 보인다. */
export interface OqcWorkStateCounts { waiting: number; done: number }

interface StateQuery { oqcWorkState?: OqcWorkState; inspectionTypeCode?: string; pendingOnly?: boolean; statusCode?: string; inspectionHistory?: boolean }

/** 상태를 정하는 다른 조건과 함께 오면 어느 쪽 뜻인지 정할 수 없어 막는다. */
export function assertOqcWorkState(query: StateQuery): void {
  if (query.oqcWorkState === undefined) return;
  if (query.inspectionTypeCode !== OQC) throw one(field('inspectionTypeCode', ERROR_CODE.INVALID, '검사 대기·완료 구분은 출하검사(OQC)만 조회합니다.'));
  const clash = query.pendingOnly === true ? 'pendingOnly' : query.statusCode !== undefined ? 'statusCode' : query.inspectionHistory === true ? 'inspectionHistory' : undefined;
  if (clash !== undefined) throw one(field(clash, ERROR_CODE.INVALID, '검사 대기·완료 구분은 다른 상태 조건과 함께 쓸 수 없습니다.'));
}

const OLDEST_FIRST: Prisma.inspection_requestOrderByWithRelationInput[] = [{ requested_at: 'asc' }, { inspection_request_id: 'asc' }];

/**
 * POP OQC 「대기」·「완료」 한 쪽(사용자 승인 2026-12-26). 출하 OQC 는 출하 완료 때 확정이라, 판정을 마친 의뢰도 열린 채 남아 「완료」에 든다.
 * LOT 판정은 SQL 한 줄로 못 정해(앞서 한 생산 창고 OQC 까지 본다) 열린 의뢰는 모두 읽어 가르고, 확정된 의뢰만 DB 가 쪽을 나눈다.
 */
export async function oqcWorkPage(
  prisma: PrismaService, where: { open: Prisma.inspection_requestWhereInput; completed: Prisma.inspection_requestWhereInput },
  state: OqcWorkState, page: { skip: number; take: number },
): Promise<{ rows: InspectionRequestRow[]; total: number; workStateCounts: OqcWorkStateCounts }> {
  const [open, completed] = await Promise.all([
    prisma.inspection_request.findMany({
      where: where.open, orderBy: OLDEST_FIRST,
      select: { inspection_request_id: true, inspection_type_code: true, target_type_code: true, target_id: true, item_id: true, lot_id: true },
    }),
    prisma.inspection_request.count({ where: where.completed }),
  ]);
  const counts = await oqcLotCounts(prisma, open);
  const [ready, unjudgeable, judged]: [bigint[], bigint[], bigint[]] = [[], [], []];
  for (const { inspection_request_id: id } of open) {
    const lots = counts.get(id);
    if (lots?.pickedLotCount === 0) unjudgeable.push(id);
    else if (lots?.lotJudgmentSummary.notInspected === 0) judged.push(id);
    else ready.push(id);
  }
  const waiting = [...ready, ...unjudgeable];
  const workStateCounts = { waiting: waiting.length, done: judged.length + completed };
  const ids = (state === 'WAITING' ? waiting : judged).slice(page.skip, page.skip + page.take);
  const found = new Map((await prisma.inspection_request.findMany({ where: { inspection_request_id: { in: ids } }, include: FOUR_M_CHANGE_INCLUDE }))
    .map((row) => [row.inspection_request_id, row]));
  const rows = ids.flatMap((id) => found.get(id) ?? []);
  if (state === 'WAITING') return { rows, total: waiting.length, workStateCounts };
  const rest = page.take - ids.length;
  if (rest > 0) {
    rows.push(...await prisma.inspection_request.findMany({
      where: where.completed, orderBy: OLDEST_FIRST, include: FOUR_M_CHANGE_INCLUDE, skip: Math.max(0, page.skip - judged.length), take: rest,
    }));
  }
  return { rows, total: workStateCounts.done, workStateCounts };
}
