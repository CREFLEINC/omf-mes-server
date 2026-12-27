import { PrismaService } from '../../prisma/prisma.service';
import { StepOutcome } from './retention-purge';

/** 한 해 전 같은 때와 견줄 수 있을 만큼. */
const RETENTION_DAYS = 400;

/**
 * 표마다 지금 크기(색인 포함)와 줄 수를 적고 오래된 기록을 지운다. 월별 칸은 부모 표 한 줄로 합친다.
 * 줄 수는 postgres 통계의 어림값이다 — 표를 읽지 않아 자료가 늘어도 빠르다.
 */
export async function recordTableSizes(prisma: PrismaService): Promise<StepOutcome> {
  try {
    const count = await prisma.$executeRaw`
      INSERT INTO app.table_size_daily (measured_at, table_name, total_bytes, live_rows, dead_rows)
      SELECT now(), n.nspname || '.' || coalesce(parent.relname, c.relname), sum(pg_total_relation_size(c.oid)),
             coalesce(sum(s.n_live_tup), 0), coalesce(sum(s.n_dead_tup), 0)
        FROM pg_class c
        LEFT JOIN pg_inherits i ON i.inhrelid = c.oid
        LEFT JOIN pg_class parent ON parent.oid = i.inhparent
        JOIN pg_namespace n ON n.oid = coalesce(parent.relnamespace, c.relnamespace)
        LEFT JOIN pg_stat_all_tables s ON s.relid = c.oid
       WHERE c.relkind = 'r' AND c.relpersistence = 'p' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       GROUP BY 1, 2`;
    await prisma.$executeRaw`DELETE FROM app.table_size_daily WHERE measured_at < now() - make_interval(days => ${RETENTION_DAYS}::int)`;
    return { count };
  } catch (error) {
    return { count: 0, failure: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
  }
}
