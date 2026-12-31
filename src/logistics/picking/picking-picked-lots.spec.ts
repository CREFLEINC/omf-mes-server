import { Prisma } from '@prisma/client';

import { pickedLots, type PickBagRow, type PickedLotsLine } from './picking-picked-lots';

const d = (value: number) => new Prisma.Decimal(value);
const BOX = 10n;

function line(pickedQty: number): PickedLotsLine {
  return {
    picking_line_id: 1n, lot_id: BOX, location_id: 5n, picked_qty: d(pickedQty),
    lot: { lot_no: 'BOX' }, location: { location_code: 'A-01', alias_name: '레진 선반' },
  };
}

function bag(lotId: bigint, qty: number): PickBagRow {
  return { lot_id: lotId, lot_no: `BOX-S${String(lotId - 20n)}`, initial_qty: d(qty), parent_lot: { lot_id: BOX, lot_no: 'BOX' } };
}

const brief = (views: ReturnType<typeof pickedLots>) => views.map((view) => [view.lotId, view.qty, view.issuedQty, view.splitFromLot?.lotId ?? null]);

describe('피킹 라인이 집은 LOT(R3)', () => {
  it('집은 것이 없으면 목록이 비어 있다', () => {
    expect(pickedLots(line(0), [], new Map())).toEqual([]);
  });

  it('소포장 없이 집은 줄은 원래 LOT 한 줄이고, 집은 양과 출고한 양이 그대로 나온다', () => {
    // 출고 때 나뉜 조각(99)으로 나간 양도 라인 LOT 줄의 출고 양이다.
    const views = pickedLots(line(100), [], new Map([[99n, d(40)]]));

    expect(views).toEqual([{
      lotId: Number(BOX), lotNo: 'BOX', qty: 100, issuedQty: 40, splitFromLot: null,
      locationId: 5, locationCode: 'A-01', locationAliasName: '레진 선반', cart: null,
    }]);
  });

  it('소포장은 하나에 한 줄이고 원래 LOT 을 가리킨다 — 소포장 밖에서 집은 양은 원래 LOT 한 줄로 나온다', () => {
    const views = pickedLots(line(100), [bag(21n, 30), bag(22n, 30), bag(23n, 30)], new Map());

    expect(brief(views)).toEqual([[10, 10, 0, null], [21, 30, 0, 10], [22, 30, 0, 10], [23, 30, 0, 10]]);
    expect(views[1]).toEqual(expect.objectContaining({ lotNo: 'BOX-S1', splitFromLot: { lotId: 10, lotNo: 'BOX' }, locationCode: 'A-01' }));
  });

  it('출고한 양은 LOT 마다 따로 센다', () => {
    const views = pickedLots(line(90), [bag(21n, 30), bag(22n, 30), bag(23n, 30)], new Map([[22n, d(30)]]));

    expect(brief(views)).toEqual([[21, 30, 0, 10], [22, 30, 30, 10], [23, 30, 0, 10]]);
  });
});
