import { Prisma } from '@prisma/client';

import { fitToPackage, type ItemPackage } from './package-rounding';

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
