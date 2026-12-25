import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';

type Tx = Prisma.TransactionClient;

export interface LotPlantMove {
  lotIds: readonly bigint[];
  toPlantId: bigint;
  updatedBy?: bigint | null;
}

/**
 * 받는 공장에 이미 있는 LOT 번호 — LOT 유일 키가 (공장, 번호)라 그대로 옮기면 깨진다.
 * 옮길 LOT 자신(이미 그 공장 소속)은 세지 않는다. 잠그지 않는다 — 반출 때 미리 거절하려는 읽기다.
 */
export async function lotNosTakenInPlant(tx: Tx, lotIds: readonly bigint[], toPlantId: bigint): Promise<Map<bigint, string>> {
  if (lotIds.length === 0) return new Map();
  const rows = await tx.$queryRaw<{ lot_id: bigint; lot_no: string }[]>`
    SELECT l.lot_id, l.lot_no
      FROM trace.lot l
     WHERE l.lot_id = ANY(${[...new Set(lotIds)]}::bigint[])
       AND l.plant_id <> ${toPlantId}
       AND EXISTS (SELECT 1 FROM trace.lot t WHERE t.plant_id = ${toPlantId} AND t.lot_no = l.lot_no)`;
  return new Map(rows.map((row) => [row.lot_id, row.lot_no]));
}

/**
 * LOT 의 소속 공장을 바꾼다 — 공장간 재고 이동의 도착이 부른다(사용자 결정 2026-12-24 · 같은 LOT · 같은 라벨).
 * 재고 잔액의 공장은 창고가 정하므로 여기서 건드리지 않는다. 만든 공장은 이동 전표(출발 창고)에 남는다.
 * ⛔ LOT 을 한 문장에 lot_id 오름차순으로 잠근다(저장소 규칙 LOT → 잔액). 이미 받는 공장 소속인 LOT 은 건너뛴다.
 * 돌려주는 것은 실제로 옮긴 LOT 이다.
 */
export async function moveLotsToPlantWithin(tx: Tx, input: LotPlantMove): Promise<bigint[]> {
  const lotIds = [...new Set(input.lotIds)];
  if (lotIds.length === 0) return [];
  const locked = await tx.$queryRaw<{ lot_id: bigint; plant_id: bigint }[]>`
    SELECT lot_id, plant_id FROM trace.lot
     WHERE lot_id = ANY(${lotIds}::bigint[])
     ORDER BY lot_id
       FOR UPDATE`;
  if (locked.length !== lotIds.length) throw new Error(`없는 LOT 의 공장을 바꾸려 했다: ${lotIds.join(',')}`);
  const moving = locked.filter((lot) => lot.plant_id !== input.toPlantId).map((lot) => lot.lot_id);
  if (moving.length === 0) return [];

  const taken = await lotNosTakenInPlant(tx, moving, input.toPlantId);
  if (taken.size > 0) {
    throw new ConflictException(null, `받는 공장에 같은 번호의 LOT 이 있습니다. (${[...taken.values()].join(', ')})`, { code: 'LOT_NO_TAKEN' });
  }
  await tx.lot.updateMany({
    where: { lot_id: { in: moving } },
    data: { plant_id: input.toPlantId, updated_by: input.updatedBy ?? null, version_no: { increment: 1 } },
  });
  return moving;
}
