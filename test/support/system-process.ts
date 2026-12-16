import { PrismaService } from '../../src/prisma/prisma.service';

const NAME = { IQC: '수입검사', OQC: '출하검사' } as const;

/**
 * IQC·OQC 불량의 기본 공정은 검사 의뢰 공장의 것이다(사용자 결정 2026-12-16) — 시험 공장마다 세운다. 다시 불러도 같다.
 * 공장을 지우기 전에 `removeSystemProcesses` 로 걷는다 — 공정이 공장을 가리킨다.
 */
export async function ensureSystemProcess(prisma: PrismaService, plantId: bigint | number, code: 'IQC' | 'OQC'): Promise<bigint> {
  const plant = BigInt(plantId);
  return (await prisma.process.upsert({
    where: { plant_id_process_code: { plant_id: plant, process_code: code } },
    update: {},
    create: { plant_id: plant, process_code: code, process_name: NAME[code], process_type_code: 'INSPECTION' },
  })).process_id;
}

/** 시험 공장의 공정을 걷는다 — 그 공정을 가리키는 불량 기록은 먼저 지워야 한다. */
export function removeSystemProcesses(prisma: PrismaService, plantCodePrefix: string): Promise<unknown> {
  return prisma.process.deleteMany({ where: { plant: { plant_code: { startsWith: plantCodePrefix } } } });
}

/** 공장과 상관없는 시험(라우팅·BOM·불량코드 등)의 공정을 둘 공장 — 시드의 첫 공장. 공정은 공장 하나에 속한다(사용자 결정 2026-12-16). */
export async function basePlantId(prisma: PrismaService): Promise<bigint> {
  return (await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' }, select: { plant_id: true } })).plant_id;
}
