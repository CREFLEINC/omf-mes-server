import { assertScoped, balanceRowsQuery, parseBalanceSort } from './balance-query';

describe('inventory balance scope', () => {
  it('accepts a location-only mobile hopper query and binds that location', () => {
    const filters = { locationId: 4, today: '2026-09-12', includeZero: false, heldOnly: false };
    expect(() => assertScoped(filters)).not.toThrow();
    const query = balanceRowsQuery('LOT', filters);
    expect(query.sql).toContain('b.location_id = ');
    expect(query.params).toContain(4);
  });

  it('continues to reject an unscoped inventory query', () => {
    expect(() => assertScoped({})).toThrow();
  });
});

describe('inventory balance availability follows the LOT judgment (omf-all-around#302)', () => {
  const filters = { warehouseId: 1, today: '2026-11-18', includeZero: false, heldOnly: false };

  it('counts LOT rows as available only when the LOT is NORMAL and the row is not stamped DEFECTIVE', () => {
    const { sql } = balanceRowsQuery('LOT', filters);
    expect(sql).toContain("WHEN b.lot_id IS NULL THEN b.quality_status_code = 'NORMAL'");
    expect(sql).toContain("ELSE l.status_code = 'NORMAL' AND b.quality_status_code IN ('NORMAL', 'INSPECTION_PENDING')");
  });

  it('filters the quality of LOT-judged rows by the LOT judgment', () => {
    const { sql } = balanceRowsQuery('ITEM', { ...filters, qualityStatusCode: 'NORMAL' });
    const judged = "(CASE WHEN b.lot_id IS NOT NULL AND b.quality_status_code IN ('NORMAL', 'INSPECTION_PENDING') THEN l.status_code";
    expect(sql).toContain(`${judged}\n  ELSE b.quality_status_code END) = $`);
  });
});

describe('inventory balance scope by item type and pending disposition (omf-all-around#375)', () => {
  const filters = { warehouseId: 1, today: '2026-12-02', includeZero: false, heldOnly: false };

  it('leaves the query unchanged when neither new filter is given', () => {
    const { sql } = balanceRowsQuery('LOT', filters);
    expect(sql).not.toContain('item_type_code');
    expect(sql).not.toContain('quality.disposition_decision');
  });

  it('filters by the item master type regardless of LOT and binds the types as one array', () => {
    const { sql, params } = balanceRowsQuery('LOT', { ...filters, itemTypeCode: ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL'] });
    expect(sql).toMatch(/i\.item_type_code = ANY\(\$\d+::text\[\]\)/);
    expect(params).toContainEqual(['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL']);
  });

  it('keeps only rows whose LOT has a pending disposition', () => {
    const { sql } = balanceRowsQuery('LOT', { ...filters, actionPendingOnly: true });
    expect(sql).toContain('pnl.lot_id = b.lot_id');
  });
});

describe('inventory balance sort direction (omf-all-around#379)', () => {
  it('keeps the column default when no direction is given', () => {
    expect(parseBalanceSort('itemCode')).toEqual({ field: 'itemCode', descending: false });
    expect(parseBalanceSort('onHandQty')).toEqual({ field: 'onHandQty', descending: true });
    expect(parseBalanceSort('lastTransactionAt')).toEqual({ field: 'lastTransactionAt', descending: true });
    // 선입선출 순서 — 먼저 등록한 LOT 이 앞이다.
    expect(parseBalanceSort('lotCreatedAt')).toEqual({ field: 'lotCreatedAt', descending: false });
  });

  it('follows an explicit ,asc or ,desc', () => {
    expect(parseBalanceSort('itemCode,desc')).toEqual({ field: 'itemCode', descending: true });
    expect(parseBalanceSort('lastTransactionAt,asc')).toEqual({ field: 'lastTransactionAt', descending: false });
  });

  it('rejects unknown columns and directions', () => {
    expect(parseBalanceSort('itemName')).toBeNull();
    expect(parseBalanceSort('itemCode,up')).toBeNull();
  });
});
