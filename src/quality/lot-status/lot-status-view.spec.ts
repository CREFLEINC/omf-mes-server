import { LotStatusRow, lotStatusView } from './lot-status-view';

const row = (over: Partial<LotStatusRow>): LotStatusRow => ({
  lot_id: 1n, lot_no: 'LOT-1', item_id: 2n, lot_type_code: 'MATERIAL', status_code: 'HOLD', version_no: 1,
  warehouse_id: 3n, location_id: 4n, on_hand_qty: '0', uom_id: 5n, open_hold_count: 2,
  fully_held: false, partial_hold_qty: '120', latest_transition_at: null, latest_reason_code: null,
  inbound_lot_id: null, inbound_lot_no: null, ...over,
});

describe('lotStatusView — 사용 가능 수량(omf-all-around#451)', () => {
  it('보유 100 · 보류 80 + 20 이면 사용 가능 0', () => {
    expect(lotStatusView(row({ on_hand_qty: '100', partial_hold_qty: '100' }))).toMatchObject({
      onHandQty: 100, heldQty: 100, availableQty: 0,
    });
  });

  it('재고가 0 으로 줄어 보류 합이 보유를 넘어도 사용 가능은 0 밑으로 보이지 않는다 — 보류 수량은 기록 그대로', () => {
    expect(lotStatusView(row({ on_hand_qty: '0', partial_hold_qty: '120' }))).toMatchObject({
      onHandQty: 0, heldQty: 120, availableQty: 0,
    });
  });
});
