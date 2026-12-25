import { Prisma } from '@prisma/client';

import { uncoveredWorkOrders } from './replenishment-demand';

const demand = (workOrderId: bigint, qty: number) => ({ workOrderId, productionDate: '2026-12-28', qty: new Prisma.Decimal(qty) });
const uncovered = (covered: number, ...demands: ReturnType<typeof demand>[]) => uncoveredWorkOrders(demands, new Prisma.Decimal(covered));

describe('덮지 못한 W/O — 앞 W/O 부터 가용 + 들어오는 중으로 덮는다', () => {
  it('딱 맞게 덮인 W/O 는 빼고, 일부만 덮인 W/O 부터 뒤의 W/O 를 모두 낸다', () => {
    expect(uncovered(25, demand(1n, 20), demand(2n, 10), demand(3n, 1))).toEqual([2n, 3n]);
    expect(uncovered(30, demand(1n, 20), demand(2n, 10), demand(3n, 1))).toEqual([3n]);
    expect(uncovered(31, demand(1n, 20), demand(2n, 10), demand(3n, 1))).toEqual([]);
  });

  it('같은 W/O 의 줄이 여럿이면 한 번 · 가용이 음수여도 모두 낸다', () => {
    expect(uncovered(5, demand(1n, 10), demand(1n, 10), demand(2n, 10))).toEqual([1n, 2n]);
    expect(uncovered(-5, demand(1n, 10))).toEqual([1n]);
  });
});
