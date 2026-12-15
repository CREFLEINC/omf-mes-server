import { Prisma } from '@prisma/client';

import { splitRegrindExpected } from './regrind';

const D = (value: number | string) => new Prisma.Decimal(value);
const V = 1n;
const R = 2n;
const OTHER = 3n;
const plain = (map: Map<bigint, Prisma.Decimal | null>) => [...map].map(([item, qty]) => [item, qty === null ? null : qty.toString()]);

describe('splitRegrindExpected — 신재 기대를 가진 양 비율로 나눈다', () => {
  it('신재 400 · 재생재 300 을 가졌고 기대 600 이면 342.857143(나머지) · 257.142857 — 재생재는 신재 바로 뒤', () => {
    const split = splitRegrindExpected(new Map([[V, D(600)], [OTHER, D(10)]]), new Map([[V, D(400)], [R, D(300)]]), new Map([[R, V]]));
    expect(plain(split)).toEqual([[V, '342.857143'], [R, '257.142857'], [OTHER, '10']]);
  });

  it('재생재를 안 가졌으면 그대로', () => {
    const split = splitRegrindExpected(new Map([[V, D(600)]]), new Map([[V, D(600)], [R, D(0)]]), new Map([[R, V]]));
    expect(plain(split)).toEqual([[V, '600']]);
  });

  it('신재를 안 가졌으면 기대가 모두 재생재로', () => {
    const split = splitRegrindExpected(new Map([[V, D(600)]]), new Map([[R, D(650)]]), new Map([[R, V]]));
    expect(plain(split)).toEqual([[V, '0'], [R, '600']]);
  });

  it('신재 기대가 환산 불가면 재생재도 환산 불가', () => {
    const split = splitRegrindExpected(new Map([[V, null]]), new Map([[V, D(1)], [R, D(1)]]), new Map([[R, V]]));
    expect(plain(split)).toEqual([[V, null], [R, null]]);
  });

  it('재생재가 그 자체로 BOM 품목이면 나누지 않는다', () => {
    const split = splitRegrindExpected(new Map([[V, D(600)], [R, D(50)]]), new Map([[V, D(600)], [R, D(50)]]), new Map([[R, V]]));
    expect(plain(split)).toEqual([[V, '600'], [R, '50']]);
  });
});
