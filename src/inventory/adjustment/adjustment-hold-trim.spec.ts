import { Prisma } from '@prisma/client';

import { LotHoldService } from '../../core/lot';
import { HOLD_TRIM_REASON, lockHeldLots, trimPartialHolds } from './adjustment-hold-trim';

const D = (value: number) => new Prisma.Decimal(value);
const hold = (id: bigint, qty: number | null, heldAt: string) => ({
  lot_hold_id: id, lot_id: 7n, hold_qty: qty === null ? null : D(qty), uom_id: qty === null ? null : 3n,
  held_at: new Date(heldAt), released_at: null,
});

function fixture(open: ReturnType<typeof hold>[], onHand: number) {
  const tx = {
    lot_hold: {
      findMany: jest.fn().mockResolvedValue(open.filter((row) => row.hold_qty !== null)),
    },
    inventory_balance: { aggregate: jest.fn().mockResolvedValue({ _sum: { on_hand_qty: D(onHand) } }) },
  } as unknown as Prisma.TransactionClient;
  const holds = {
    lockLotsWithin: jest.fn().mockResolvedValue([{ lot_id: 7n }]),
    releaseWithin: jest.fn().mockResolvedValue({ released: [], openAfter: 1 }),
  };
  const service = holds as unknown as LotHoldService;
  const run = async () => trimPartialHolds(tx, service, await lockHeldLots(tx, service, [7n, 7n]), { appUserId: 5 });
  return { tx, holds, run };
}

describe('trimPartialHolds — 조정 반영으로 줄어든 LOT 의 수량 지정 보류(omf-all-around#451)', () => {
  it('보류 합이 남은 재고를 넘으면 나중에 건 보류부터 넘친 만큼 부분 해제한다', async () => {
    // 보류 5(먼저) + 4(나중) = 9, 남은 재고 3 → 넘침 6: 나중 것 4 전부 · 먼저 것 2.
    const { holds, run } = fixture([hold(2n, 4, '2026-12-02'), hold(1n, 5, '2026-12-01')], 3);

    await run();

    expect(holds.lockLotsWithin).toHaveBeenCalledWith(expect.anything(), [7n]);
    expect(holds.releaseWithin.mock.calls.map(([, , target, input]) => [target.lotHoldIds, input.releaseQty.toNumber()]))
      .toEqual([[[2n], 4], [[1n], 2]]);
    expect(holds.releaseWithin.mock.calls[0][3]).toMatchObject({ releaseReasonCode: HOLD_TRIM_REASON });
    expect(holds.releaseWithin.mock.calls[0][3]).not.toHaveProperty('releaseTargetLotStatusCode');
    expect(holds.releaseWithin.mock.calls[0][4]).toMatchObject({ by: 5n });
  });

  it('보유 130 · 보류 80 + 40 에서 100 으로 줄면 나중 보류를 20 으로 줄여 80 + 20(사용 가능 0)', async () => {
    const { holds, run } = fixture([hold(2n, 40, '2026-12-02'), hold(1n, 80, '2026-12-01')], 100);

    await run();

    expect(holds.releaseWithin.mock.calls.map(([, , target, input]) => [target.lotHoldIds, input.releaseQty.toNumber()]))
      .toEqual([[[2n], 20]]);
  });

  it('보류 합이 재고 안이면 손대지 않는다', async () => {
    const { holds, run } = fixture([hold(1n, 5, '2026-12-01')], 5);
    await run();
    expect(holds.releaseWithin).not.toHaveBeenCalled();
  });

  it('남은 재고가 0 이면 줄이지 않는다 — 열린 보류가 모두 닫혀 LOT 이 갇히지 않게', async () => {
    const { holds, run } = fixture([hold(1n, 5, '2026-12-01')], 0);
    await run();
    expect(holds.releaseWithin).not.toHaveBeenCalled();
  });

  it('수량 지정 보류가 없으면(전량 보류뿐) LOT 을 잠그지도 않는다', async () => {
    const { holds, run } = fixture([hold(1n, null, '2026-12-01')], 1);
    await run();
    expect(holds.lockLotsWithin).not.toHaveBeenCalled();
  });
});
