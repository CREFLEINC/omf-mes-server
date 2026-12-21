import { Prisma } from '@prisma/client';

import { SCOPES, axisCandidates, winnerOf } from './operation-policy-rules';

/**
 * 공장이 보충 출고를 이동 중으로 보내는가. `effective()` 와 같은 우선순위로 이기는 정책 하나를 읽고, 없으면 꺼짐이다.
 * @param onDate 출고 업무일(YYYY-MM-DD).
 */
export async function plantUsesInTransit(
  tx: Prisma.TransactionClient,
  plantId: number | bigint,
  onDate: string,
): Promise<boolean> {
  const on = new Date(`${onDate}T00:00:00.000Z`);
  const scope = { plantId: Number(plantId) };
  const rows = await tx.operation_policy.findMany({
    where: {
      policy_code: 'REPLENISHMENT_IN_TRANSIT',
      effective_from: { lte: on },
      AND: [
        { OR: [{ effective_to: null }, { effective_to: { gte: on } }] },
        ...SCOPES.map(({ column }) => ({ OR: [{ [column]: null }, ...axisCandidates(column, scope)] })),
      ],
    },
  });
  return winnerOf(rows)?.value_boolean === true;
}
