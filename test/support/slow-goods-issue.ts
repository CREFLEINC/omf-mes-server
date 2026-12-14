import { PrismaService } from '../../src/prisma/prisma.service';

/**
 * 출고 헤더 INSERT 마다 `seconds` 초 쉬게 하고 `run` 을 부른 뒤 걷는다 — 출고 트랜잭션이 멱등 기록의 기본 제한(5초)을 넘기는 현장을 만든다.
 * 일꾼마다 복사 DB 라 다른 묶음에 새지 않는다.
 */
export async function withSlowGoodsIssue(prisma: PrismaService, seconds: number, run: () => Promise<void>): Promise<void> {
  await prisma.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION public.e2e_slow_goods_issue() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${String(seconds)}); RETURN NEW; END $$`,
  );
  await prisma.$executeRawUnsafe(
    'CREATE TRIGGER e2e_slow_goods_issue AFTER INSERT ON logistics.goods_issue FOR EACH ROW EXECUTE FUNCTION public.e2e_slow_goods_issue()',
  );
  try {
    await run();
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_slow_goods_issue ON logistics.goods_issue');
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS public.e2e_slow_goods_issue()');
  }
}
