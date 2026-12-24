import { Prisma } from '@prisma/client';

import {
  LotTally, availableQty, exceeds, inputRequired, inputStateOf, inputUnconfirmed, reflectedReturn, remainingQty, returnNotReceived, shapeError,
} from './close-adjustment-rules';

const d = (value: number) => new Prisma.Decimal(value);
const lot = (over: Partial<Record<keyof LotTally, number | boolean>> = {}): LotTally => ({
  issued: d(Number(over.issued ?? 100)), fieldReturn: d(Number(over.fieldReturn ?? 0)), warehouseReturn: d(Number(over.warehouseReturn ?? 0)),
  stockReturn: d(Number(over.stockReturn ?? 0)),
  scrapped: d(Number(over.scrapped ?? 0)), filled: d(Number(over.filled ?? 0)), scanned: over.scanned === true, confirmed: over.confirmed === true,
  transferredIn: d(Number(over.transferredIn ?? 0)), transferredOut: d(Number(over.transferredOut ?? 0)),
  ...(over.autoReturned === undefined ? {} : { autoReturned: d(Number(over.autoReturned)) }),
});
const SCOPE = { inputScan: true, reconcileTarget: true };

describe('W/O 자재 넘김 셈 (사용자 결정 2026-12-10)', () => {
  it('보낸 넘김은 남은 양에서 빠지고 받은 넘김은 더해진다 — 출고 100 · 보냄 40 → 60, 출고 0 · 받음 40 → 40', () => {
    expect(remainingQty(lot({ transferredOut: 40 })).toNumber()).toBe(60);
    expect(remainingQty(lot({ issued: 0, transferredIn: 40 })).toNumber()).toBe(40);
    expect(remainingQty(lot({ issued: 0, transferredIn: 40, transferredOut: 10, warehouseReturn: 5, scrapped: 5 })).toNumber()).toBe(20);
  });

  it('반납·폐기 상한은 가진 양(출고 + 받음 − 보냄) 기준이다 — 받기만 한 LOT 도 반납·폐기할 수 있고, 다 넘긴 LOT 은 0', () => {
    const received = lot({ issued: 0, transferredIn: 40, fieldReturn: 10 });
    expect(availableQty(received, 'FIELD_RETURN').toNumber()).toBe(30);
    expect(availableQty(received, 'SCRAP').toNumber()).toBe(30);
    expect(exceeds(lot({ transferredOut: 100 }), 'SCRAP', d(1))?.toNumber()).toBe(0);
  });

  it('받은 LOT 도 투입 확인 대상이다 — 스캔 사용 공정 · 남은 양 > 0 · 스캔 없음', () => {
    expect(inputUnconfirmed(lot({ issued: 0, transferredIn: 40 }), SCOPE)).toBe(true);
    expect(inputRequired(lot({ transferredOut: 100 }), SCOPE)).toBe(false);
  });
});

describe('소모 조정 규칙 (피처 020 T018)', () => {
  it('Q3·US4-4·SC-004 현장 15 → 창고 15 → 창고 5 더 = 반영 반납 15 · 15 · 20', () => {
    expect(reflectedReturn(lot({ fieldReturn: 15 })).toNumber()).toBe(15);
    expect(reflectedReturn(lot({ fieldReturn: 15, warehouseReturn: 15 })).toNumber()).toBe(15);
    expect(reflectedReturn(lot({ fieldReturn: 15, warehouseReturn: 20 })).toNumber()).toBe(20);
    expect(remainingQty(lot({ fieldReturn: 15, warehouseReturn: 20, scrapped: 5 })).toNumber()).toBe(75);
  });

  it('서버가 자동으로 넣은 창고 반납은 현장 반납의 짝이 아니다 — 자동 30 뒤 현장 5 는 창고가 5 를 더 받아야 끝난다', () => {
    const waiting = lot({ issued: 50, warehouseReturn: 30, autoReturned: 30, fieldReturn: 5 });
    expect([reflectedReturn(waiting), remainingQty(waiting), returnNotReceived(waiting), availableQty(waiting, 'FIELD_RETURN')].map(Number)).toEqual([35, 15, 5, 15]);
    const received = lot({ issued: 50, warehouseReturn: 35, autoReturned: 30, fieldReturn: 5 });
    expect([reflectedReturn(received), returnNotReceived(received)].map(Number)).toEqual([35, 0]);
  });

  it('남은 생산 LOT 되돌림은 현장·창고 반납과 겹치지 않고 그대로 더해 남은 양을 줄인다', () => {
    expect(reflectedReturn(lot({ fieldReturn: 15, warehouseReturn: 20, stockReturn: 3 })).toNumber()).toBe(23);
    expect(remainingQty(lot({ issued: 10, stockReturn: 3 })).toNumber()).toBe(7);
  });

  it('I-1 max(현장, 창고) + 폐기 ≤ 출고 — 넘는 등록은 가능 양을 돌려준다', () => {
    const a = lot({ issued: 100, fieldReturn: 15, scrapped: 5 });
    expect(availableQty(a, 'SCRAP').toNumber()).toBe(80);
    expect(availableQty(a, 'FIELD_RETURN').toNumber()).toBe(80);
    expect(exceeds(a, 'SCRAP', d(80))).toBeNull();
    expect(exceeds(a, 'SCRAP', d(81))?.toNumber()).toBe(80);
    // 창고가 먼저 받은 15 를 현장이 늦게 등록해도 반영 반납은 15 그대로라 막지 않는다(US4-4 반대 순서).
    const late = lot({ issued: 15, warehouseReturn: 15 });
    expect(exceeds(late, 'FIELD_RETURN', d(15))).toBeNull();
    expect(exceeds(late, 'SCRAP', d(1))?.toNumber()).toBe(0);
  });

  it('omf-all-around#513 생산 LOT 은 재공에서 바로 투입받아 남은 되돌림 몫(reserved)을 빼고 센다 — 0 아래는 0', () => {
    const semi = lot({ issued: 100, fieldReturn: 10 });
    expect(exceeds(semi, 'FIELD_RETURN', d(60), d(30))).toBeNull();
    expect(exceeds(semi, 'FIELD_RETURN', d(61), d(30))?.toNumber()).toBe(60);
    expect(exceeds(semi, 'SCRAP', d(1), d(200))?.toNumber()).toBe(0);
  });

  it('US2-4 사유 공백 거절 · 수량 ≤ 0 거절 · 투입 확인은 수량 없이 사유만', () => {
    expect(shapeError('SCRAP', 5, '  ')).toEqual({ field: 'reason', message: '사유를 입력하세요' });
    expect(shapeError('INPUT_CONFIRM', undefined, '')).toEqual({ field: 'reason', message: '사유를 입력하세요' });
    expect(shapeError('INPUT_CONFIRM', undefined, '스캔 누락')).toBeNull();
    expect(shapeError('FIELD_RETURN', 0, undefined)).toEqual({ field: 'qty', message: '수량은 0 보다 커야 합니다.' });
    expect(shapeError('FIELD_RETURN', 15, undefined)).toBeNull();
  });

  it('폐기 사유 코드 — 폐기에만 · POP 단말 폐기는 필수 · 웹은 자유 입력 사유와 둘 중 하나', () => {
    expect(shapeError('FIELD_RETURN', 1, undefined, 'CONTAMINATED')).toEqual({ field: 'reasonCode', message: '폐기 사유 코드는 폐기에만 적습니다' });
    expect(shapeError('INPUT_CONFIRM', undefined, '스캔 누락', 'ETC')).toEqual({ field: 'reasonCode', message: '폐기 사유 코드는 폐기에만 적습니다' });
    expect(shapeError('SCRAP', 1, '오염', undefined, true)).toEqual({ field: 'reasonCode', message: '폐기 사유를 고르세요' });
    expect(shapeError('SCRAP', 1, undefined, 'DROPPED', true)).toBeNull();
    expect(shapeError('SCRAP', 1, undefined, 'DROPPED')).toBeNull();
    expect(shapeError('SCRAP', 1, '오염')).toBeNull();
    expect(shapeError('SCRAP', 1, ' ', '')).toEqual({ field: 'reason', message: '사유를 입력하세요' });
    expect(shapeError('INPUT_CONFIRM', undefined, '', undefined, true)).toEqual({ field: 'reason', message: '사유를 입력하세요' });
  });

  it('US6-5·US6-7·US6-8 투입 상태·투입 확인 대상 — 스캔 > 확인 > 채움, 남은 양 0 이면 대상 아님, 스캔 미사용·대조 대상 아님도 아님', () => {
    expect(inputStateOf(lot({ scanned: true, confirmed: true }))).toBe('SCANNED');
    expect(inputStateOf(lot({ confirmed: true, filled: 4 }))).toBe('CONFIRMED');
    expect(inputStateOf(lot({ issued: 0, filled: 4 }))).toBe('FILLED');
    expect(inputStateOf(lot())).toBe('NONE');
    expect(inputUnconfirmed(lot(), SCOPE)).toBe(true);
    expect(inputUnconfirmed(lot({ fieldReturn: 60, scrapped: 40 }), SCOPE)).toBe(false);
    expect(inputRequired(lot(), { inputScan: false, reconcileTarget: true })).toBe(false);
    expect(inputRequired(lot(), { inputScan: true, reconcileTarget: false })).toBe(false);
    expect(inputUnconfirmed(lot({ confirmed: true }), SCOPE)).toBe(false);
  });
});
