import { Prisma } from '@prisma/client';

import { ContractException, ErrorItem } from '../../common/errors';
import { DocumentStateService } from '../../core/document-state';
import { PrismaService } from '../../prisma/prisma.service';
import {
  assertCountBookCurrent,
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

type Moves = Partial<Record<'picked' | 'moved' | 'out' | 'in', number>> & { unclear?: boolean };

/** 장부 계산 질의가 내는 한 줄 — 센 뒤 이동은 없는 것이 기본이다. */
const bookRow = (countLineId: bigint, system: number, counted: number, onHand: number, moves: Moves = {}) => ({
  inventory_count_line_id: countLineId,
  system_qty: new Prisma.Decimal(system),
  counted_qty: new Prisma.Decimal(counted),
  on_hand_qty: new Prisma.Decimal(onHand),
  picked_qty: new Prisma.Decimal(moves.picked ?? 0),
  moved_qty: new Prisma.Decimal(moves.moved ?? 0),
  out_qty: new Prisma.Decimal(moves.out ?? 0),
  in_qty: new Prisma.Decimal(moves.in ?? 0),
  unclear: moves.unclear ?? false,
  item_code: 'ITEM-21',
  lot_no: 'LOT-31',
});

/** 센 값 400 기준. */
const txWith = (systemQty: number, onHandQty: number, moves: Moves = {}) => ({
  $queryRaw: jest.fn().mockResolvedValue([bookRow(7n, systemQty, 400, onHandQty, moves)]),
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

  it('센 뒤 다른 조정으로 장부가 달라졌으면 반영하지 않고 다시 반영하라고 알린다', async () => {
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

  it('센 뒤 정상 출고는 장부를 바꾸지 않아 그대로 반영한다', async () => {
    await expect(assertCountBookCurrent(txWith(485, 385, { moved: -100, out: 100 }), [line()])).resolves.toBeUndefined();
  });

  it.each([
    ['실물이 움직였는지 알 수 없는 기록', { unclear: true }, '알 수 없는 기록'],
    ['모자란 수량(85)과 같은 출고', { moved: -85, out: 85 }, '뒤늦게 출고'],
    ['피킹만 하고 출고 확정하지 않은 수량', { picked: 3 }, '출고 확정하지 않은 수량 3이'],
  ])('%s이 있으면 반영하지 않는다', async (_name, moves: Moves, message) => {
    await expect(assertCountBookCurrent(txWith(485, 485 + (moves.moved ?? 0), moves), [line()])).rejects.toMatchObject({
      response: { errors: [expect.objectContaining({ code: 'STATE_LOCKED', message: expect.stringContaining(message) })] },
    });
  });

  it('남은 수량(+15)이 센 뒤 들어온 수량 이상이면 반영하지 않는다', async () => {
    await expect(assertCountBookCurrent(txWith(385, 400, { moved: 15, in: 15 }), [line({ adjustmentQty: new Prisma.Decimal(15) })]))
      .rejects.toMatchObject({ response: { errors: [expect.objectContaining({ message: expect.stringContaining('뒤늦게 입고') })] } });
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
        .mockResolvedValueOnce([]) // 실사 헤더 잠금
        .mockResolvedValueOnce([]) // 센 뒤 반영된 조정이 맞춘 줄 없음
        .mockResolvedValue([bookRow(3n, 475, 470, onHandQty)]),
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
  const setup = (onHandQty: number, approvals: { status_code: string }[] = []) => {
    const calls = { lineUpdate: jest.fn().mockResolvedValue({}), lineDelete: jest.fn().mockResolvedValue({}),
      countUpdate: jest.fn().mockResolvedValue({}), headerUpdate: jest.fn().mockResolvedValue({}) };
    const tx = {
      $queryRaw: jest.fn()
        .mockResolvedValueOnce([{ status_code: 'REGISTERED', inventory_count_id: 1n, version_no: 2 }])
        .mockResolvedValueOnce([])
        .mockResolvedValue([bookRow(7n, 460, 455, onHandQty)]),
      approval_request: { findMany: jest.fn().mockResolvedValue(approvals) },
      inventory_adjustment_line: {
        findMany: jest.fn().mockResolvedValue([{
          inventory_adjustment_line_id: 90n, inventory_count_line_id: 7n, location_id: 70n, item_id: 21n,
          lot_id: 31n, uom_id: 1n, adjustment_qty: new Prisma.Decimal(-5),
        }]),
        update: calls.lineUpdate,
        deleteMany: calls.lineDelete,
        // 전표 줄은 하나뿐 — 지웠으면 남은 줄이 0 이다.
        count: jest.fn(async () => (calls.lineDelete.mock.calls.length > 0 ? 0 : 1)),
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

    const error = await realignStaleDraft(prisma, new DocumentStateService(), 11, 2).catch((caught: unknown) => caught);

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

    const error = await realignStaleDraft(prisma, new DocumentStateService(), 11, 2).catch((caught: unknown) => caught);

    expect(calls.lineDelete).toHaveBeenCalledWith({ where: { inventory_adjustment_line_id: { in: [90n] } } });
    expect(calls.lineUpdate).not.toHaveBeenCalled();
    expect(messageOf(error)).toContain('이 줄을 전표에서 뺐습니다');
    // 마지막 줄이 빠지면 빈 전표로 남기지 않고 같은 트랜잭션에서 취소완료로 닫는다(omf-all-around#451).
    expect(calls.headerUpdate).toHaveBeenCalledWith({
      where: { inventory_adjustment_id: 11 }, data: { version_no: { increment: 1 }, status_code: 'CANCELLED' },
    });
    expect(messageOf(error)).toContain('남은 줄이 없어 전표를 취소했습니다');
  });

  it('승인된 전표는 수량을 고치지 않고, 장부가 달라졌으면 취소하고 까닭을 알린다', async () => {
    const { prisma, calls } = setup(458, [{ status_code: 'APPROVED' }]);

    const error = await realignStaleDraft(prisma, new DocumentStateService(), 11, 2).catch((caught: unknown) => caught);

    expect(messageOf(error)).toContain('결재받은 전표를 취소했습니다. 실사할 때의 장부가 460 → 458');
    expect(calls.headerUpdate).toHaveBeenCalledWith({
      where: { inventory_adjustment_id: 11 }, data: { version_no: { increment: 1 }, status_code: 'CANCELLED' },
    });
    expect(calls.lineUpdate).not.toHaveBeenCalled();
    expect(calls.countUpdate).not.toHaveBeenCalled();
  });

  it('결재 중인 전표는 손대지 않는다', async () => {
    const { prisma, calls } = setup(458, [{ status_code: 'PENDING' }]);

    await expect(realignStaleDraft(prisma, new DocumentStateService(), 11, 2)).resolves.toBeUndefined();
    expect(calls.headerUpdate).not.toHaveBeenCalled();
    expect(calls.lineUpdate).not.toHaveBeenCalled();
    expect(calls.countUpdate).not.toHaveBeenCalled();
  });

  it('버전이 어긋나면 손대지 않는다 — 반영 쪽이 409 로 돌려보낸다', async () => {
    const { prisma, calls } = setup(458);

    await expect(realignStaleDraft(prisma, new DocumentStateService(), 11, 1)).resolves.toBeUndefined();
    expect(calls.lineUpdate).not.toHaveBeenCalled();
    expect(calls.countUpdate).not.toHaveBeenCalled();
  });

  it('장부가 그대로면 아무것도 고치지 않고 반영을 잇는다', async () => {
    const { prisma, calls } = setup(460);

    await expect(realignStaleDraft(prisma, new DocumentStateService(), 11, 2)).resolves.toBeUndefined();
    expect(calls.headerUpdate).not.toHaveBeenCalled();
  });
});
