import { Prisma } from '@prisma/client';

import { autoFinalizeStateOf, reasonViewsOf } from './auto-finalize-status';

const D = (value: number) => new Prisma.Decimal(value);
const LABELS = {
  item: (itemId: bigint) => ({ itemCode: `I${String(itemId)}`, itemName: `품목${String(itemId)}` }),
  itemUomCode: (itemId: bigint) => (itemId === 1n ? 'KG' : 'EA'),
  workOrderUomCode: 'EA',
};

describe('자동 최종 마감 상태 (사용자 결정 2026-12-22)', () => {
  const base = { days: 2, dueOn: '2026-12-24', today: '2026-12-22', reasonCount: 0, lastResult: null };

  it('꺼짐 → 막힘 → 오류 → 예정 → 다음 자정 순으로 첫 하나', () => {
    expect(autoFinalizeStateOf({ ...base, days: 0, reasonCount: 2, lastResult: 'ERROR' })).toBe('OFF');
    expect(autoFinalizeStateOf({ ...base, reasonCount: 1, lastResult: 'ERROR' })).toBe('BLOCKED');
    expect(autoFinalizeStateOf({ ...base, lastResult: 'ERROR' })).toBe('ERROR');
    expect(autoFinalizeStateOf(base)).toBe('SCHEDULED');
    // 잠겨서 건너뛴 시도는 막힘이 아니다 — 다음 자정에 다시 한다.
    expect(autoFinalizeStateOf({ ...base, dueOn: '2026-12-20', lastResult: 'LOCKED' })).toBe('NEXT_RUN');
    // 날짜 당일은 그날 회차가 이미 돌았다 — 다음 자정이다.
    expect(autoFinalizeStateOf({ ...base, dueOn: '2026-12-22' })).toBe('NEXT_RUN');
  });
});

describe('막힌 이유 — 화면용 (사용자 결정 2026-12-22)', () => {
  it('자재 불일치를 남음 → 모자람 → 환산 불가로 나누고 수량은 양수 · 환산 불가는 수량 없음', () => {
    expect(reasonViewsOf([{ code: 'CONSUMPTION_MISMATCH', items: [
      { itemId: 2n, diffQty: D(-50), judgement: 'SHORTAGE' }, { itemId: 3n, diffQty: null, judgement: 'UOM_UNCONVERTIBLE' },
      { itemId: 1n, diffQty: D(30.4), judgement: 'SURPLUS' },
    ] }], [], LABELS)).toEqual([
      { reasonCode: 'CONSUMPTION_SURPLUS', items: [{ itemId: 1, itemCode: 'I1', itemName: '품목1', qty: 30.4, uomCode: 'KG' }] },
      { reasonCode: 'CONSUMPTION_SHORTAGE', items: [{ itemId: 2, itemCode: 'I2', itemName: '품목2', qty: 50, uomCode: 'EA' }] },
      { reasonCode: 'UOM_UNCONVERTIBLE', items: [{ itemId: 3, itemCode: 'I3', itemName: '품목3', uomCode: 'EA' }] },
    ]);
  });

  it('LOT 이유는 LOT 번호 · 반제품 부족은 W/O 단위 수량(환산 불가면 없음) · 열린 세션은 맨 뒤에 단말 코드', () => {
    expect(reasonViewsOf([
      { code: 'INPUT_UNCONFIRMED', lotNos: ['L1'] },
      { code: 'WIP_INPUT_SHORTAGE', producedQty: D(100), wipInputQty: D(90), shortageQty: D(10), unconvertible: false },
      { code: 'RETURN_NOT_RECEIVED', lotNos: ['L2'] },
    ], ['INJ-28'], LABELS)).toEqual([
      { reasonCode: 'INPUT_UNCONFIRMED', lotNos: ['L1'] },
      { reasonCode: 'WIP_INPUT_SHORTAGE', qty: 10, uomCode: 'EA' },
      { reasonCode: 'RETURN_NOT_RECEIVED', lotNos: ['L2'] },
      { reasonCode: 'OPEN_SESSION', terminalCodes: ['INJ-28'] },
    ]);
    expect(reasonViewsOf([{ code: 'WIP_INPUT_SHORTAGE', producedQty: D(100), wipInputQty: D(0), shortageQty: D(0), unconvertible: true }], [], LABELS))
      .toEqual([{ reasonCode: 'WIP_INPUT_SHORTAGE', uomCode: 'EA' }]);
  });
});
