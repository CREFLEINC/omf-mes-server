import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import type { SessionScope } from '../auth/session.types';

/**
 * 계정 데이터 범위에 이 공장이 드는가. 범위 목록이 비었으면 제한 없음이다. 공장을 지정한 줄은 그 공장만, 사업부만 지정한 줄은 그 사업부의 공장 전부.
 * 범위 밖이면 403 — 공장이 있는지 아닌지는 알리지 않는다(호출한 쪽이 먼저 존재를 확인한다).
 */
export async function assertPlantInScope(
  db: Pick<Prisma.TransactionClient, 'plant'>,
  plantId: bigint,
  scopes: readonly SessionScope[],
): Promise<void> {
  if (scopes.length === 0) return;
  const plant = await db.plant.findUnique({ where: { plant_id: plantId }, select: { business_unit_id: true } });
  const allowed = plant !== null && scopes.some((scope) => scope.plantId === Number(plantId)
    || (scope.plantId === undefined && plant.business_unit_id !== null && scope.businessUnitId === Number(plant.business_unit_id)));
  if (!allowed) throw new ForbiddenException('이 공장은 계정 데이터 범위 밖입니다.');
}
