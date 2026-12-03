import { Prisma } from '@prisma/client';

import { distributeByRatio } from './result-correct-lots';

const d = (value: number | string) => new Prisma.Decimal(value);
const plain = (values: Prisma.Decimal[]) => values.map((value) => value.toString());

describe('정정 양품의 LOT 비율 배분(최대 잔여)', () => {
  it('정수 단위 — 버린 끝수가 큰 LOT 이 남은 단위를 받는다', () => {
    expect(plain(distributeByRatio(d(10), [d(1), d(1), d(1)], 0))).toEqual(['4', '3', '3']);
    expect(plain(distributeByRatio(d(7), [d(6), d(4)], 0))).toEqual(['4', '3']);
  });

  it('소수 단위 — 재고 단위 자릿수로 끊고 합은 정정 양품과 같다', () => {
    const shares = distributeByRatio(d('10.00'), [d(1), d(2)], 2);
    expect(plain(shares)).toEqual(['3.33', '6.67']);
    expect(shares.reduce((a, b) => a.plus(b), d(0)).toString()).toBe('10');
  });

  it('정정 양품이 단위의 배수가 아니면 남는 끝수를 첫 순위 몫에 붙인다', () => {
    const shares = distributeByRatio(d('5.5'), [d(1), d(1)], 0);
    expect(shares.reduce((a, b) => a.plus(b), d(0)).toString()).toBe('5.5');
  });

  it('0 으로 정정하면 모두 0 이다', () => {
    expect(plain(distributeByRatio(d(0), [d(6), d(4)], 0))).toEqual(['0', '0']);
  });
});
