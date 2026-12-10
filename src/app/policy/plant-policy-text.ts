import { Prisma } from '@prisma/client';

import { PolicyCode, PolicyScope, SCOPES, axisCandidates, winnerOf } from './operation-policy-rules';

type PolicyDb = Pick<Prisma.TransactionClient, 'operation_policy'>;

/**
 * 공장 범위 글자 정책의 값 — `effective()` 와 같은 우선순위로 이기는 정책 하나. 없으면 `null` 이다(기본값을 지어내지 않는다).
 *
 * @param onDate 공장 현지 날짜(YYYY-MM-DD).
 */
export async function plantPolicyText(tx: PolicyDb, policyCode: PolicyCode, plantId: number | bigint, onDate: string): Promise<string | null> {
  return (await effectiveRow(tx, policyCode, { plantId: Number(plantId) }, onDate))?.value_text ?? null;
}

/** 숫자 정책의 값 — 품목·공정·공장 범위에서 이기는 정책 하나. 없으면 `null`. @param onDate 공장 현지 날짜. */
export async function policyNumeric(tx: PolicyDb, policyCode: PolicyCode, scope: PolicyScope, onDate: string): Promise<Prisma.Decimal | null> {
  return (await effectiveRow(tx, policyCode, scope, onDate))?.value_numeric ?? null;
}

async function effectiveRow(tx: PolicyDb, policyCode: PolicyCode, scope: PolicyScope, onDate: string) {
  const on = new Date(`${onDate}T00:00:00.000Z`);
  const rows = await tx.operation_policy.findMany({
    where: {
      policy_code: policyCode,
      effective_from: { lte: on },
      AND: [
        { OR: [{ effective_to: null }, { effective_to: { gte: on } }] },
        ...SCOPES.map(({ column }) => ({ OR: [{ [column]: null }, ...axisCandidates(column, scope)] })),
      ],
    },
  });
  return winnerOf(rows);
}

/** OA 자동 W/O 공장 — 그날(공장 현지) 자동 라우팅 공정 정책이 걸렸다. 자동 W/O 실행기와 계획 제안이 이 한 판정을 쓴다. */
export async function isAutoWorkOrderPlant(
  tx: Pick<Prisma.TransactionClient, 'operation_policy'>,
  plantId: number | bigint,
  onDate: string,
): Promise<boolean> {
  return (await plantPolicyText(tx, 'AUTO_ROUTING_PROCESS', plantId, onDate)) !== null;
}
