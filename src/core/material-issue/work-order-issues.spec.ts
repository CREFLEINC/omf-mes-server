import { Prisma } from '@prisma/client';

import { workOrderIssueLines } from './work-order-issues';

/** `$queryRaw` 태그 호출을 받아 SQL 본문·값을 남기는 가짜. */
function fakeDb(rows: unknown[] = []) {
  const calls: Prisma.Sql[] = [];
  const db = {
    $queryRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(Prisma.sql(strings, ...values));
      return Promise.resolve(rows);
    }),
  };
  return { db: db as unknown as Pick<Prisma.TransactionClient, '$queryRaw'>, calls };
}
const text = (sql: Prisma.Sql) => sql.sql.replace(/\s+/g, ' ');

describe('W/O 귀속 출고 공용 조회 (피처 020 T007 · R-5)', () => {
  it('T007 전기(POSTED)·취소 안 됨·W/O 요청(WORK_ORDER)만 — 보충 요청 출고는 빠진다', async () => {
    const { db, calls } = fakeDb();
    await workOrderIssueLines(db, 7n);
    const sql = text(calls[0]);
    expect(sql).toContain("gi.status_code = 'POSTED' AND gi.cancelled_at IS NULL");
    expect(sql).toContain("mir.request_type_code = 'WORK_ORDER' AND mir.work_order_id IS NOT NULL");
    expect(sql).toContain('mir.work_order_id = ?');
    expect(calls[0].values).toEqual([7n]);
  });

  it('T007 LOT 필터 — 주면 그 LOT 만, 빈 목록이면 묻지 않는다', async () => {
    const { db, calls } = fakeDb();
    await workOrderIssueLines(db, 7n, { lotIds: [3n, 3n, 4n] });
    expect(text(calls[0])).toContain('gil.lot_id = ANY(?::bigint[])');
    expect(calls[0].values).toEqual([7n, [3n, 4n]]);
    expect(await workOrderIssueLines(db, 7n, { lotIds: [] })).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('T007 출고 시각 순(같으면 줄 id 순)으로 읽고 수량을 Decimal 로 바꾼다', async () => {
    const at = new Date('2026-11-30T01:00:00.000Z');
    const { db, calls } = fakeDb([{
      goods_issue_line_id: 11n, item_id: 1n, lot_id: 3n, lot_no: 'A-LOT1', lot_uom_id: 9n, lot_type_code: 'MATERIAL', issue_qty: '120', uom_id: 9n, issued_at: at,
    }]);
    const rows = await workOrderIssueLines(db, 7n);
    expect(text(calls[0])).toContain('ORDER BY gi.issued_at, gil.goods_issue_line_id');
    expect(rows).toEqual([{
      goodsIssueLineId: 11n, itemId: 1n, lotId: 3n, lotNo: 'A-LOT1', lotUomId: 9n, lotTypeCode: 'MATERIAL', qty: new Prisma.Decimal(120), uomId: 9n, issuedAt: at,
    }]);
  });
});
