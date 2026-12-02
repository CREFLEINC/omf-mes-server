import { Prisma } from '@prisma/client';

import { DirectRegistrationLotQueryService } from './direct-registration-lot-query.service';
import { StockDirectRegistrationQueryService } from './stock-direct-registration-query.service';

/** `$queryRaw` 가 받은 SQL 글과 값을 모은다 — 응답은 SQL 모양으로 골라 준다. */
function fakeDb(answer: (sql: string) => unknown[]) {
  const calls: { sql: string; values: unknown[] }[] = [];
  // 태그 템플릿으로 불린다 — 글 조각과 값을 `Prisma.sql` 로 다시 묶어 끼운 조각까지 편다.
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...parts: unknown[]) => {
    const statement = Prisma.sql(strings, ...parts);
    const sql = statement.strings.join('?');
    calls.push({ sql, values: statement.values });
    return answer(sql);
  });
  return { prisma: { $queryRaw } as never, calls };
}

describe('재고 직접 등록 처리 이력 조회 (omf-all-around#376)', () => {
  it('상태별 건수는 상태 거르기와 무관하게 세고, 모르는 상태는 버린다', async () => {
    const { prisma, calls } = fakeDb((sql) => {
      if (sql.includes('GROUP BY 1')) {
        return [{ status: 'PENDING', n: 2n }, { status: 'POSTED', n: 5n }, { status: 'APPROVED', n: 9n }, { status: null, n: 1n }];
      }
      if (sql.includes('AS total')) return [{ total: 2n }];
      return [];
    });
    const result = await new StockDirectRegistrationQueryService(prisma).list({ statusCode: 'PENDING' } as never);
    expect(result.statusCounts).toEqual({ PENDING: 2, REJECTED: 0, POSTED: 5 });
    expect(result.page.total).toBe(2);
    const grouped = calls.find((call) => call.sql.includes('GROUP BY 1'));
    expect(grouped?.values).not.toContain('PENDING');
  });

  it('등록번호 · LOT 번호 검색어의 % _ \\ 는 글자 그대로 찾는다', async () => {
    const { prisma, calls } = fakeDb((sql) => (sql.includes('AS total') ? [{ total: 0n }] : []));
    await new StockDirectRegistrationQueryService(prisma).list({ registrationNo: ' 10%_a ', lotNo: 'M\\1' } as never);
    const values = calls.flatMap((call) => call.values);
    expect(values).toEqual(expect.arrayContaining(['%10\\%\\_a%', '%M\\\\1%']));
  });
});

describe('직접 등록 LOT 라벨 목록 조회 (omf-all-around#376)', () => {
  const answer = (sql: string): unknown[] => (sql.includes('COUNT(*) FILTER') ? [{ total: 0n, unprinted: 3n }] : []);

  it('단말 공장의 직접 등록 LOT 만 보고, 미출력 = 발행 기록 없음 또는 마지막 인쇄 실패', async () => {
    const { prisma, calls } = fakeDb(answer);
    const result = await new DirectRegistrationLotQueryService(prisma).list({ plantId: 2, labelState: 'UNPRINTED' } as never);
    expect(result.unprintedCount).toBe(3);
    const [list] = calls;
    expect(list.sql).toContain('l.plant_id = ?');
    expect(list.values).toEqual(expect.arrayContaining([2n, 'STOCK_DIRECT_REGISTRATION']));
    expect(list.sql).toMatch(/issue_count IS NULL OR last_outcome = \?/);
    expect(list.sql).toContain('posted_at ASC');
  });

  it('출력됨은 미출력 조건의 반대이고 최근 발행이 위, LOT 번호 검색어는 % _ 를 글자로 찾는다', async () => {
    const { prisma, calls } = fakeDb(answer);
    await new DirectRegistrationLotQueryService(prisma).list({ plantId: 2, labelState: 'PRINTED', lotNo: 'A_1%' } as never);
    const [list] = calls;
    expect(list.sql).toMatch(/NOT \(issue_count IS NULL/);
    expect(list.sql).toContain('last_issued_at DESC');
    expect(list.values).toContain('%A\\_1\\%%');
  });
});
