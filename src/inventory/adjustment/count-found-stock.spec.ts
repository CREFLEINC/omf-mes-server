import { FoundLot, NO_STATUS_MESSAGE, foundStockStatus } from './count-found-stock';

const lot = (over: Partial<FoundLot> = {}): FoundLot => ({
  lot_id: 1n, lot_no: 'M1', lot_type_code: 'MATERIAL', status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE', ...over,
});

describe('foundStockStatus — 실사에서 처음 발견된 LOT 의 재고 상태(#536)', () => {
  it.each([
    ['NORMAL', 'NORMAL', 'AVAILABLE'],
    ['INSPECTION_PENDING', 'INSPECTION_PENDING', 'AVAILABLE'],
    ['DEFECTIVE', 'DEFECTIVE', 'ON_HOLD'],
    ['SCRAPPED', 'DEFECTIVE', 'ON_HOLD'],
  ])('LOT 판정 %s → %s / %s', (status_code, qualityStatusCode, inventoryStatusCode) => {
    expect(foundStockStatus(lot({ status_code }))).toEqual({ qualityStatusCode, inventoryStatusCode });
  });

  it('생애 칸이 빈 LOT 도 받는다', () => {
    expect(foundStockStatus(lot({ lifecycle_status_code: null }))).toMatchObject({ inventoryStatusCode: 'AVAILABLE' });
  });

  it('아직 입하 · 생산되지 않았거나 폐기된 LOT 은 까닭을 돌려준다', () => {
    expect(foundStockStatus(lot({ lifecycle_status_code: 'WAITING' }))).toBe('아직 입하되지 않은 LOT입니다. (LOT M1)');
    expect(foundStockStatus(lot({ lifecycle_status_code: 'VOIDED' }))).toBe('폐기된 LOT입니다. (LOT M1)');
    expect(foundStockStatus(lot({ lot_type_code: 'PRODUCTION', lifecycle_status_code: 'WAITING' }))).toBe(NO_STATUS_MESSAGE);
    expect(foundStockStatus(undefined)).toBe(NO_STATUS_MESSAGE);
  });
});
