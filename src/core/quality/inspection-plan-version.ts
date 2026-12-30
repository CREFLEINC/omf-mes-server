import { Prisma } from '@prisma/client';

import { ERROR_CODE, one } from '../../common/errors';
import { day } from '../../common/master';

/**
 * 품목·검사 유형으로 **그 날짜에 유효한 검사 기준 버전 하나**를 고른다.
 *
 * 입하(IQC)가 쓰던 것을 꺼내 출하(OQC)와 함께 쓴다 — 조회 조건은 한 글자도 바꾸지 않았고
 * 검사 유형만 인자가 됐다. 두 벌로 복제하면 「활성 버전이 무엇인가」의 답이 둘이 된다.
 *
 * ⛔ **0 건이든 2 건 이상이든 똑같이 400 으로 막는다.** 「하나를 골라 준다」가 아니라
 * 「하나로 정해져 있어야 한다」가 규칙이다 — `inspection_plan` 에 `(품목, 유형)` 유일 제약이
 * 없어 활성 기준이 둘 설 수 있고, 그때 서버가 임의로 고르면 어느 기준으로 검사했는지가
 * 기록에서 사라진다. 세는 단위는 기준이다 — 한 기준의 확정 버전은 최신 하나만 친다(`latestPerPlan`).
 *
 * ⚠ 물리는 `inspection_request.inspection_plan_version_id` 를 nullable 로 열어 두었지만
 * (마이그 `20260907174412`), 그 마이그레이션의 COMMENT 가 「IQC·OQC 의뢰는 서버가 언제나
 * 채워 내린다」라고 못박았다. 그래서 이 함수는 `bigint` 를 돌려주고 null 을 모른다.
 */
export async function resolveInspectionPlanVersion(
  tx: Prisma.TransactionClient,
  inspectionTypeCode: string,
  itemId: number,
  effectiveDate: string,
): Promise<bigint> {
  const plans = await candidatePlanVersions(tx, inspectionTypeCode, itemId, effectiveDate);
  if (plans.length !== 1) {
    throw one({
      scope: 'screen',
      code: ERROR_CODE.STATE_LOCKED,
      message:
        plans.length === 0
          ? `유효한 ${inspectionTypeCode} 검사기준이 없습니다.`
          : `유효한 ${inspectionTypeCode} 검사기준이 여러 개입니다.`,
    });
  }
  return plans[0];
}

/**
 * 막지 않는 판 — 하나로 정해지면 그 버전, 아니면 `null`(omf-all-around#101 · 2026-10-16 결정 A).
 * 입하 IQC 는 기준이 없거나 둘 이상이어도 LOT·라벨 발행을 막지 않고 **기준 칸이 빈 의뢰**를 세운다 —
 * 임의로 하나를 고르지 않는다(위 「어느 기준으로 검사했는지」 규칙은 그대로다).
 */
export async function findInspectionPlanVersion(
  tx: Prisma.TransactionClient,
  inspectionTypeCode: string,
  itemId: number,
  effectiveDate: string,
): Promise<bigint | null> {
  const plans = await candidatePlanVersions(tx, inspectionTypeCode, itemId, effectiveDate);
  return plans.length === 1 ? plans[0] : null;
}

/** `findInspectionPlanVersion` 을 품목 여럿에 한 번에 — 하나로 정해지지 않는 품목은 맵에 없다. */
export async function findInspectionPlanVersions(
  tx: Prisma.TransactionClient,
  inspectionTypeCode: string,
  itemIds: readonly bigint[],
  effectiveDate: string,
): Promise<Map<bigint, bigint>> {
  const rows = await tx.inspection_plan_version.findMany({
    where: validPlanWhere(inspectionTypeCode, { in: [...new Set(itemIds)] }, effectiveDate),
    select: { ...PLAN_VERSION_SELECT, inspection_plan: { select: { item_id: true } } },
  });
  const byItem = new Map<bigint, bigint[]>();
  for (const row of latestPerPlan(rows)) {
    const itemId = row.inspection_plan.item_id as bigint;
    byItem.set(itemId, [...(byItem.get(itemId) ?? []), row.inspection_plan_version_id]);
  }
  return new Map([...byItem].flatMap(([itemId, versions]) => (versions.length === 1 ? [[itemId, versions[0]] as const] : [])));
}

/**
 * 출하(OQC)용 — 품목 전용 기준이 없으면 `null`(그 의뢰는 생략 · omf-all-around#366), 하나면 그 버전, 둘 이상이면 400 이다.
 */
export async function resolveInspectionPlanVersionOrNone(
  tx: Prisma.TransactionClient,
  inspectionTypeCode: string,
  itemId: number,
  effectiveDate: string,
): Promise<bigint | null> {
  const plans = await candidatePlanVersions(tx, inspectionTypeCode, itemId, effectiveDate);
  if (plans.length === 0) return null;
  if (plans.length > 1) {
    throw one({ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: `유효한 ${inspectionTypeCode} 검사기준이 여러 개입니다.` });
  }
  return plans[0];
}

/**
 * 그 날짜에 유효한 품목 전용 기준(확정 버전)이 하나도 없는가(omf-all-around#366). 없으면 검사를 «생략»(SKIPPED · 근거 DEFAULT)으로
 * 남긴다 — 둘 이상(어느 것인지 모름)은 여기 들지 않는다.
 */
export async function inspectionPlanMissing(
  tx: Prisma.TransactionClient,
  inspectionTypeCode: string,
  itemId: number,
  effectiveDate: string,
): Promise<boolean> {
  return (await candidatePlanVersions(tx, inspectionTypeCode, itemId, effectiveDate)).length === 0;
}

/**
 * 고른 기준 버전의 헤더가 「기본 생략」인가(omf-all-around#212 · 장부 P-152). 켜져 있으면 의뢰를 «검사할 일»로 세우지 않고
 * 생략(SKIPPED · 근거 DEFAULT) 기록만 남긴다 — 기록이 있어야 검사 목록이 그 건을 보이고 출하 관문이 통과로 읽는다.
 */
export async function planDefaultSkip(
  tx: Pick<Prisma.TransactionClient, 'inspection_plan_version'>,
  inspectionPlanVersionId: bigint,
): Promise<boolean> {
  const row = await tx.inspection_plan_version.findUnique({
    where: { inspection_plan_version_id: inspectionPlanVersionId },
    select: { inspection_plan: { select: { default_skip: true } } },
  });
  return row?.inspection_plan.default_skip === true;
}

/** 편성이 OQC 의뢰를 어떻게 세울지 — `prepareOqcRequests` 와 같은 판정(사용자 결정 2026-12-09). */
/**
 * 들어오는 자재(입하 · 공장간 이동 도착)를 수입검사해야 하나 — 품목이 수입검사 대상이고 그날의 IQC 기준이 「기본 생략」이 아니면 검사한다.
 * 품목 전용 기준이 없으면 검사하지 않는다(omf-all-around#366).
 */
export async function incomingInspectionNeeded(db: Prisma.TransactionClient, itemId: bigint, required: boolean, businessDate: string): Promise<boolean> {
  if (!required) return false;
  const version = await findInspectionPlanVersion(db, 'IQC', Number(itemId), businessDate);
  if (version === null) return !(await inspectionPlanMissing(db, 'IQC', Number(itemId), businessDate));
  return !(await planDefaultSkip(db, version));
}

export type InspectionPlanReadiness = 'READY' | 'MISSING' | 'DEFAULT_SKIP' | 'MULTIPLE';

/**
 * 편성 전에 화면이 「검사 생략」될 품목을 미리 알리는 판정. 편성과 어긋나지 않게 같은 두 함수
 * (`candidatePlanVersions`·`planDefaultSkip`)만 쓴다 — 규칙을 따로 세우지 않는다.
 */
export async function inspectionPlanReadiness(
  tx: Prisma.TransactionClient,
  inspectionTypeCode: string,
  itemId: number,
  effectiveDate: string,
): Promise<InspectionPlanReadiness> {
  const plans = await candidatePlanVersions(tx, inspectionTypeCode, itemId, effectiveDate);
  if (plans.length === 0) return 'MISSING';
  if (plans.length > 1) return 'MULTIPLE';
  return (await planDefaultSkip(tx, plans[0])) ? 'DEFAULT_SKIP' : 'READY';
}

/**
 * 한 기준에 그날 유효한 확정 버전이 여럿이면 최신(`plan_version` 이 가장 큰) 것만 남긴다(omf-all-around#208 · 사용자 결정 2026-10-30).
 * 엑셀 올리기는 새 버전을 바로 확정하고 앞 버전을 폐기하지 않는다 — 같은 기준의 옛 버전이 「여러 개」로 세지면 안 된다.
 * 서로 다른 기준끼리는 그대로 둔다(고르지 않는다).
 */
export function latestPerPlan<T extends { inspection_plan_id: bigint; plan_version: number }>(versions: T[]): T[] {
  const latest = new Map<bigint, T>();
  for (const version of versions) {
    const kept = latest.get(version.inspection_plan_id);
    if (kept === undefined || version.plan_version > kept.plan_version) latest.set(version.inspection_plan_id, version);
  }
  return [...latest.values()];
}

async function candidatePlanVersions(
  tx: Prisma.TransactionClient,
  inspectionTypeCode: string,
  itemId: number,
  effectiveDate: string,
): Promise<bigint[]> {
  const rows = await tx.inspection_plan_version.findMany({
    where: validPlanWhere(inspectionTypeCode, itemId, effectiveDate),
    select: PLAN_VERSION_SELECT,
  });
  return latestPerPlan(rows).map((plan) => plan.inspection_plan_version_id);
}

const PLAN_VERSION_SELECT = { inspection_plan_version_id: true, inspection_plan_id: true, plan_version: true } as const;

/** 품목 전용 기준만 본다 — 「전 품목 공통」 기준(품목 칸이 빈 기준)은 쓰지 않는다(omf-all-around#366). */
function validPlanWhere(
  inspectionTypeCode: string, itemId: number | { in: bigint[] }, effectiveDate: string,
): Prisma.inspection_plan_versionWhereInput {
  const date = day('businessDate', effectiveDate);
  return {
    status_code: 'CONFIRMED',
    effective_from: { lte: date },
    OR: [{ effective_to: null }, { effective_to: { gte: date } }],
    inspection_plan: { item_id: itemId, inspection_type_code: inspectionTypeCode, is_active: true },
  };
}
