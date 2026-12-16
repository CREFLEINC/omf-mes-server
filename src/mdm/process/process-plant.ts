import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';

type ProcessReader = { process: Prisma.TransactionClient['process'] };
type Id = bigint | number;

export const OTHER_PLANT_PROCESS = '다른 공장의 공정입니다.';

/**
 * 공정은 공장 하나에 속한다(사용자 결정 2026-12-16) — 공장이 정해진 기준정보(설비 · 단말 · 품목-설비 매핑 · 운영 정책 ·
 * 수집 채널)는 그 공장 공정만 건다. 라우팅은 품목 단위라 공장이 없어 여기에 오지 않는다.
 * 공장이 빈 공정은 지나간다 — `plant_id` NOT NULL 을 거는 다음 릴리스 전에는 옛 코드가 넣은 행이 있을 수 있다.
 * 없는 공정은 자리마다의 「없는 공정」 검사가 맡는다.
 */
export async function otherPlantProcessIds(db: ProcessReader, processIds: readonly Id[], plantId: Id): Promise<Set<bigint>> {
  if (processIds.length === 0) return new Set();
  const rows = await db.process.findMany({
    // `not` 은 SQL `<>` 다 — 공장이 빈 공정은 걸리지 않는다.
    where: { process_id: { in: processIds.map(BigInt) }, plant_id: { not: BigInt(plantId) } },
    select: { process_id: true },
  });
  return new Set(rows.map((row) => row.process_id));
}

/** 공정 하나를 거는 자리 — 다른 공장 공정이면 그 칸의 400 `INVALID` 다. 공정·공장이 비면 볼 것이 없다. */
export async function assertProcessInPlant(
  db: ProcessReader,
  processId: Id | null | undefined,
  plantId: Id | null | undefined,
  field = 'processId',
): Promise<void> {
  if (processId == null || plantId == null) return;
  if ((await otherPlantProcessIds(db, [processId], plantId)).size === 0) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    { scope: 'field', field, code: ERROR_CODE.INVALID, message: OTHER_PLANT_PROCESS },
  ]);
}
