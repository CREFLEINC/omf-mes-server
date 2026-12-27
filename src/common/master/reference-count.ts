import { PrismaService } from '../../prisma/prisma.service';

/** 이 마스터를 FK 로 가리키는 자리 하나 — `['스키마.표', '컬럼']`. */
export type Referrer = readonly [table: string, column: string];

/**
 * 공유계약 `B-4`(참조 건수가 0일 때만 코드 수정 허용)를 위해 참조를 센다.
 *
 * ⛔ 가리키는 자리를 «손으로» 적는다. 창고 16곳, 로케이션 30곳이라 관계 이름만 보고
 * 짜면 반드시 빠뜨린다 — 컬럼 이름이 `warehouse_id`·`from_warehouse_id`·
 * `source_warehouse_id`·`destination_warehouse_id` 로 제각각이기 때문이다.
 *
 * 그래서 목록이 낡는 것이 이 코드의 진짜 위험이다. FK 가 새로 붙으면 여기 없는 채로
 * 「참조 0 → 코드 수정 허용」이 나온다 — 조용히 틀린다. e2e 가 `pg_constraint` 에서
 * 실제 목록을 뽑아 이 상수와 대조하므로, 새 FK 는 검사를 깨뜨려 드러난다.
 *
 * 한 번의 왕복으로 센다. 16~30번을 따로 돌면 상세 조회 하나가 그만큼 느려진다.
 *
 * `REFERENCE_LIMIT` 을 넘으면 한 건 더 센 데서 멈춘다 — 재고 원장까지 다 세면 기준정보 한 건을 여는 데
 * 몇 초가 걸린다. 참조로 치지 않을 줄(`excluded`)은 부르는 쪽이 빼지 않고 여기로 넘긴다. 상한에서 멈춘
 * 값에서 빼면 실제로 쓰는 코드가 「참조 0」이 된다.
 */
export const REFERENCE_LIMIT = 1_000;

/** 한 건 더 세어 넘었는지 안다. */
export const REFERENCE_TAKE = REFERENCE_LIMIT + 1;

export async function countReferences(
  prisma: Pick<PrismaService, '$queryRawUnsafe'>,
  referrers: readonly Referrer[],
  id: number | bigint,
  excluded = 0,
): Promise<number> {
  // 표·컬럼 이름은 위 상수에서만 온다 — 요청 값이 섞이는 자리가 없다.
  const parts = referrers.map(([table, column]) => `SELECT 1 FROM ${table} WHERE ${column} = $1::bigint`);
  const rows = await prisma.$queryRawUnsafe<{ total: bigint }[]>(
    `SELECT count(*) AS total FROM (SELECT 1 FROM (${parts.join(' UNION ALL ')}) refs LIMIT $2::bigint) capped`,
    id,
    REFERENCE_TAKE + excluded,
  );
  return Number(rows[0]?.total ?? 0) - excluded;
}

/** 여러 행을 한 번에 센다. 행마다 `REFERENCE_TAKE` 에서 멈춘다. */
export async function countReferencesMany(
  prisma: Pick<PrismaService, '$queryRawUnsafe'>,
  referrers: readonly Referrer[],
  ids: readonly bigint[],
): Promise<Map<bigint, number>> {
  if (ids.length === 0) return new Map();
  const parts = referrers.map(([table, column]) => `SELECT 1 FROM ${table} WHERE ${column} = ids.id`);
  const rows = await prisma.$queryRawUnsafe<{ id: bigint; total: bigint }[]>(
    `SELECT ids.id, (SELECT count(*) FROM (SELECT 1 FROM (${parts.join(' UNION ALL ')}) refs LIMIT $2::bigint) capped) AS total
       FROM unnest($1::bigint[]) AS ids(id)`,
    ids,
    REFERENCE_TAKE,
  );
  return new Map(rows.map((row) => [row.id, Number(row.total)]));
}
