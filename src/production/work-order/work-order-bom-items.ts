import { Prisma } from '@prisma/client';

import { usableWhere } from '../../planning/bom/bom.service';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * W/O 목록 `includeBomChildren` — `itemQ` 에 맞는 품목의 BOM 하위 품목(모든 단계)을 모은다(omf-mes-server#1252).
 *
 * 펼치는 BOM 은 BOM 목록 `usableOnly` 와 같은 판정이다. 공장은 가리지 않는다 — 목록에 공장 축이 없고,
 * 결과 W/O 는 라인·단말 공장 같은 다른 조건으로 좁혀진다. 이미 본 품목은 다시 펼치지 않아 순환 BOM 에서도 멈춘다.
 */
export async function bomChildItemIds(prisma: PrismaService, itemQ: string): Promise<bigint[]> {
  const roots = await prisma.item.findMany({ where: itemMatchWhere(itemQ), select: { item_id: true } });
  const seen = new Set(roots.map((row) => row.item_id));
  const children: bigint[] = [];
  let frontier = [...seen];
  const usable = usableWhere();
  while (frontier.length > 0) {
    const rows = await prisma.bom_component.findMany({
      where: { bom: { parent_item_id: { in: frontier }, ...usable } },
      select: { component_item_id: true },
      distinct: ['component_item_id'],
    });
    frontier = rows.map((row) => row.component_item_id).filter((id) => !seen.has(id));
    for (const id of frontier) seen.add(id);
    children.push(...frontier);
  }
  return children;
}

/** `itemQ` 의 품목 판정 — 목록 where 와 하위 품목의 뿌리가 같은 판정을 쓴다. */
export function itemMatchWhere(q: string): Prisma.itemWhereInput {
  return {
    OR: [
      { item_code: { contains: q, mode: Prisma.QueryMode.insensitive } },
      { item_name: { contains: q, mode: Prisma.QueryMode.insensitive } },
    ],
  };
}
