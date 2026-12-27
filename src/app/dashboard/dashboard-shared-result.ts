/** 대시보드 화면은 1분마다 새로 고친다 — 그 절반까지 늦은 값을 함께 본다. */
const DEFAULT_SHARE_SECONDS = 30;

interface Entry<T> {
  readonly startedAt: number;
  readonly result: Promise<T>;
}

/**
 * 같은 물음의 답을 잠시 함께 쓴다. 계산 중에 온 요청도 새로 계산하지 않고 그 답을 기다린다.
 * 실패한 답은 남기지 않는다. `DASHBOARD_SHARE_SECONDS=0` 이면 매번 계산한다(시험이 쓴다).
 */
export class SharedResult<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly keepMs: number;

  constructor(seconds = Number(process.env.DASHBOARD_SHARE_SECONDS ?? DEFAULT_SHARE_SECONDS)) {
    this.keepMs = seconds * 1000;
  }

  get(key: string, compute: () => Promise<T>): Promise<T> {
    const now = Date.now();
    for (const [old, entry] of this.entries) if (now - entry.startedAt >= this.keepMs) this.entries.delete(old);
    const kept = this.entries.get(key);
    if (kept !== undefined) return kept.result;
    const entry: Entry<T> = { startedAt: now, result: compute() };
    if (this.keepMs > 0) {
      this.entries.set(key, entry);
      entry.result.catch(() => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      });
    }
    return entry.result;
  }
}
