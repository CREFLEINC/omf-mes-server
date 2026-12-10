import { Prisma } from '@prisma/client';

import { bagPieces } from './issue-split';

const d = (value: number) => new Prisma.Decimal(value);
const nums = (pieces: Prisma.Decimal[]) => pieces.map((piece) => piece.toNumber());

describe('소포장 조각 나누기', () => {
  it('소포장 크기 조각과 나머지 한 조각', () => {
    expect(nums(bagPieces(d(250), d(100)))).toEqual([100, 100, 50]);
  });

  it('배수면 나머지가 없다', () => {
    expect(nums(bagPieces(d(300), d(100)))).toEqual([100, 100, 100]);
  });

  it('소포장보다 작으면 한 조각', () => {
    expect(nums(bagPieces(d(40), d(100)))).toEqual([40]);
  });

  it('소수 소포장', () => {
    expect(nums(bagPieces(d(1.3), d(0.5)))).toEqual([0.5, 0.5, 0.3]);
  });
});
