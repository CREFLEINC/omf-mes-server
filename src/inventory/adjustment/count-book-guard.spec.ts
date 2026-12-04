import { Prisma } from '@prisma/client';

import { ContractException, ErrorItem } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { assertCountBookCurrent, CountLinkedLine, refreshStaleCountBooks } from './count-book-guard';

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

describe('실사 차이 조정 등록 — 장부를 지금 재고로 다시 맞춘다(omf-all-around#411)', () => {
  const input = {
    reasonCode: 'COUNT_VARIANCE',
    inventoryCountId: 1,
    lines: [{ inventoryCountLineId: 3, locationId: 70, itemId: 21, lotId: 31, uomId: 1, adjustmentQty: -5 }],
  };
  /** 센 때 장부 475 · 센 값 470. */
  const prismaWith = (onHandQty: number, taken: unknown[] = []) => {
    const update = jest.fn().mockResolvedValue({});
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([{
          system_qty: new Prisma.Decimal(475), counted_qty: new Prisma.Decimal(470),
          on_hand_qty: new Prisma.Decimal(onHandQty), item_code: 'ITEM-21', lot_no: 'LOT-31',
        }]),
      inventory_adjustment_line: { findMany: jest.fn().mockResolvedValue(taken) },
      inventory_count_line: { update },
    };
    const prisma = { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) } as unknown as PrismaService;
    return { prisma, update };
  };

  it('장부가 그대로면 아무것도 고치지 않고 등록을 잇는다', async () => {
    const { prisma, update } = prismaWith(475);

    await expect(refreshStaleCountBooks(prisma, input)).resolves.toBeUndefined();
    expect(update).not.toHaveBeenCalled();
  });

  it('센 뒤 재고가 움직였으면 장부를 지금 재고로 저장하고 새 차이를 알리며 등록하지 않는다', async () => {
    const { prisma, update } = prismaWith(472);

    const error = await refreshStaleCountBooks(prisma, input).catch((caught: unknown) => caught);

    expect(update).toHaveBeenCalledWith({ where: { inventory_count_line_id: 3n }, data: { system_qty: new Prisma.Decimal(472) } });
    expect(error).toBeInstanceOf(ContractException);
    const [item] = ((error as ContractException).getResponse() as { errors: ErrorItem[] }).errors;
    expect(item).toMatchObject({ field: 'lines[0].adjustmentQty', code: 'STATE_LOCKED' });
    expect(item.message).toContain('475 → 472');
    expect(item.message).toContain('-2(으)로 다시 맞췄습니다');
  });

  it('이미 다른 조정 전표에 담긴 실사 줄이면 장부를 건드리지 않고 막는다', async () => {
    const { prisma, update } = prismaWith(472, [{
      inventory_count_line_id: 3n, inventory_adjustment: { inventory_adjustment_no: 'IA-1' },
      item: { item_code: 'ITEM-21' }, lot: { lot_no: 'LOT-31' },
    }]);

    const error = await refreshStaleCountBooks(prisma, input).catch((caught: unknown) => caught);

    expect(update).not.toHaveBeenCalled();
    const [item] = ((error as ContractException).getResponse() as { errors: ErrorItem[] }).errors;
    expect(item).toMatchObject({ field: 'lines[0].inventoryCountLineId', code: 'STATE_LOCKED' });
    expect(item.message).toContain('IA-1');
  });
});
