import { IF_MAT_MOVE, IF_OTHER_ISSUE } from '../outbox';
import { stockSendInterfaces } from './erp-stock-send';

const leave = { fromWarehouseId: 10 };
const across = { fromWarehouseId: 10, toWarehouseId: 11 };
const within = { fromWarehouseId: 10, toWarehouseId: 10 };
const arrive = { toWarehouseId: 10 };

describe('ERP 재고 송신 — 넣을 인터페이스', () => {
  it('창고에서 빠지기만 하는 줄이면 기타출고', () => {
    expect(stockSendInterfaces('GOODS_ISSUE', [leave])).toEqual([IF_OTHER_ISSUE]);
    expect(stockSendInterfaces('INVENTORY_ADJUSTMENT', [leave])).toEqual([IF_OTHER_ISSUE]);
    expect(stockSendInterfaces('CLOSE_FILL', [leave])).toEqual([IF_OTHER_ISSUE]);
  });

  it('다른 창고로 가는 줄이면 재고이동', () => {
    expect(stockSendInterfaces('STOCK_TRANSFER', [across])).toEqual([IF_MAT_MOVE]);
    expect(stockSendInterfaces('GOODS_ISSUE', [across])).toEqual([IF_MAT_MOVE]);
  });

  it('두 모양이 섞이면 둘 다', () => {
    expect(stockSendInterfaces('GOODS_ISSUE', [across, leave])).toEqual([IF_OTHER_ISSUE, IF_MAT_MOVE]);
  });

  it('같은 창고 안 이동·입고만 있으면 넣지 않는다 — id 가 number·bigint 로 섞여도 같은 창고다', () => {
    expect(stockSendInterfaces('STOCK_TRANSFER', [within])).toEqual([]);
    expect(stockSendInterfaces('STOCK_TRANSFER', [{ fromWarehouseId: 10n, toWarehouseId: 10 }])).toEqual([]);
    expect(stockSendInterfaces('INVENTORY_ADJUSTMENT', [arrive])).toEqual([]);
  });

  it('LOT 분할·재공 투입·실적·입고·반납 유형은 모양이 맞아도 넣지 않는다', () => {
    for (const type of ['LOT_SPLIT', 'IN_PROCESS_INPUT', 'PRODUCTION_OUTPUT', 'GOODS_RECEIPT', 'MATERIAL_RETURN', 'CLOSE_PRODUCTION_LOT_RETURN']) {
      expect(stockSendInterfaces(type, [leave, across])).toEqual([]);
    }
  });
});
