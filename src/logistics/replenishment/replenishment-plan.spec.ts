import { Prisma } from '@prisma/client';

import { ItemState, createdResult, decide, isDue, localClock } from './replenishment-plan';

const d = (value: number) => new Prisma.Decimal(value);
// 보충 시점 50 · 유지량 200(spec 예시). 가용은 쓸 수 있는 양과 같게 둔다(출고 예정 없음).
const item = (usable: number, over: Partial<ItemState> = {}): ItemState => ({
  managed: { reorderPointQty: d(50), targetQty: d(200), sourceActive: true },
  availableQty: d(Math.max(usable, 0)),
  usableQty: d(usable),
  incomingQty: d(0),
  demandQty: d(0),
  ...over,
});
const qty = (decision: ReturnType<typeof decide>) => (decision.kind === 'REQUEST' ? decision.qty.toNumber() : decision);

describe('자동 보충 판단 (피처 004 · US5 · 사용자 결정 2026-12-09)', () => {
  it('US5-1 가용 80·예정 40 → 쓸 수 있는 양 40 → 유지량까지 160', () => {
    expect(qty(decide(item(80 - 40)))).toBe(160);
  });

  it('US5-2 쓸 수 있는 양 60 → 보충 없음', () => {
    expect(decide(item(60))).toEqual({ kind: 'ABOVE' });
  });

  it('US5-3 정확히 보충 시점 50 → 보충 없음', () => {
    expect(decide(item(50))).toEqual({ kind: 'ABOVE' });
  });

  it('들어오는 중은 쓸 수 있는 양에 더한다 — 진행 중 보충이 있어도 건너뛰지 않고 모자란 만큼만', () => {
    expect(decide(item(10, { incomingQty: d(40) }))).toEqual({ kind: 'ABOVE' });
    expect(qty(decide(item(10, { incomingQty: d(30) })))).toBe(160);
  });

  it('출고 자재 창고가 사용 중지된 관리 품목은 SOURCE_INACTIVE', () => {
    expect(decide(item(10, { managed: { reorderPointQty: d(50), targetQty: d(200), sourceActive: false } }))).toEqual({ kind: 'SKIP', result: 'SOURCE_INACTIVE' });
  });

  it('쓸 수 있는 양이 음수면 유지량보다 많이 요청한다', () => {
    expect(qty(decide(item(-30)))).toBe(230);
  });

  it('관리 품목이 아니면 가용 + 들어오는 중 − 출고 예정(3근무일)이 음수일 때만 그만큼', () => {
    const plain = (available: number, incoming: number, demand: number) =>
      decide({ managed: null, availableQty: d(available), usableQty: d(available - demand), incomingQty: d(incoming), demandQty: d(demand) });
    expect(qty(plain(30, 10, 100))).toBe(60);
    expect(plain(30, 70, 100)).toEqual({ kind: 'ABOVE' });
  });

  it('관리 품목이면 출고 예정 몫과 유지량 몫 가운데 큰 쪽', () => {
    // 가용 100 · 출고 예정 400(전부 3근무일 안) → 예정 몫 300 · 쓸 수 있는 양 −300 → 유지량 몫 500.
    expect(decide(item(-300, { availableQty: d(100), demandQty: d(400) }))).toEqual({ kind: 'REQUEST', qty: d(500), demandQty: d(300) });
  });

  it('만든 줄 결과 — 그대로 CREATED, 줄였으면 SHORTAGE, 못 만들었으면 NO_SOURCE_STOCK', () => {
    expect(createdResult(d(160), d(0))).toBe('CREATED');
    expect(createdResult(d(100), d(60))).toBe('SHORTAGE');
    expect(createdResult(d(0), d(160))).toBe('NO_SOURCE_STOCK');
  });

  it('실행 대상 — 현지 시각 ≥ 실행 시각이고 오늘 기록이 없을 때', () => {
    expect(isDue('01:00', '01:00', false)).toBe(true);
    expect(isDue('00:59', '01:00', false)).toBe(false);
    expect(isDue('23:10', '07:00', false)).toBe(true);
    expect(isDue('08:00', '07:00', true)).toBe(false);
  });

  it('현지 벽시계는 공장 시간대로 푼다(캐스팅 없이)', () => {
    const instant = new Date('2026-11-05T18:00:30Z');
    expect(localClock(instant, 'Asia/Ho_Chi_Minh')).toBe('01:00');
    expect(localClock(instant, 'Asia/Seoul')).toBe('03:00');
  });
});
