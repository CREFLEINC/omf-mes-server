import { Prisma } from '@prisma/client';

import { PickingAllocation } from './allocation';
import { allocateStock } from './picking-generation';

const D = (n: number) => new Prisma.Decimal(n);

function stockDb(balances: object[], lines: object[]) {
  const pickingLines = jest.fn().mockResolvedValue(lines);
  const db = {
    $queryRaw: jest.fn().mockResolvedValue([{ lot_ids: null, cut: false }]),
    inventory_balance: { findMany: jest.fn().mockResolvedValue(balances) },
    item: { findMany: jest.fn().mockResolvedValue([]) },
    picking_line: { findMany: pickingLines },
  } as unknown as Prisma.TransactionClient;
  return { db, pickingLines };
}

const row = (lotId: bigint, qty: number, created: string, locationId = 1n) => ({
  warehouse_id: 9n, location_id: locationId, lot_id: lotId, item_id: 5n, uom_id: 2n, available_qty: D(qty),
  lot: { expiry_date: null, created_at: new Date(created) },
});
const openLine = (lotId: bigint, planned: number, picked: number, locationId = 1n) => ({
  lot_id: lotId, location_id: locationId, uom_id: 2n, planned_qty: D(planned), picked_qty: D(picked),
});
const need = (qty: number) => ({ plantId: 3n, warehouseId: 9n, demands: [{ lineNo: 1, itemId: 5n, uomId: 2n, qty: D(qty) }] });
const planned = (allocation: PickingAllocation) =>
  allocation.orders.flatMap((order) => order.lines.map((line) => [line.lotId, line.locationId, line.plannedQty.toNumber()]));

describe('allocateStock — 열린 지시가 잡아 둔 LOT 양 (사용자 결정 2026-12-21)', () => {
  it('subtracts what open orders planned but have not picked yet, so the next LOT takes the rest', async () => {
    const { db, pickingLines } = stockDb([row(1n, 950, '2026-12-01'), row(2n, 1000, '2026-12-02')], [openLine(1n, 75, 0)]);
    expect(planned(await allocateStock(db, need(950)))).toEqual([[1n, 1n, 875], [2n, 1n, 75]]);
    expect(pickingLines).toHaveBeenCalledWith(expect.objectContaining({
      where: { lot_id: { in: [1n, 2n] }, picking_order: { status_code: 'REGISTERED', item_level: false } },
    }));
  });

  it('counts only planned minus picked, because picked qty is already out of available', async () => {
    const { db } = stockDb([row(1n, 950, '2026-12-01'), row(2n, 1000, '2026-12-02')], [openLine(1n, 75, 75), openLine(1n, 75, 25)]);
    expect(planned(await allocateStock(db, need(950)))).toEqual([[1n, 1n, 900], [2n, 1n, 50]]);
  });

  it('never lets an over-picked line free up another line hold', async () => {
    const { db } = stockDb([row(1n, 950, '2026-12-01'), row(2n, 1000, '2026-12-02')], [openLine(1n, 10, 30), openLine(1n, 50, 0)]);
    expect(planned(await allocateStock(db, need(950)))).toEqual([[1n, 1n, 900], [2n, 1n, 50]]);
  });

  it('holds a slot per location and eats its balance rows in order', async () => {
    const { db } = stockDb(
      [row(1n, 30, '2026-12-01', 1n), row(1n, 40, '2026-12-01', 1n), row(1n, 100, '2026-12-01', 2n)],
      [openLine(1n, 50, 0, 1n)],
    );
    expect(planned(await allocateStock(db, need(120)))).toEqual([[1n, 1n, 20], [1n, 2n, 100]]);
  });

  it('leaves the lines of its own order out, so a whole-lot preview can re-plan its own LOT', async () => {
    const { db, pickingLines } = stockDb([row(1n, 100, '2026-12-01')], []);
    expect(planned(await allocateStock(db, { ...need(100), ownPickingOrderId: 7n }))).toEqual([[1n, 1n, 100]]);
    expect(pickingLines).toHaveBeenCalledWith(expect.objectContaining({
      where: { lot_id: { in: [1n] }, picking_order: { status_code: 'REGISTERED', item_level: false }, picking_order_id: { not: 7n } },
    }));
  });

  it('reports a shortage when every LOT is already held', async () => {
    const { db } = stockDb([row(1n, 100, '2026-12-01')], [openLine(1n, 100, 0)]);
    expect(await allocateStock(db, need(10))).toEqual({ orders: [], shortages: [{ requestLineNo: 1, itemId: 5n, shortQty: D(10) }] });
  });

  it('reads every LOT again when the early ones are held and cannot cover the request', async () => {
    const { db } = stockDb([], [openLine(1n, 100, 0)]);
    const lots = [row(1n, 100, '2026-12-01'), row(2n, 100, '2026-12-02')];
    Object.assign(db, {
      $queryRaw: jest.fn().mockResolvedValue([{ lot_ids: [1n], cut: true }]),
      inventory_balance: { findMany: ({ where }: { where: { lot_id?: object } }) => Promise.resolve(where.lot_id === undefined ? lots : lots.slice(0, 1)) },
    });
    expect(planned(await allocateStock(db, need(50)))).toEqual([[2n, 1n, 50]]);
  });
});
