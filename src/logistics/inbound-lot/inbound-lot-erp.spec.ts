import { Prisma } from '@prisma/client';

import { OrderAgeAllocation, revivedLines, sharesByOrderAge } from './inbound-lot-erp';

const d = (value: number): Prisma.Decimal => new Prisma.Decimal(value);

function allocation(id: number, orderDate: string, purchaseOrderNo: string, lineNo: number, qty: number): OrderAgeAllocation {
  return { purchaseOrderLineId: BigInt(id), orderDate, purchaseOrderNo, lineNo, qty: d(qty) };
}

function filled(qty: number, allocations: OrderAgeAllocation[]): [number, number][] {
  return [...sharesByOrderAge(d(qty), allocations)].map(([lineId, share]) => [Number(lineId), share.toNumber()]);
}

describe('sharesByOrderAge — 최종 마감 ERP 구매입고 몫(omf-all-around#265)', () => {
  it('배정을 만든 순서와 달라도 발주일 → P/O 번호 → 라인 번호 순으로 채운다', () => {
    const allocations = [
      allocation(4, '2026-11-02', 'PO-A', 1, 10),
      allocation(3, '2026-11-01', 'PO-B', 1, 10),
      allocation(2, '2026-11-01', 'PO-A', 2, 10),
      allocation(1, '2026-11-01', 'PO-A', 1, 10),
    ];
    expect(filled(25, allocations)).toEqual([[1, 10], [2, 10], [3, 5], [4, 0]]);
  });

  it('입고 합이 배정 합보다 적으면 뒤 라인부터 덜 받는다', () => {
    const allocations = [allocation(1, '2026-10-01', 'PO-OLD', 1, 60), allocation(2, '2026-11-01', 'PO-NEW', 1, 40)];
    expect(filled(70, allocations)).toEqual([[1, 60], [2, 10]]);
    expect(filled(0, allocations)).toEqual([[1, 0], [2, 0]]);
  });

  it('입고 합이 배정 합보다 많으면 남는 양은 어느 라인에도 가지 않는다', () => {
    const allocations = [allocation(1, '2026-10-01', 'PO-OLD', 1, 60), allocation(2, '2026-11-01', 'PO-NEW', 1, 40)];
    expect(filled(130, allocations)).toEqual([[1, 60], [2, 40]]);
  });
});

describe('revivedLines — 불량창고로 받았다가 재등록으로 살아난 양(사용자 결정 2026-12-25)', () => {
  const qtys = (defectReceived: number, reinstated: number[]): number[] =>
    revivedLines(d(defectReceived), reinstated.map((qty) => ({ receiptQty: d(qty), uomId: 1n }))).map((line) => line.receiptQty.toNumber());

  it('재등록한 양을 그대로 세되 불량창고로 받은 양을 넘지 않는다 — 일반 창고로 받았다가 불량창고를 거쳐 온 양은 입고가 이미 셌다', () => {
    expect(qtys(10, [4, 6])).toEqual([4, 6]);
    expect(qtys(10, [4])).toEqual([4]);
    expect(qtys(10, [8, 8])).toEqual([8, 2]);
    expect(qtys(0, [10])).toEqual([]);
  });
});
