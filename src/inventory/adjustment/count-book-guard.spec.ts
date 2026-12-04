import { Prisma } from '@prisma/client';

import { assertCountBookCurrent, CountLinkedLine } from './count-book-guard';

const line = (overrides: Partial<CountLinkedLine> = {}): CountLinkedLine => ({
  inventoryCountLineId: 7n,
  locationId: 70n,
  itemId: 21n,
  lotId: 31n,
  uomId: 1n,
  adjustmentQty: new Prisma.Decimal(-85),
  ...overrides,
});

/** 센 때 장부 500 · 센 값 400 기준. */
const txWith = (systemQty: number, onHandQty: number) => ({
  $queryRaw: jest.fn().mockResolvedValue([{
    system_qty: new Prisma.Decimal(systemQty),
    counted_qty: new Prisma.Decimal(400),
    on_hand_qty: new Prisma.Decimal(onHandQty),
    item_code: 'ITEM-21',
    lot_no: 'LOT-31',
  }]),
}) as unknown as Prisma.TransactionClient;

describe('실사 차이 조정 반영 — 센 뒤 재고 변동 검사(omf-all-around#411)', () => {
  it('실사 줄이 없는 조정은 묻지 않고 지나간다', async () => {
    const tx = txWith(485, 480);

    await expect(assertCountBookCurrent(tx, [line({ inventoryCountLineId: null })])).resolves.toBeUndefined();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('센 때 장부와 지금 재고가 같으면 사람이 고친 수량이어도 반영한다', async () => {
    await expect(assertCountBookCurrent(txWith(485, 485), [line({ adjustmentQty: new Prisma.Decimal(-50) })]))
      .resolves.toBeUndefined();
  });

  it('센 뒤 재고가 움직였으면 반영하지 않고 맞는 조정 수량을 알린다', async () => {
    await expect(assertCountBookCurrent(txWith(485, 480), [line({ inventoryCountLineId: null }), line()]))
      .rejects.toMatchObject({
        status: 400,
        response: { errors: [expect.objectContaining({
          field: 'lines[1].adjustmentQty',
          code: 'STATE_LOCKED',
          message: expect.stringContaining('조정 수량을 -80(으)로 고친 뒤'),
        })] },
      });
  });

  it('재고가 움직였어도 반영 뒤 재고가 실사 수량과 같아지게 고쳤으면 반영한다', async () => {
    await expect(assertCountBookCurrent(txWith(485, 480), [line({ adjustmentQty: new Prisma.Decimal(-80) })]))
      .resolves.toBeUndefined();
  });
});
