import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';
import { ShopfloorReceiptService } from '../shopfloor-receipt/shopfloor-receipt.service';
import { ReplenishmentArrivalService } from './replenishment-arrival.service';

/** `list()` 가 부르는 만큼만 답하는 prisma 스텁 — 목록 SQL 을 잡아 둔다. */
function listStub() {
  const sqls: string[] = [];
  const prisma = {
    plant: { findUnique: async () => ({ timezone_code: 'Asia/Ho_Chi_Minh' }) },
    /* 태그 템플릿으로 불린다 — 받은 조각으로 SQL 을 다시 맞춘다. */
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const { sql } = Prisma.sql(strings, ...values);
      sqls.push(sql);
      return sql.includes('count(*)') ? [{ total: 0 }] : [];
    },
    goods_issue_line: { findMany: async () => [] },
  };
  return { prisma: prisma as unknown as PrismaService, sqls };
}

const orderOf = (sqls: string[]): string => {
  const list = sqls.find((sql) => sql.includes('ORDER BY')) ?? '';
  return list.slice(list.indexOf('ORDER BY'), list.indexOf('LIMIT')).replace(/\s+/g, ' ').trim();
};

describe('ReplenishmentArrivalService', () => {
  it('출고일시 정렬(#472) — 기본은 오래된순, issuedAt,desc 면 최신순(같은 시각은 PK 같은 방향)', async () => {
    const run = async (sort?: string): Promise<string> => {
      const { prisma, sqls } = listStub();
      await new ReplenishmentArrivalService(prisma, {} as ShopfloorReceiptService).list({ plantId: 1, sort });
      return orderOf(sqls);
    };
    expect(await run()).toBe('ORDER BY gi.issued_at, gi.goods_issue_id');
    expect(await run('issuedAt,asc')).toBe('ORDER BY gi.issued_at, gi.goods_issue_id');
    expect(await run('issuedAt,desc')).toBe('ORDER BY gi.issued_at DESC, gi.goods_issue_id DESC');
  });
});
