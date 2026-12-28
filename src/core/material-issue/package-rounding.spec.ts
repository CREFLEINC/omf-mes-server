import { Prisma } from '@prisma/client';

import { fitToPackage, settleFitToAllocation, type ItemPackage, type RequestUnit } from './package-rounding';

const d = (value: number) => new Prisma.Decimal(value);
const pack: ItemPackage = { size: d(100), stockUomId: 1n, packageUomId: 9n };
const nums = (fit: ReturnType<typeof fitToPackage>) => [
  fit.requestedQty.toNumber(),
  fit.requiredQty?.toNumber() ?? null,
  fit.packageQty?.toNumber() ?? null,
];

describe('출고 요청 수량을 소포장 배수로 맞추기', () => {
  it('소포장 배수가 아니면 위로 맞추고 필요 수량·소포장 크기를 남긴다', () => {
    expect(nums(fitToPackage(d(250), 1n, pack))).toEqual([300, 250, 100]);
  });

  it('소포장 하나보다 작은 필요 수량은 소포장 하나다', () => {
    expect(nums(fitToPackage(d(5), 1n, pack))).toEqual([100, 5, 100]);
  });

  it('이미 배수면 그대로 두고 남기지 않는다', () => {
    expect(nums(fitToPackage(d(300), 1n, pack))).toEqual([300, null, null]);
  });

  it('소포장 정보가 없거나 요청 단위가 재고 단위가 아니면 맞추지 않는다', () => {
    expect(nums(fitToPackage(d(250), 1n, undefined))).toEqual([250, null, null]);
    expect(nums(fitToPackage(d(250), 2n, pack))).toEqual([250, null, null]);
  });

  it('소수 소포장도 배수로 맞춘다', () => {
    expect(nums(fitToPackage(d(1.3), 1n, { ...pack, size: d(0.5) }))).toEqual([1.5, 1.3, 0.5]);
  });
});

describe('배정이 맞춘 요청을 다 못 채울 때', () => {
  const fitted = { requestedQty: d(300), requiredQty: d(250), packageQty: d(100), cartLoadQty: null };
  const nums = (fit: ReturnType<typeof settleFitToAllocation>) => [
    fit.requestedQty.toNumber(),
    fit.requiredQty?.toNumber() ?? null,
    fit.packageQty?.toNumber() ?? null,
  ];

  it('결품이 없으면 그대로', () => {
    expect(nums(settleFitToAllocation(fitted, d(0)))).toEqual([300, 250, 100]);
  });

  it('배정량이 필요 수량 이상이면 배정량까지만 요청한다 — 맞춤 때문에 요청이 열린 채 남지 않는다', () => {
    expect(nums(settleFitToAllocation(fitted, d(40)))).toEqual([260, 250, 100]);
  });

  it('배정량이 필요 수량에 못 미치면 요청은 필요 수량이고 맞춤 표시는 없다', () => {
    expect(nums(settleFitToAllocation(fitted, d(100)))).toEqual([250, null, null]);
  });

  it('맞추지 않은 줄은 건드리지 않는다', () => {
    expect(nums(settleFitToAllocation({ requestedQty: d(250), requiredQty: null, packageQty: null, cartLoadQty: null }, d(100)))).toEqual([250, null, null]);
  });
});

describe('대차로 나르는 품목은 대차 적재 수량의 배수로 맞춘다', () => {
  const cart = (size: number): RequestUnit => ({ size: d(size), stockUomId: 1n, packageUomId: null, cart: true });
  const all = (fit: ReturnType<typeof fitToPackage>) => [fit.requestedQty, fit.requiredQty, fit.packageQty, fit.cartLoadQty].map((v) => v?.toNumber() ?? null);

  it.each([
    ['321 은 24 씩 14대', 321, 24, [336, 321, null, 24]],
    ['이미 배수면 그대로지만 대차 수량은 남긴다', 336, 24, [336, null, null, 24]],
    ['57 은 18 씩 4대', 57, 18, [72, 57, null, 18]],
  ])('%s', (_, need, size, expected) => {
    expect(all(fitToPackage(d(need), 1n, cart(size)))).toEqual(expected);
  });

  it('배정이 모자라 필요 수량으로 돌아가도 대차 수량은 남는다', () => {
    const fit = fitToPackage(d(321), 1n, cart(24));
    expect(all(settleFitToAllocation(fit, d(6)))).toEqual([330, 321, null, 24]);
    expect(all(settleFitToAllocation(fit, d(100)))).toEqual([321, null, null, 24]);
  });
});
