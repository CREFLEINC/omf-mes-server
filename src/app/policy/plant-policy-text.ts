import { Prisma } from '@prisma/client';

import { PolicyCode, SCOPES, axisCandidates, winnerOf } from './operation-policy-rules';

/**
 * 그날 그 공장에 걸린 정책 행 — `effective()` 와 같은 우선순위로 이기는 하나. 없으면 `undefined` 다(기본값을 지어내지 않는다).
 *
 * @param onDate 공장 현지 날짜(YYYY-MM-DD).
 */
export async function plantPolicyRow(
  tx: Pick<Prisma.TransactionClient, 'operation_policy'>,
  policyCode: PolicyCode,
  plantId: number | bigint,
  onDate: string,
) {
  const on = new Date(`${onDate}T00:00:00.000Z`);
  const scope = { plantId: Number(plantId) };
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

/** 공장 범위 글자 정책의 값. 없으면 `null`. */
export async function plantPolicyText(
  tx: Pick<Prisma.TransactionClient, 'operation_policy'>,
  policyCode: PolicyCode,
  plantId: number | bigint,
  onDate: string,
): Promise<string | null> {
  return (await plantPolicyRow(tx, policyCode, plantId, onDate))?.value_text ?? null;
}

/** OA 자동 W/O 공장 — 그날(공장 현지) 자동 라우팅 공정 정책이 걸렸다. 자동 W/O 실행기와 계획 제안이 이 한 판정을 쓴다. */
export async function isAutoWorkOrderPlant(
  tx: Pick<Prisma.TransactionClient, 'operation_policy'>,
  plantId: number | bigint,
  onDate: string,
): Promise<boolean> {
  return (await plantPolicyText(tx, 'AUTO_ROUTING_PROCESS', plantId, onDate)) !== null;
}
