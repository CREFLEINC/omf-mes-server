import { plantDays, sendDateOf } from './plant-days';

const HANOI = 'Asia/Ho_Chi_Minh';
const at = (local: string) => new Date(`${local}+07:00`);

describe('sendDateOf — 어느 날의 일인가', () => {
  it('야간조가 08:00 에 끝나면 07:59:59 까지는 앞날, 08:00 부터 그날이다', () => {
    const day = { timezone: HANOI, closeTime: '08:00:00' };
    expect(sendDateOf(at('2026-12-26T07:59:59'), day)).toBe('2026-12-25');
    expect(sendDateOf(at('2026-12-26T08:00:00'), day)).toBe('2026-12-26');
  });

  it('자정을 넘기는 교대가 없는 공장은 달력 날짜다', () => {
    const day = { timezone: HANOI, closeTime: '00:00:00' };
    expect(sendDateOf(at('2026-12-25T23:59:59'), day)).toBe('2026-12-25');
    expect(sendDateOf(at('2026-12-26T00:00:00'), day)).toBe('2026-12-26');
  });
});

describe('plantDays — 어디까지 보낼 차례인가', () => {
  const plant = (id: bigint, ends: string[]) => ({
    plant_id: id, plant_code: `P${id}`, timezone_code: HANOI, shift: ends.map((end) => ({ end_time: new Date(`1970-01-01T${end}Z`) })),
  });
  const dueBefore = async (now: string) => {
    const findMany = async () => [plant(1n, ['06:00:00', '08:00:00']), plant(2n, [])];
    const days = await plantDays({ plant: { findMany } } as never, at(now));
    return [days.get(1n)?.dueBefore, days.get(2n)?.dueBefore];
  };

  it('공장마다 자기 마감 시각까지 보낸다 — 야간조가 여럿이면 가장 늦게 끝나는 시각이다', async () => {
    expect(await dueBefore('2026-12-26T08:00:00')).toEqual([at('2026-12-26T08:00:00'), at('2026-12-26T00:00:00')]);
  });

  it('⭐ 한 공장이라도 그날이 안 닫혔으면 자정에 닫힌 공장도 그 전날까지만 보낸다', async () => {
    expect(await dueBefore('2026-12-26T07:59:59')).toEqual([at('2026-12-25T08:00:00'), at('2026-12-25T00:00:00')]);
  });
});
