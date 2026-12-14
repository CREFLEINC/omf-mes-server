/** 경로 하나의 1분 요약 — 로그 한 줄이 된다. 시간 단위는 ms. */
export interface RouteMinute {
  method: string;
  route: string;
  count: number;
  /** 5xx 와 끊긴 요청(499). */
  errors: number;
  p50: number;
  p95: number;
  max: number;
}

/**
 * 경로마다 1분 동안 남기는 표본의 상한. 넘치면 저수지 표집으로 갈아 끼워 메모리를 묶는다 —
 * 단말이 몰려도 경로당 이만큼만 쥔다. 개수·오류·최대는 표집과 상관없이 정확하다.
 */
export const SAMPLE_CAP = 4096;

interface Bucket {
  count: number;
  errors: number;
  max: number;
  samples: number[];
}

export class RouteStats {
  private buckets = new Map<string, Bucket>();

  constructor(private readonly random: () => number = Math.random) {}

  record(method: string, route: string, status: number, ms: number): void {
    const key = `${method} ${route}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { count: 0, errors: 0, max: 0, samples: [] };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (status >= 499) bucket.errors += 1;
    if (ms > bucket.max) bucket.max = ms;
    if (bucket.samples.length < SAMPLE_CAP) {
      bucket.samples.push(ms);
    } else {
      const slot = Math.floor(this.random() * bucket.count);
      if (slot < SAMPLE_CAP) bucket.samples[slot] = ms;
    }
  }

  /** 모은 것을 내보내고 비운다. 요청이 없던 경로는 줄이 없다. */
  drain(): RouteMinute[] {
    const minutes: RouteMinute[] = [];
    for (const [key, bucket] of this.buckets) {
      const space = key.indexOf(' ');
      const sorted = bucket.samples.sort((a, b) => a - b);
      minutes.push({
        method: key.slice(0, space),
        route: key.slice(space + 1),
        count: bucket.count,
        errors: bucket.errors,
        p50: roundMs(nearestRank(sorted, 0.5)),
        p95: roundMs(nearestRank(sorted, 0.95)),
        max: roundMs(bucket.max),
      });
    }
    this.buckets = new Map();
    return minutes;
  }
}

function nearestRank(sorted: number[], quantile: number): number {
  return sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)];
}

export function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10;
}
