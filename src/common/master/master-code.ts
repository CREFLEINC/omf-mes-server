import { Prisma } from '@prisma/client';

/**
 * 마스터 코드는 비우면 서버가 매기고 적으면 그 값을 쓴다(사용자 결정 2026-11-30) — 없음·null·공백만이 「비움」이다.
 * 적은 값은 다듬지 않고 그대로 쓴다(지금까지처럼).
 */
export function givenCode(value: string | null | undefined): string | undefined {
  return value == null || value.trim() === '' ? undefined : value;
}

const PLANT_CODES = {
  LINE: { table: Prisma.sql`mdm.production_line`, column: Prisma.sql`line_code` },
  EQ: { table: Prisma.sql`mdm.equipment`, column: Prisma.sql`equipment_code` },
} as const;

/**
 * 공장별 일련번호 `{접두어}-{SEQ4}` — 그 공장의 `{접두어}-숫자` 코드 중 가장 큰 번호 다음이라, 사람이 같은 모양으로 적어 둔
 * 번호도 건너뛴다. 공장·접두어마다 트랜잭션 자물쇠를 잡아 동시 등록이 같은 번호를 뽑지 못한다 — 저장까지 같은 트랜잭션에서 한다.
 */
export async function nextPlantCode(tx: Prisma.TransactionClient, prefix: keyof typeof PLANT_CODES, plantId: number): Promise<string> {
  const { table, column } = PLANT_CODES[prefix];
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`master-code:${prefix}:${plantId}`}, 0))::text`;
  const [row] = await tx.$queryRaw<{ next: string }[]>`
    SELECT (COALESCE(max(substring(${column}::text FROM '[0-9]+$')::numeric), 0) + 1)::text AS next
      FROM ${table}
     WHERE plant_id = ${plantId} AND ${column}::text ~ ${`^${prefix}-[0-9]+$`}`;
  return `${prefix}-${row.next.padStart(4, '0')}`;
}
