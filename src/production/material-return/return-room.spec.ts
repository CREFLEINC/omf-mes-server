import { Prisma } from '@prisma/client';

import { LotTally } from '../work-order/close-adjustment/close-adjustment-rules';
import { RoomLot, itemReturnRoom, lotReturnRoom } from './return-room';

const D = (value: number) => new Prisma.Decimal(value);

function lot(over: Partial<LotTally> = {}, warehouseReturned = 0): RoomLot {
  return {
    tally: {
      issued: D(100), fieldReturn: D(0), warehouseReturn: D(0), stockReturn: D(0), scrapped: D(0), filled: D(0),
      scanned: false, confirmed: false, transferredIn: D(0), transferredOut: D(0), ...over,
    },
    warehouseReturned: D(warehouseReturned),
  };
}

const text = (room: { returnable: Prisma.Decimal; suggested: Prisma.Decimal }) => [room.returnable.toString(), room.suggested.toString()];

describe('반납 여지 — 실적으로 쓴 양을 뺀다(사용자 결정 2026-12-10)', () => {
  it('100 출고 · 실적 기준 80 사용이면 기본값도 상한도 20 이다(허용 0%)', () => {
    const room = itemReturnRoom([lot()], D(80), D(0));
    expect(text(lotReturnRoom(D(100), room, 3))).toEqual(['20', '20']);
  });

  it('허용 % 는 기대 사용량에 곱해 상한에만 더한다 — 기본값은 그대로', () => {
    const room = itemReturnRoom([lot()], D(80), D(5));
    expect(text(lotReturnRoom(D(100), room, 3))).toEqual(['24', '20']);
  });

  it('같은 품목 두 LOT 은 품목 남은 양을 함께 쓴다 — 앞 줄이 쓴 만큼 뒤 줄 상한이 준다', () => {
    const room = itemReturnRoom([lot(), lot()], D(50), D(0));
    expect(text(lotReturnRoom(D(100), room, 3))).toEqual(['100', '100']);
    expect(text(lotReturnRoom(D(100), room, 3, D(100)))).toEqual(['50', '50']);
  });

  it('폐기 · 창고 반납은 빼고 채움은 더한다 · 현장 반납은 실물이 아직 현장이라 빼지 않는다', () => {
    const room = itemReturnRoom([lot({ scrapped: D(10), filled: D(20), fieldReturn: D(40) }, 5)], D(80), D(0));
    expect(room?.suggested.toString()).toBe('25');
  });

  it('넘김은 가진 양에 든다 — 받은 양은 더하고 보낸 양은 뺀다', () => {
    const room = itemReturnRoom([lot({ transferredIn: D(30), transferredOut: D(50) })], D(60), D(0));
    expect(room?.suggested.toString()).toBe('20');
  });

  it('실적이 출고보다 많이 썼으면 0 이다(음수로 내려가지 않는다)', () => {
    const room = itemReturnRoom([lot()], D(130), D(10));
    expect(text(lotReturnRoom(D(100), room, 3))).toEqual(['0', '0']);
  });

  it('LOT 상한이 품목 여지보다 작으면 LOT 상한이다', () => {
    const room = itemReturnRoom([lot(), lot()], D(10), D(0));
    expect(text(lotReturnRoom(D(30), room, 3))).toEqual(['30', '30']);
  });

  it('기대 사용량을 재고 단위로 못 바꾸면 셀 수 없다 — LOT 상한만 본다', () => {
    expect(itemReturnRoom([lot()], null, D(5))).toBeNull();
    expect(text(lotReturnRoom(D(100), null, 3))).toEqual(['100', '100']);
  });

  it('LOT 단위 자릿수에서 버린다 — EA 면 정수만 낸다', () => {
    const room = itemReturnRoom([lot()], D(97), D(3));
    expect(text(lotReturnRoom(D(100), room, 0))).toEqual(['5', '3']);
  });
});
