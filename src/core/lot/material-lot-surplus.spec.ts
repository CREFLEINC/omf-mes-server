import { Prisma } from '@prisma/client';

import { surplusLotIds, type SurplusLot } from './material-lot-surplus';

const d = (value: number): Prisma.Decimal => new Prisma.Decimal(value);
const line = (id: number, ordered: number, received: number) => ({ purchaseOrderLineId: BigInt(id), orderedQty: d(ordered), receivedQty: d(received) });
const lot = (lineId: number, lotId: number, qty: number, unprinted = true): SurplusLot => ({
  purchaseOrderLineId: BigInt(lineId), lotId: BigInt(lotId), qty: d(qty), unprinted,
});

describe('surplusLotIds — 남은 양을 넘는 미출력 LOT(omf-all-around#494 S-1)', () => {
  it('몫이 남은 양 이하면 고르지 않는다', () => {
    expect(surplusLotIds([line(1, 200, 100)], [lot(1, 11, 100)])).toEqual([]);
  });

  it('넘는 만큼 준 차례(최근 것부터)로 고르고, 출력된 것은 건너뛴다', () => {
    expect(surplusLotIds([line(1, 200, 100)], [lot(1, 12, 100, false), lot(1, 11, 100)])).toEqual([11n]);
  });

  it('넘는 양이 LOT 하나보다 작아도 통째로 고른다 — 넘는 양이 남아 있는 동안만', () => {
    expect(surplusLotIds([line(1, 150, 0)], [lot(1, 13, 50), lot(1, 12, 100), lot(1, 11, 100)])).toEqual([13n, 12n]);
  });

  it('받은 양이 발주를 넘어도 남은 양은 0 이다 — 초과 허용은 보지 않는다', () => {
    expect(surplusLotIds([line(1, 100, 110)], [lot(1, 11, 100)])).toEqual([11n]);
  });

  it('라인마다 따로 센다 — 다른 라인의 LOT 은 보지 않는다', () => {
    expect(surplusLotIds([line(1, 100, 100), line(2, 100, 0)], [lot(2, 21, 100), lot(1, 11, 100)])).toEqual([11n]);
  });
});
