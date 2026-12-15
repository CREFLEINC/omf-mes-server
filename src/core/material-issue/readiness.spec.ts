import { Prisma } from '@prisma/client';

import { pairKey } from './planned-stock';
import { ReadinessLine, allocateReadiness } from './readiness';
import { noRegrind } from './regrind-cover';

const d = (v: number) => new Prisma.Decimal(v);
const line = (id: bigint, qty: number, date: string, opts: { warehouseId?: bigint; late?: boolean } = {}): ReadinessLine => ({
  warehouseId: opts.warehouseId ?? 10n,
  itemId: 1n,
  plantId: 1n,
  requestId: id * 100n,
  requestLineId: id,
  issueWorkDate: new Date(`${date}T00:00:00.000Z`),
  plannedQty: d(qty),
  late: opts.late ?? false,
});
const view = (map: ReturnType<typeof allocateReadiness>, id: bigint) => {
  const r = map.get(id);
  return r && [r.incomingQty.toNumber(), r.fillableQty.toNumber(), r.unavailableQty.toNumber(), r.shortageQty.toNumber()];
};

describe('allocateReadiness', () => {
  it('출고 작업일이 이른 줄부터 가용 → 들어오는 중 → 자재창고 여유 순으로 덮고, 남은 양만 부족이다', () => {
    const result = allocateReadiness([line(2n, 30, '2026-12-12'), line(1n, 30, '2026-12-11')], {
      available: new Map([[pairKey(10n, 1n), d(20)]]),
      incoming: new Map([[pairKey(10n, 1n), d(15)]]),
      material: new Map([[pairKey(1n, 1n), d(10)]]),
    });
    // 줄 1: 가용 20 + 들어오는 중 10. 줄 2: 들어오는 중 5 + 자재창고 10 + 없음 15.
    expect(view(result, 1n)).toEqual([10, 0, 0, 0]);
    expect(view(result, 2n)).toEqual([5, 10, 15, 15]);
  });

  it('채울 날이 지난 줄은 아직 안 온 양(들어오는 중 + 자재창고 몫)도 부족이다', () => {
    const result = allocateReadiness([line(1n, 30, '2026-12-11', { late: true })], {
      available: new Map([[pairKey(10n, 1n), d(5)]]),
      incoming: new Map([[pairKey(10n, 1n), d(10)]]),
      material: new Map([[pairKey(1n, 1n), d(100)]]),
    });
    expect(view(result, 1n)).toEqual([10, 15, 0, 25]);
  });

  it('자재창고 여유는 공장·품목마다 한 몫이다 — 두 생산 창고가 나눠 쓴다(이른 줄 먼저)', () => {
    const result = allocateReadiness([line(1n, 10, '2026-12-12', { warehouseId: 10n }), line(2n, 10, '2026-12-11', { warehouseId: 11n })], {
      available: new Map(),
      incoming: new Map(),
      material: new Map([[pairKey(1n, 1n), d(12)]]),
    });
    expect(view(result, 2n)).toEqual([0, 10, 0, 0]);
    expect(view(result, 1n)).toEqual([0, 2, 8, 8]);
  });

  it('재생재는 신재 가용 다음에 덮는다 — 요청마다 상한까지, 창고 여유는 이른 줄이 먼저 쓴다', () => {
    const regrind = noRegrind();
    regrind.free.set(pairKey(10n, 1n), d(50));
    regrind.room.set(pairKey(100n, 1n), d(18));
    regrind.room.set(pairKey(200n, 1n), d(90));
    const result = allocateReadiness([line(1n, 30, '2026-12-11'), line(2n, 100, '2026-12-12')], {
      available: new Map([[pairKey(10n, 1n), d(10)]]),
      incoming: new Map(),
      material: new Map(),
    }, regrind);
    // 줄 1: 신재 10 + 재생재 18(상한) → 2 없음. 줄 2: 재생재 남은 여유 32 → 68 없음.
    expect(view(result, 1n)).toEqual([0, 0, 2, 2]);
    expect(view(result, 2n)).toEqual([0, 0, 68, 68]);
  });
});
