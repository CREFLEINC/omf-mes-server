import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { FOUR_M_CHANGE_INCLUDE, InspectionRequestRow } from './inspection-request-view';
import { RESULT_CANCELLED } from './inspection-rules';

const OQC = 'OQC';
const MAX_MS = 92 * 86_400_000;

const invalid = (name: string, code: string, message: string) => new ContractException(HttpStatus.BAD_REQUEST, [field(name, code, message)]);

export interface InspectionHistoryPeriod { from: Date; to: Date }

/**
 * POP 「검사 이력」(P-04-10 · 사용자 결정 2026-12-09)의 기간 — 마지막 검사 시각의 반열림 구간 `[from, to)`. 이력 조회가 아니면 null 이다.
 * 기간이 있어야 한다 — 없이 읽으면 사업부의 검사 결과 전부를 묶는다.
 */
export function inspectionHistoryPeriod(
  query: { inspectionHistory?: boolean; inspectionTypeCode?: string }, from: Date | undefined, to: Date | undefined,
): InspectionHistoryPeriod | null {
  if (query.inspectionHistory !== true) {
    const stray = from !== undefined ? 'inspectedFrom' : to !== undefined ? 'inspectedTo' : undefined;
    if (stray !== undefined) throw invalid(stray, ERROR_CODE.INVALID, '검사 기간은 검사 이력 조회(inspectionHistory=true)에서만 씁니다.');
    return null;
  }
  if (query.inspectionTypeCode !== OQC) throw invalid('inspectionTypeCode', ERROR_CODE.INVALID, '검사 이력은 출하검사(OQC)만 조회합니다.');
  if (from === undefined || to === undefined) {
    throw invalid(from === undefined ? 'inspectedFrom' : 'inspectedTo', ERROR_CODE.REQUIRED, '검사 이력은 검사 기간이 필요합니다 — inspectedFrom 과 inspectedTo 를 함께 주세요.');
  }
  if (!(to.getTime() > from.getTime()) || to.getTime() - from.getTime() > MAX_MS) {
    throw invalid('inspectedTo', ERROR_CODE.RANGE, '검사 기간은 시작보다 뒤여야 하고 92일을 넘을 수 없습니다.');
  }
  return { from, to };
}

/**
 * 이력의 검색어 — 의뢰 번호·출하 지시서 번호는 부분 일치, LOT 번호는 전체 일치(라벨 스캔)다.
 * LOT 은 「그 LOT 을 판정한 결과가 있는 의뢰」와 옛 의뢰의 대상 LOT 으로 찾는다. 지시서는 다형 칸(`target_id`)이라 id 를 먼저 푼다.
 */
export async function inspectionHistorySearchWhere(prisma: PrismaService, q: string | undefined): Promise<Prisma.inspection_requestWhereInput> {
  if (q === undefined) return {};
  const contains = { contains: q, mode: Prisma.QueryMode.insensitive };
  const lot = { lot_no: q.trim() };
  const requests = await prisma.shipment_request.findMany({ where: { shipment_request_no: contains }, select: { shipment_request_id: true } });
  return { OR: [
    { inspection_request_no: contains },
    { target_type_code: 'SHIPMENT_REQUEST', target_id: { in: requests.map((row) => row.shipment_request_id) } },
    { lot },
    { inspection_result: { some: { status_code: { not: RESULT_CANCELLED }, inspection_result_lot: { some: { lot } } } } },
  ] };
}

/** 의뢰마다 마지막(회차가 가장 큰 · 취소하지 않은) 결과의 종합 판정 — 화면이 줄마다 결과를 다시 읽지 않게 한다. */
export async function lastJudgments(prisma: PrismaService, requestIds: bigint[]): Promise<Map<bigint, string | null>> {
  const results = await prisma.inspection_result.findMany({
    where: { inspection_request_id: { in: requestIds }, status_code: { not: RESULT_CANCELLED } },
    orderBy: { inspection_round: 'asc' },
    select: { inspection_request_id: true, overall_judgment_code: true },
  });
  return new Map(results.map((row) => [row.inspection_request_id, row.overall_judgment_code]));
}

/**
 * 취소하지 않은 검사 결과가 하나라도 있고 취소되지 않은 의뢰를 마지막 검사 시각 최신순으로 한 쪽 고른다.
 * 출하 OQC 는 출하 완료 때 확정이라 작성중(DRAFT) 결과도 센다 — 판정을 마친 의뢰가 진행(IN_PROGRESS)으로 남아 있다.
 */
export async function inspectionHistoryPage(
  prisma: PrismaService, where: Prisma.inspection_requestWhereInput, period: InspectionHistoryPeriod, page: { skip: number; take: number },
): Promise<{ rows: InspectionRequestRow[]; total: number; lastInspectedAt: Map<bigint, Date | null> }> {
  const groups = await prisma.inspection_result.groupBy({
    by: ['inspection_request_id'],
    where: { status_code: { not: RESULT_CANCELLED }, inspection_request: { AND: [where, { status_code: { not: 'CANCELLED' } }] } },
    _max: { inspected_at: true },
    having: { inspected_at: { _max: { gte: period.from, lt: period.to } } },
    orderBy: [{ _max: { inspected_at: 'desc' } }, { inspection_request_id: 'desc' }],
  });
  const picked = groups.slice(page.skip, page.skip + page.take);
  const found = await prisma.inspection_request.findMany({
    where: { inspection_request_id: { in: picked.map((group) => group.inspection_request_id) } }, include: FOUR_M_CHANGE_INCLUDE,
  });
  const byId = new Map(found.map((row) => [row.inspection_request_id, row]));
  return {
    rows: picked.flatMap((group) => byId.get(group.inspection_request_id) ?? []),
    total: groups.length,
    lastInspectedAt: new Map(picked.map((group) => [group.inspection_request_id, group._max.inspected_at])),
  };
}
