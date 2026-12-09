import { Prisma } from '@prisma/client';

import { ShipmentAllocationRow, shipmentLotAllocationView } from './shipment-allocation-view';

/**
 * ⭐⭐ 이 spec 이 널 정책의 «유일한» 그물이다 — `omitEmpty` 는 e2e 로는 반증되지 않는다
 * (README §6-3 ⑹) — `JSON.stringify` 가 `undefined` 키를 이미 떨어뜨려, HTTP 응답만 보면
 * `omitEmpty` 를 지워도 한 글자도 안 바뀐다. ③b 가 이 자리를 빠뜨려 Major 를 받았다.
 */

function row(overrides: Partial<ShipmentAllocationRow> = {}): ShipmentAllocationRow {
  return {
    shipment_lot_allocation_id: 901n,
    shipment_id: 101n,
    shipment_line_id: 201n,
    item_id: 41n,
    item_code: 'ABC-123',
    item_name: '샘플 품목',
    lot_id: 61n,
    lot_no: 'LOT-0001',
    warehouse_id: 31n,
    allocated_qty: new Prisma.Decimal(120),
    uom_id: 21n,
    ...overrides,
  };
}

describe('ShipmentLotAllocation 뷰', () => {
  it('lotNo 는 값이 없으면 키를 생략한다', () => {
    const noLot = shipmentLotAllocationView(row({ lot_no: null }), true);
    expect(noLot).not.toHaveProperty('lotNo');
    const withLot = shipmentLotAllocationView(row({ lot_no: 'LOT-0002' }), true);
    expect(withLot.lotNo).toBe('LOT-0002');
  });

  it('oqcPassed 는 호출자가 넘긴 값을 그대로 싣는다', () => {
    expect(shipmentLotAllocationView(row(), true).oqcPassed).toBe(true);
    expect(shipmentLotAllocationView(row(), false).oqcPassed).toBe(false);
  });
});
