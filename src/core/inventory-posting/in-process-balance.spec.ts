import { Prisma } from '@prisma/client';

import { InProcessRow, inProcessQty, takeInProcess } from './in-process-balance';

const row = (quality: string, qty: number): InProcessRow => ({
  endpoint: { warehouseId: 1, locationId: 10, qualityStatusCode: quality, inventoryStatusCode: 'AVAILABLE' },
  availableQty: new Prisma.Decimal(qty),
});
const qtys = (takes: { qty: Prisma.Decimal }[] | null) => takes?.map((take) => take.qty.toNumber()) ?? null;

describe('재공 재고 덜어 내기', () => {
  it('앞 행부터 덜고, 한 행으로 모자라면 다음 행으로 넘어간다', () => {
    const rows = [row('INSPECTION_PENDING', 4), row('NORMAL', 6)];

    const takes = takeInProcess(rows, new Prisma.Decimal(7));

    expect(qtys(takes)).toEqual([4, 3]);
    expect(takes?.map((take) => take.from.qualityStatusCode)).toEqual(['INSPECTION_PENDING', 'NORMAL']);
    expect(inProcessQty(rows).toNumber()).toBe(3);
  });

  it('같은 행들에서 이어 덜면 앞에서 던 만큼은 다시 쓰지 못한다', () => {
    const rows = [row('NORMAL', 10)];

    expect(qtys(takeInProcess(rows, new Prisma.Decimal(6)))).toEqual([6]);
    expect(takeInProcess(rows, new Prisma.Decimal(5))).toBeNull();
    expect(qtys(takeInProcess(rows, new Prisma.Decimal(4)))).toEqual([4]);
  });

  it('모자라면 null 이고 일부만 덜어 내지 않는다', () => {
    const rows = [row('NORMAL', 3)];

    expect(takeInProcess(rows, new Prisma.Decimal(3.5))).toBeNull();
    expect(inProcessQty(rows).toNumber()).toBe(3);
    expect(takeInProcess(undefined, new Prisma.Decimal(1))).toBeNull();
  });
});
