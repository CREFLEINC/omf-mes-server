import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';

/** 한 묶음 — 짧은 트랜잭션으로 끊어 낮 업무와 잠금이 오래 겹치지 않게 한다. */
export const PURGE_BATCH_SIZE = 2_000;
const TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 5_000 };

export interface StepOutcome {
  count: number;
  /** 단계를 멈춘 까닭 — 그 표는 다음 날 다시 본다. */
  failure?: string;
}

/** 묶음 사이에 멈춤 깃발·리스를 확인한다 — 거짓이면 그 자리에서 접는다. */
export type Proceed = () => Promise<boolean>;

type Tx = Prisma.TransactionClient;

/**
 * 만료된 중복 요청 기록. `IN_PROGRESS` 는 업무와 같은 트랜잭션에서만 살아 커밋된 채로 남지 않는다 — 상태를 가리지 않는다.
 * 혹시 남았더라도 만료 뒤에는 그 키를 영영 409 로 막을 뿐이라 지우는 편이 맞다.
 */
export function purgeExpiredIdempotency(prisma: PrismaService, batchSize: number, proceed: Proceed): Promise<StepOutcome> {
  return inBatches(prisma, batchSize, proceed, async (tx, limit) => {
    const rows = await tx.$queryRaw<{ idempotency_key: string }[]>`
      SELECT idempotency_key FROM app.idempotency_record
       WHERE expires_at < now()
       ORDER BY expires_at LIMIT ${limit}
         FOR UPDATE SKIP LOCKED`;
    if (rows.length > 0) {
      const keys = rows.map((row) => row.idempotency_key);
      await tx.$executeRaw`DELETE FROM app.idempotency_record WHERE idempotency_key = ANY(${keys}::uuid[])`;
    }
    return rows.length;
  });
}

/**
 * 묶음마다 한 트랜잭션 — 잠금 대기 2초·질의 15초로 줄여(앱 연결 기본 10초·30초) 낮 업무를 오래 막지 않는다.
 * id 를 먼저 골라 배열로 지운다 — `IN (SELECT … LIMIT)` 꼴은 표 전체를 해시로 읽는다(2-1a 실측).
 * 잠금 대기·시간 초과를 포함해 어떤 오류든 그 단계만 접고 지운 수와 까닭을 낸다.
 */
async function inBatches(
  prisma: PrismaService, batchSize: number, proceed: Proceed, batch: (tx: Tx, limit: number) => Promise<number>,
): Promise<StepOutcome> {
  let count = 0;
  try {
    while (await proceed()) {
      const deleted = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', '2s', true), set_config('statement_timeout', '15s', true)`;
        return batch(tx, batchSize);
      }, TRANSACTION_OPTIONS);
      count += deleted;
      // 묶음보다 적게 골랐으면 끝이다 — SKIP LOCKED 로 건너뛴 행은 다음 날 다시 본다.
      if (deleted < batchSize) break;
    }
    return { count };
  } catch (error) {
    return { count, failure: failureOf(error) };
  }
}

function failureOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/55P03|lock timeout/.test(text)) return '잠금 대기 2초 넘음(55P03) — 다음 날 다시';
  if (/57014|statement timeout/.test(text)) return '질의 15초 넘음(57014) — 다음 날 다시';
  return text.slice(0, 500);
}
