import { mapLimit } from './map-limit';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** W/O 목록의 행별 소모 대조를 몇 개씩 동시에 돌리는 도우미 — 결과가 행과 어긋나거나 연결 풀을 넘겨 쓰면 안 된다. */
describe('mapLimit', () => {
  it('늦게 시작한 것이 먼저 끝나도 결과는 입력 순서다', async () => {
    const delays = [40, 30, 20, 10, 0, 35, 5];
    const finished: number[] = [];
    const results = await mapLimit(delays.map((ms, index) => ({ ms, index })), 4, async ({ ms, index }) => {
      await wait(ms);
      finished.push(index);
      return index * 10;
    });
    expect(finished).not.toEqual(delays.map((_, index) => index));
    expect(results).toEqual(delays.map((_, index) => index * 10));
  });

  it('동시에 도는 것은 한도를 넘지 않고, 한도까지는 함께 돈다', async () => {
    let active = 0;
    let peak = 0;
    await mapLimit(Array.from({ length: 11 }, (_, index) => index), 4, async (index) => {
      active += 1;
      peak = Math.max(peak, active);
      await wait(5 + (index % 3) * 5);
      active -= 1;
    });
    expect(peak).toBe(4);
  });

  it('하나가 던지면 첫 오류로 거부하고, 돌던 것이 다 끝난 뒤에 거부하며, 남은 항목은 시작하지 않는다', async () => {
    let active = 0;
    const started: number[] = [];
    const first = new Error('첫 실패');
    const outcome = mapLimit(Array.from({ length: 10 }, (_, index) => index), 4, async (index) => {
      started.push(index);
      active += 1;
      try {
        await wait(index === 1 ? 5 : 20);
        if (index === 1) throw first;
        if (index === 2) throw new Error('두 번째 실패');
      } finally {
        active -= 1;
      }
    }).catch((error: unknown) => ({ error, activeAtReject: active }));

    await expect(outcome).resolves.toEqual({ error: first, activeAtReject: 0 });
    expect(started).toEqual([0, 1, 2, 3]);
  });
});
