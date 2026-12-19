import { Prisma, PrismaClient } from '@prisma/client';

/** 레진은 부품 공장(PL11) 품목이다 — 신코드 0401 · 이름 RESIN. ERP 그룹 ZZ400 은 OA 원자재까지 넓다. */
const PARTS_PLANT_CODE = 'PL11';

export const resinItemWhere: Prisma.itemWhereInput = {
  OR: [{ item_code: { startsWith: '0401' } }, { item_name: { startsWith: 'RESIN', mode: 'insensitive' } }],
};

/**
 * 품목에는 공장 칸이 없어 BOM 으로 정한다 — 모품목이나 구성품으로 든 BOM 중 그 공장 것이 있으면 그 공장 품목이다.
 * 공장이 정해진 BOM 에 한 번도 들지 않은 품목은 공장을 몰라 어느 공장에도 든다(클라이언트 요청 2026-11-26).
 * 레진은 모두 PL11 이라, 공장 BOM 이 없어도 PL11 이 아닌 공장 목록에는 내지 않는다(사용자 결정 2026-12-19).
 */
export function itemPlantWhere(plantId: number, plantCode: string | null): Prisma.itemWhereInput {
  const inPlant = { plant_id: plantId };
  const known = { plant_id: { not: null } };
  const byBom: Prisma.itemWhereInput = {
    OR: [
      { bom: { some: inPlant } },
      { bom_component: { some: { bom: inPlant } } },
      { bom: { none: known }, bom_component: { none: { bom: known } } },
    ],
  };
  return plantCode === PARTS_PLANT_CODE ? byBom : { AND: [byBom, { NOT: resinItemWhere }] };
}

export async function plantCodeOf(db: Pick<PrismaClient, 'plant'>, plantId: number): Promise<string | null> {
  const plant = await db.plant.findUnique({
    where: { plant_id: BigInt(plantId) },
    select: { plant_code: true },
  });
  return plant?.plant_code ?? null;
}
