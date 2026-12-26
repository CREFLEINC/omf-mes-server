/**
 * 품목의 생산 창고 처음 채우기(사용자 결정 2026-12-26) — 공장 하나를 한 번 채우고 끝난다. 이미 정한 품목은 건드리지 않는다.
 *
 *   node dist/cli/fill-item-production-warehouses.js <공장 코드> <단위 코드> <그 단위 자재의 창고 코드> <나머지 자재의 창고 코드> [--apply]
 * `--apply` 가 없으면 창고마다 정할 품목만 보여 준다.
 */
import { applyProductionWarehouseFill, planProductionWarehouseFill } from '../mdm/item/item-production-warehouse-fill';
import { PrismaService } from '../prisma/prisma.service';

async function main(): Promise<void> {
  const [plantCode, uomCode, matchedWarehouseCode, otherWarehouseCode, flag] = process.argv.slice(2);
  if (otherWarehouseCode === undefined || (flag !== undefined && flag !== '--apply')) {
    throw new Error('사용법: fill-item-production-warehouses <공장 코드> <단위 코드> <그 단위 자재의 창고 코드> <나머지 자재의 창고 코드> [--apply]');
  }
  const prisma = new PrismaService();
  try {
    const plan = await planProductionWarehouseFill(prisma, { plantCode, uomCode, matchedWarehouseCode, otherWarehouseCode });
    print(`이미 정한 품목 ${plan.alreadyAssigned}개는 그대로 둔다`);
    for (const group of plan.groups) print(`${group.warehouseCode} · ${group.items.length}개: ${group.items.map((item) => item.itemCode).join(', ')}`);
    if (flag === undefined) return;
    print(`정한 품목 ${await applyProductionWarehouseFill(prisma, plan)}개`);
  } finally {
    await prisma.$disconnect();
  }
}

const print = (line: string) => process.stdout.write(`${line}\n`);
main().catch((error: unknown) => {
  print(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
