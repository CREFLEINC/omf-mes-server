import { Prisma } from '@prisma/client';

import type { ErrorItem } from '../../common/errors';
import { assertLinesAgainstRemaining, IssueLineRemaining } from './issue-remaining';

const row = (id: number, remaining: number): IssueLineRemaining => ({
  goodsIssueLineId: BigInt(id), itemId: 10n, lotId: BigInt(20 + id), uomId: 30n,
  receivedQty: new Prisma.Decimal(0), remainingQty: new Prisma.Decimal(remaining),
});
const line = (id: number, issuedQty: number, receivedQty: number) => ({ goodsIssueLineId: id, itemId: 10, lotId: 20 + id, uomId: 30, issuedQty, receivedQty });

function errorsOf(received: boolean, rows: IssueLineRemaining[], lines: ReturnType<typeof line>[], inTransit = true): string[] {
  const errors: ErrorItem[] = [];
  assertLinesAgainstRemaining(lines, { inTransit, received, lines: rows }, errors);
  return errors.map((e) => `${'field' in e ? e.field : ''} ${e.code}`);
}

describe('나머지 수령의 줄 대조', () => {
  it('⭐ 이동 중 출고는 남은 줄 가운데 확인한 것만 실어도 되고, 그 밖은 하나라도 빠지면 LINE_REQUIRED', () => {
    const rows = [row(1, 0), row(2, 10), row(3, 0.3)];

    expect(errorsOf(true, rows, [line(2, 10, 6), line(3, 0.3, 0)])).toEqual([]);
    expect(errorsOf(true, rows, [line(2, 10, 6)])).toEqual([]);
    expect(errorsOf(false, rows, [line(2, 10, 6), line(3, 0.3, 0)], false)).toEqual([]);
    expect(errorsOf(false, rows, [line(2, 10, 6)], false)).toEqual(['lines LINE_REQUIRED']);
  });

  it('다 받은 줄을 실으면 INVALID', () => {
    expect(errorsOf(true, [row(1, 0), row(2, 10)], [line(1, 0, 0), line(2, 10, 10)])).toEqual(['lines[0].goodsIssueLineId INVALID']);
  });

  it('나머지 수령에서 모두 0 이면 RANGE — 첫 수령은 모두 0 이어도 받는다(하나도 안 왔다는 기록)', () => {
    expect(errorsOf(true, [row(1, 10)], [line(1, 10, 0)])).toEqual(['lines RANGE']);
    expect(errorsOf(false, [row(1, 10)], [line(1, 10, 0)])).toEqual([]);
  });
});
