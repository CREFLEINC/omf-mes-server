import { PrismaService } from '../../src/prisma/prisma.service';

/** 잠금을 기다리는 연결이 `count` 개가 될 때까지 기다린다 — 두 요청을 정한 순서로 겹치게 할 때 쓴다. `timeoutMs` 가 지나면 그냥 돌아온다. */
export async function untilLockWaits(prisma: PrismaService, count: number, timeoutMs = 3000): Promise<void> {
  for (const until = Date.now() + timeoutMs; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (n >= count) return;
  }
}

/** `lock` 이 잡은 행을 쥔 채 `run` 을 돌린다 — `run` 이 부르는 `release` 뒤에 푼다. */
export async function whileLocked<T>(prisma: PrismaService, lock: (tx: Pick<PrismaService, '$queryRaw'>) => Promise<unknown>, run: (release: () => void) => Promise<T>): Promise<T> {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let locked: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => { locked = resolve; });
  const holder = prisma.$transaction(async (tx) => { await lock(tx); locked(); await released; }, { timeout: 20_000 });
  await ready;
  try {
    return await run(release);
  } finally {
    release();
    await holder;
  }
}
