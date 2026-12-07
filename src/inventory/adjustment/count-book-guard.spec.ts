import { Prisma } from '@prisma/client';

import { ContractException, ErrorItem } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import {
  assertCountBookCurrent,
  assertResubmittable,
  CountLinkedLine,
  realignStaleDraft,
  refreshStaleCountBooks,
} from './count-book-guard';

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

  it('센 뒤 재고가 움직였으면 반영하지 않고 다시 반영하라고 알린다', async () => {
    await expect(assertCountBookCurrent(txWith(485, 480), [line({ inventoryCountLineId: null }), line()]))
      .rejects.toMatchObject({
        status: 400,
        response: { errors: [expect.objectContaining({
          field: 'lines[1].adjustmentQty',
          code: 'STATE_LOCKED',
          message: expect.stringContaining('485 → 480(으)로 바뀌어 반영하지 않았습니다. 다시 반영해 주세요.'),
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
      approval_request: { findMany: jest.fn().mockResolvedValue([]) },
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
      inventory_count_line_id: 3n, inventory_adjustment_id: 11n, inventory_adjustment: { inventory_adjustment_no: 'IA-1' },
      item: { item_code: 'ITEM-21' }, lot: { lot_no: 'LOT-31' },
    }]);

    const error = await refreshStaleCountBooks(prisma, input).catch((caught: unknown) => caught);

    expect(update).not.toHaveBeenCalled();
    const [item] = ((error as ContractException).getResponse() as { errors: ErrorItem[] }).errors;
    expect(item).toMatchObject({ field: 'lines[0].inventoryCountLineId', code: 'STATE_LOCKED' });
    expect(item.message).toContain('IA-1');
  });
});

describe('등록 전표 반영 — 재고가 움직였으면 수량을 다시 맞춘다(omf-all-around#412)', () => {
  /** 실사 줄 7 · 센 때 장부 460 · 센 값 455 · 전표 줄 -5. */
  const setup = (onHandQty: number, approval: unknown = null) => {
    const calls = { lineUpdate: jest.fn().mockResolvedValue({}), lineDelete: jest.fn().mockResolvedValue({}),
      countUpdate: jest.fn().mockResolvedValue({}), headerUpdate: jest.fn().mockResolvedValue({}) };
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ status_code: 'REGISTERED', inventory_count_id: 1n, version_no: 2 }])
        .mockResolvedValueOnce([])
        .mockResolvedValue([{
          system_qty: new Prisma.Decimal(460), counted_qty: new Prisma.Decimal(455),
          on_hand_qty: new Prisma.Decimal(onHandQty), item_code: 'ITEM-21', lot_no: 'LOT-31',
        }]),
      approval_request: { findFirst: jest.fn().mockResolvedValue(approval) },
      inventory_adjustment_line: {
        findMany: jest.fn().mockResolvedValue([{
          inventory_adjustment_line_id: 90n, inventory_count_line_id: 7n, location_id: 70n, item_id: 21n,
          lot_id: 31n, uom_id: 1n, adjustment_qty: new Prisma.Decimal(-5),
        }]),
        update: calls.lineUpdate,
        deleteMany: calls.lineDelete,
      },
      inventory_count_line: { update: calls.countUpdate },
      inventory_adjustment: { update: calls.headerUpdate },
    };
    const prisma = { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) } as unknown as PrismaService;
    return { prisma, calls };
  };
  const messageOf = (error: unknown): string =>
    ((error as ContractException).getResponse() as { errors: ErrorItem[] }).errors[0].message;

  it('결재 없는 전표 — 줄 수량을 실사 수량에 맞게(-3), 장부를 지금 재고로 저장하고 다시 반영하라고 알린다', async () => {
    const { prisma, calls } = setup(458);

    const error = await realignStaleDraft(prisma, 11, 2).catch((caught: unknown) => caught);

    expect(calls.lineUpdate).toHaveBeenCalledWith({
      where: { inventory_adjustment_line_id: 90n }, data: { adjustment_qty: new Prisma.Decimal(-3) },
    });
    expect(calls.countUpdate).toHaveBeenCalledWith({
      where: { inventory_count_line_id: 7n }, data: { system_qty: new Prisma.Decimal(458) },
    });
    expect(calls.headerUpdate).toHaveBeenCalledWith({
      where: { inventory_adjustment_id: 11 }, data: { version_no: { increment: 1 } },
    });
    expect(messageOf(error)).toContain('460 → 458(으)로 바뀌어 조정 수량을 -3(으)로 다시 맞췄습니다');
  });

  it('실사 수량과 같아졌으면 그 줄을 뺀다', async () => {
    const { prisma, calls } = setup(455);

    const error = await realignStaleDraft(prisma, 11, 2).catch((caught: unknown) => caught);

    expect(calls.lineDelete).toHaveBeenCalledWith({ where: { inventory_adjustment_line_id: { in: [90n] } } });
    expect(calls.lineUpdate).not.toHaveBeenCalled();
    expect(messageOf(error)).toContain('이 줄을 전표에서 뺐습니다');
  });

  it('결재가 걸린 전표는 손대지 않는다 — 결재받은 수량 그대로 반영된다', async () => {
    const { prisma, calls } = setup(458, { approval_request_id: 3n });

    await expect(realignStaleDraft(prisma, 11, 2)).resolves.toBeUndefined();
    expect(calls.lineUpdate).not.toHaveBeenCalled();
    expect(calls.countUpdate).not.toHaveBeenCalled();
  });

  it('버전이 어긋나면 손대지 않는다 — 반영 쪽이 409 로 돌려보낸다', async () => {
    const { prisma, calls } = setup(458);

    await expect(realignStaleDraft(prisma, 11, 1)).resolves.toBeUndefined();
    expect(calls.lineUpdate).not.toHaveBeenCalled();
    expect(calls.countUpdate).not.toHaveBeenCalled();
  });

  it('장부가 그대로면 아무것도 고치지 않고 반영을 잇는다', async () => {
    const { prisma, calls } = setup(460);

    await expect(realignStaleDraft(prisma, 11, 2)).resolves.toBeUndefined();
    expect(calls.headerUpdate).not.toHaveBeenCalled();
  });
});

describe('반려 뒤 다시 상신 — 실사 차이가 바뀌었으면 막는다(omf-all-around#451)', () => {
  /** 전표 11 · 실사 줄 7 에 -5 를 담았다. */
  const setup = ({ requests, variance = -5, newer = [] }: { requests: string[]; variance?: number; newer?: unknown[] }) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      approval_request: { findMany: jest.fn().mockResolvedValue(requests.map((status_code) => ({ status_code }))) },
      inventory_adjustment_line: {
        findMany: jest.fn()
          .mockResolvedValueOnce([{
            inventory_count_line_id: 7n, adjustment_qty: new Prisma.Decimal(-5),
            item: { item_code: 'ITEM-21' }, lot: { lot_no: 'LOT-31' },
            inventory_count_line: { inventory_count_id: 1n, variance_qty: new Prisma.Decimal(-5) },
          }])
          .mockResolvedValueOnce(newer),
      },
      inventory_count_line: {
        findMany: jest.fn().mockResolvedValue([{ inventory_count_line_id: 7n, variance_qty: new Prisma.Decimal(variance) }]),
      },
    } as unknown as Prisma.TransactionClient;
    return tx;
  };

  it('처음 상신 · 결재 중 · 승인이 걸린 전표는 묻지 않는다', async () => {
    for (const requests of [[], ['PENDING'], ['REJECTED', 'APPROVED']]) {
      const tx = setup({ requests, variance: -2 });
      await expect(assertResubmittable(tx, 11)).resolves.toBeUndefined();
      expect(tx.inventory_adjustment_line.findMany).not.toHaveBeenCalled();
    }
  });

  it('반려 뒤 실사 차이가 그대로면 다시 올릴 수 있다 — 실사 헤더를 잠그고 본다', async () => {
    const tx = setup({ requests: ['REJECTED'] });
    await expect(assertResubmittable(tx, 11)).resolves.toBeUndefined();
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('반려 뒤 다시 세어 차이가 바뀌었으면 막는다', async () => {
    await expect(assertResubmittable(setup({ requests: ['REJECTED'], variance: -2 }), 11)).rejects.toMatchObject({
      status: 400,
      response: { errors: [expect.objectContaining({
        field: 'lines', code: 'STATE_LOCKED', message: expect.stringContaining('ITEM-21 · LOT-31'),
      })] },
    });
  });

  it('반려 뒤 다른 전표가 그 차이를 담았으면 막는다 — 같은 차이가 두 번 반영되지 않게', async () => {
    const tx = setup({ requests: ['REJECTED'], newer: [{ inventory_count_line_id: 7n }] });
    await expect(assertResubmittable(tx, 11)).rejects.toMatchObject({ status: 400 });
    expect(mockCall(tx.inventory_adjustment_line.findMany, 1).where).toMatchObject({
      inventory_count_line_id: { in: [7n] }, inventory_adjustment_id: { gt: 11n },
    });
  });
});

function mockCall(fn: unknown, index: number): { where: unknown } {
  return (fn as jest.Mock).mock.calls[index][0] as { where: unknown };
}
