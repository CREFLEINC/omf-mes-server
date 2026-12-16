import { Prisma } from '@prisma/client';

import { ContractException, ErrorItem } from '../../common/errors';
import { MaterialReturnReceive, assertReceiveBody, splitByShares } from './material-return.service';
import type { ReturnShare } from './return-lots';
import type { LotRoom } from './return-room';

function errorsOf(body: MaterialReturnReceive): ErrorItem[] {
  try {
    assertReceiveBody(body);
    return [];
  } catch (error) {
    expect(error).toBeInstanceOf(ContractException);
    return ((error as ContractException).getResponse() as { errors: ErrorItem[] }).errors;
  }
}

const BODY: MaterialReturnReceive = {
  businessDate: '2026-11-28', occurredAt: '2026-11-28T09:10:00+07:00', lines: [{ lotId: 1, returnQty: 20 }],
};

describe('반납 입고 본문 형식(피처 019 §4)', () => {
  it('US1-2 업무일·발생 시각·LOT 줄이 맞으면 통과한다', () => {
    expect(errorsOf(BODY)).toEqual([]);
  });

  it('C-8 업무일은 YYYY-MM-DD, 발생 시각은 시각 형식이다', () => {
    expect(errorsOf({ ...BODY, businessDate: '2026/11/28', occurredAt: 'nope' }).map((item) => item.field)).toEqual(['businessDate', 'occurredAt']);
  });

  it('US1-5 한 건에 같은 LOT 이 두 줄이면 400 — 반납 가능 양이 두 벌이 된다', () => {
    const errors = errorsOf({ ...BODY, lines: [{ lotId: 1, returnQty: 5 }, { lotId: 2, returnQty: 5 }, { lotId: 1, returnQty: 5 }] });
    expect(errors).toEqual([expect.objectContaining({ field: 'lines[2].lotId', code: 'INVALID' })]);
  });
});

describe('#514 W/O 를 고르지 않은 반납 나누기', () => {
  const D = (value: number) => new Prisma.Decimal(value);
  const share = (workOrderId: bigint, fieldPending: number): ReturnShare => ({
    holding: { workOrderId, workOrderNo: `WO-${workOrderId}`, qty: D(0), since: new Date(0) }, lotCap: D(0), room: null, finalized: false,
    fieldPending: D(fieldPending),
  });
  const room = (returnable: number): LotRoom => ({ returnable: D(returnable), suggested: D(returnable) });
  const split = (qty: number, shares: ReturnShare[], rooms: LotRoom[], picked = false) =>
    splitByShares(D(qty), 1n, shares, rooms, picked, new Map()).map((part) => [part.workOrderId, part.qty.toNumber(), part.attributionCode]);

  it('현장 반납한 W/O(4) 가 뒤에 있어도 그 남은 양만큼 먼저 받는다 — 나머지는 몫 순서(이관 받은 W/O 3 먼저)', () => {
    // 이관 받은 W/O 3 은 반납 여지 66, 현장 반납한 출고 W/O 4 는 현장 반납 3,000 이 남았다.
    expect(split(3560, [share(3n, 0), share(4n, 3000)], [room(66), room(4340)])).toEqual([
      [3n, 66, 'AUTO_LATEST_ISSUE'], [4n, 3494, 'AUTO_LATEST_ISSUE'],
    ]);
    expect(split(3000, [share(3n, 0), share(4n, 3000)], [room(66), room(4340)])).toEqual([[4n, 3000, 'AUTO_LATEST_ISSUE']]);
  });

  it('현장 반납이 없으면 지금처럼 몫 순서대로 나눈다', () => {
    expect(split(100, [share(3n, 0), share(4n, 0)], [room(66), room(4340)])).toEqual([
      [3n, 66, 'AUTO_LATEST_ISSUE'], [4n, 34, 'AUTO_LATEST_ISSUE'],
    ]);
  });

  it('W/O 를 고른 줄은 현장 반납을 보지 않는다', () => {
    expect(split(10, [share(3n, 0)], [room(66)], true)).toEqual([[3n, 10, 'WORK_ORDER_PICKED']]);
  });
});
