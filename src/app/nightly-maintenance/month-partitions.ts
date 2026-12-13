import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { StepOutcome } from './retention-purge';

/** 이번 달부터 3달 뒤까지 — 잠금 대기로 며칠 못 만들어도 칸이 모자라기 전에 다시 할 여유가 된다. */
const MONTHS_AHEAD = 3;
const PARENTS = ['inventory.inventory_transaction', 'audit.audit_event'] as const;
const TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 5_000 };

interface DefaultRows {
  rows: number;
  first: string | null;
  last: string | null;
}

/**
 * 재고 거래·감사 기록의 월별 칸을 3달 앞까지 만들고(성능 #1395 2-2b), DEFAULT 칸에 행이 있으면 경고한다.
 * 먼 미래 business_date 는 막지 않고 DEFAULT 로 받는다(사용자 결정) — 그 달 칸은 함수가 건너뛰므로 사람이 보게 경고로 남긴다.
 * 함수의 RAISE WARNING 은 Prisma 가 앱 로그로 넘기지 않아 DEFAULT 를 직접 센다.
 * 표마다 한 트랜잭션 — 한 표가 잠금 대기에 걸려도 다른 표는 한다.
 */
export async function ensureMonthPartitions(prisma: PrismaService): Promise<StepOutcome> {
  let count = 0;
  const details: string[] = [];
  const warnings: string[] = [];
  const failures: string[] = [];
  for (const parent of PARENTS) {
    let created = 0;
    try {
      created = await prisma.$transaction(async (tx) => {
        // 칸을 만들 때 `CREATE TABLE … PARTITION OF` 가 부모에 ACCESS EXCLUSIVE 를 잡는다 — 게시 중인 거래를 오래 막지 않게 3초만 기다린다.
        await tx.$queryRaw`SELECT set_config('lock_timeout', '3s', true), set_config('statement_timeout', '10s', true)`;
        const warning = await defaultRowsWarning(tx, parent);
        if (warning !== undefined) warnings.push(warning);
        const rows = await tx.$queryRaw<{ n: number }[]>`
          SELECT app.ensure_month_partitions(${parent}::text::regclass, ${MONTHS_AHEAD}::int) AS n`;
        return rows[0].n;
      }, TRANSACTION_OPTIONS);
    } catch (error) {
      failures.push(`${parent} ${failureOf(error)}`);
    }
    count += created;
    details.push(`${parent} ${String(created)}칸`);
  }
  return {
    count, detail: details.join(' · '), warnings, ...(failures.length > 0 ? { failure: failures.join(' · ') } : {}),
  };
}

async function defaultRowsWarning(tx: Prisma.TransactionClient, parent: string): Promise<string | undefined> {
  const [target] = await tx.$queryRaw<{ part: string | null; key: string }[]>`
    SELECT nullif(p.partdefid, 0)::regclass::text AS part, quote_ident(a.attname) AS key
      FROM pg_partitioned_table p JOIN pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = p.partattrs[0]
     WHERE p.partrelid = ${parent}::text::regclass`;
  if (target?.part == null) return undefined;
  const [found] = await tx.$queryRawUnsafe<DefaultRows[]>(
    `SELECT count(*)::int AS rows, min(${target.key})::text AS first, max(${target.key})::text AS last FROM ${target.part}`);
  if (found.rows === 0) return undefined;
  return `DEFAULT 칸 ${target.part} 에 ${String(found.rows)}행 · ${target.key} ${String(found.first)} ~ ${String(found.last)}`;
}

function failureOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/55P03|lock timeout/.test(text)) return '잠금 대기 3초 넘음(55P03) — 다음 날 다시';
  if (/57014|statement timeout/.test(text)) return '질의 10초 넘음(57014) — 다음 날 다시';
  return text.slice(0, 500);
}
