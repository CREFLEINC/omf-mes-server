import { Prisma } from '@prisma/client';

import { labelQtyChangedSql, lotAdjustedQtySql, materialLabelQtyChangedLotIds } from './material-lot-label-qty';

/** omf-all-around#458 — 라벨 수량에 더하는 재고 조정 증감과 「수량 변경」 판정. */
describe('material-lot-label-qty #458', () => {
  const text = (sql: Prisma.Sql): string => sql.strings.join('?');

  it('조정 증감은 원장에 반영된(POSTED · 원장 줄 있음) 전표만 더한다 — 등록만 한 조정은 빠진다', () => {
    const sql = text(lotAdjustedQtySql('l'));

    expect(sql).toContain("a.status_code = 'POSTED'");
    expect(sql).toContain('al.inventory_transaction_line_id IS NOT NULL');
    expect(sql).toContain('al.lot_id = l.lot_id');
  });

  it('수량 변경은 인쇄 실패를 뺀 마지막 라벨 뒤에 원장 줄이 생긴 조정이 있을 때다 — 라벨이 없으면 조정만 있어도 참', () => {
    const sql = text(labelQtyChangedSql('l', Prisma.sql`'MATERIAL_LOT_LABEL'`));

    expect(sql).toContain("a.status_code = 'POSTED'");
    expect(sql).toContain('t.created_at > COALESCE');
    expect(sql).toContain("d.print_outcome_code IS DISTINCT FROM 'FAILED'");
    expect(sql).toContain("'-infinity'::timestamptz");
  });

  it('LOT 이 없으면 묻지 않고, 참인 LOT id 만 모은다', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([{ lot_id: 7n }]);

    await expect(materialLabelQtyChangedLotIds({ $queryRaw } as never, [])).resolves.toEqual(new Set());
    expect($queryRaw).not.toHaveBeenCalled();
    await expect(materialLabelQtyChangedLotIds({ $queryRaw } as never, [7n, 8n, 7n])).resolves.toEqual(new Set([7n]));
  });
});
