/**
 * `fn` 을 최대 `limit` 개씩 동시에 돌리고 결과를 «입력 순서대로» 돌려준다.
 * 하나가 던지면 새 항목은 꺼내지 않고, 이미 돌고 있는 것이 끝나기를 기다린 뒤 첫 오류로 거부한다 —
 * 응답이 나간 뒤에도 질의가 남아 돌거나 처리되지 않은 거부가 생기지 않게.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index]);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  if (failure !== undefined) throw failure.error;
  return results;
}
