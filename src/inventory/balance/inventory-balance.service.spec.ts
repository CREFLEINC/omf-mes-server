import { sorter } from './inventory-balance.service';

type Row = Parameters<ReturnType<typeof sorter>>[0];

const row = (over: Partial<Row>): Row =>
  ({
    itemCode: 'IT-1', lotNo: null, locationCode: null, onHandQty: 5,
    itemId: 1, ownershipTypeCode: 'OWNED', ownerPartnerId: null, lotId: null, warehouseId: null, locationId: null,
    ...over,
  }) as Row;

describe('inventory balance order of rows that share every code', () => {
  // 소유 구분만 다른 줄 — SQL 이 묶는 키 순서(오름차순 · 없으면 뒤)로 내리던 순서를 그대로 지킨다.
  const shuffled = (): Row[] => [
    row({ ownershipTypeCode: 'OWNED' }),
    row({ ownershipTypeCode: 'CONSIGNMENT', ownerPartnerId: null }),
    row({ ownershipTypeCode: 'CONSIGNMENT', ownerPartnerId: 7 }),
  ];
  const keysOf = (rows: Row[]) => rows.map((r) => `${r.ownershipTypeCode}/${String(r.ownerPartnerId)}`);
  const expected = ['CONSIGNMENT/7', 'CONSIGNMENT/null', 'OWNED/null'];

  it('orders them by the grouping key when no sort is given', () => {
    expect(keysOf(shuffled().sort(sorter(undefined)))).toEqual(expected);
  });

  it('keeps the same order among equal values of the chosen column, in either direction', () => {
    expect(keysOf(shuffled().sort(sorter({ field: 'onHandQty', descending: true })))).toEqual(expected);
    expect(keysOf(shuffled().sort(sorter({ field: 'onHandQty', descending: false })))).toEqual(expected);
  });
});
