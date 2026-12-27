import { Prisma } from '@prisma/client';

import { PrismaService } from '../../prisma/prisma.service';

/** 한 묶음 — 짧은 트랜잭션으로 끊어 낮 업무와 잠금이 오래 겹치지 않게 한다. */
export const PURGE_BATCH_SIZE = 2_000;
/** 받기 완료 연동 메시지 보관 일수(사용자 결정 2026-12-12). */
const INBOUND_RETENTION_DAYS = 90;
/** 알림·Zalo 보관 일수(사용자 결정 2026-12-12). */
const NOTIFICATION_RETENTION_DAYS = 180;
/** 화면 오류 · 느린 요청 기록 보관 일수. */
const CLIENT_EVENT_RETENTION_DAYS = 30;
const TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 5_000 };

export interface StepOutcome {
  count: number;
  /** 단계를 멈춘 까닭 — 그 표는 다음 날 다시 본다. */
  failure?: string;
  /** 결과 줄 끝에 붙일 말. */
  detail?: string;
  /** 단계는 끝났어도 사람이 봐야 할 것 — 한 줄씩 경고로 남긴다. */
  warnings?: string[];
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
 * 받기(INBOUND) 완료·취소 연동 메시지 중 90일 지난 것. ⛔ 보내기(OUTBOUND)는 지우지 않는다 — 기록이 있는지로 「이미 보냄」을
 * 가르는 코드가 있다. 이 메시지를 가리키는 행(FK · NO ACTION)이 있으면 건너뛴다.
 * 방향·상태 조건은 글자 그대로 둔다 — 부분 색인 `ix_integration_message_inbound_finished` 와 맞아야 그 색인을 탄다.
 */
export function purgeInboundMessages(prisma: PrismaService, batchSize: number, proceed: Proceed): Promise<StepOutcome> {
  return inBatches(prisma, batchSize, proceed, async (tx, limit) => {
    const rows = await tx.$queryRaw<{ integration_message_id: bigint }[]>`
      SELECT m.integration_message_id FROM integration.integration_message m
       WHERE m.direction_code = 'INBOUND' AND m.status_code IN ('DONE', 'CANCELLED')
         AND m.completed_at < now() - make_interval(days => ${INBOUND_RETENTION_DAYS}::int)
         AND NOT EXISTS (SELECT 1 FROM integration.erp_outbound_row r WHERE r.integration_message_id = m.integration_message_id)
         AND NOT EXISTS (SELECT 1 FROM integration.record_provenance p WHERE p.integration_message_id = m.integration_message_id)
         AND NOT EXISTS (
           SELECT 1 FROM production.production_order_acknowledgement a WHERE a.integration_message_id = m.integration_message_id)
       ORDER BY m.completed_at LIMIT ${limit}
         FOR UPDATE OF m SKIP LOCKED`;
    if (rows.length > 0) {
      const ids = rows.map((row) => row.integration_message_id);
      await tx.$executeRaw`DELETE FROM integration.integration_message WHERE integration_message_id = ANY(${ids}::bigint[])`;
    }
    return rows.length;
  });
}

/**
 * 180일 지난 알림 이벤트와 그 받는 사람 알림·Zalo 발송 행. 아직 보내는 중(PENDING·SENDING)인 Zalo 가 걸린 이벤트는 남긴다.
 * 이벤트를 가리키는 두 표(FK · NO ACTION)를 먼저 지운다 — 같은 묶음을 한 트랜잭션에서.
 */
export function purgeNotifications(prisma: PrismaService, batchSize: number, proceed: Proceed): Promise<StepOutcome> {
  return inBatches(prisma, batchSize, proceed, async (tx, limit) => {
    const rows = await tx.$queryRaw<{ notification_event_id: bigint }[]>`
      SELECT e.notification_event_id FROM app.notification_event e
       WHERE e.created_at < now() - make_interval(days => ${NOTIFICATION_RETENTION_DAYS}::int)
         AND NOT EXISTS (
           SELECT 1 FROM app.zalo_delivery z
            WHERE z.notification_event_id = e.notification_event_id AND z.status_code IN ('PENDING', 'SENDING'))
       ORDER BY e.created_at LIMIT ${limit}
         FOR UPDATE OF e SKIP LOCKED`;
    if (rows.length > 0) {
      const ids = rows.map((row) => row.notification_event_id);
      await tx.$executeRaw`DELETE FROM app.zalo_delivery WHERE notification_event_id = ANY(${ids}::bigint[])`;
      await tx.$executeRaw`DELETE FROM app.notification WHERE notification_event_id = ANY(${ids}::bigint[])`;
      await tx.$executeRaw`DELETE FROM app.notification_event WHERE notification_event_id = ANY(${ids}::bigint[])`;
    }
    return rows.length;
  });
}

export function purgeClientEvents(prisma: PrismaService, batchSize: number, proceed: Proceed): Promise<StepOutcome> {
  return inBatches(prisma, batchSize, proceed, async (tx, limit) => {
    const rows = await tx.$queryRaw<{ client_event_id: bigint }[]>`
      SELECT client_event_id FROM app.client_event
       WHERE received_at < now() - make_interval(days => ${CLIENT_EVENT_RETENTION_DAYS}::int)
       ORDER BY received_at LIMIT ${limit}
         FOR UPDATE SKIP LOCKED`;
    if (rows.length > 0) {
      const ids = rows.map((row) => row.client_event_id);
      await tx.$executeRaw`DELETE FROM app.client_event WHERE client_event_id = ANY(${ids}::bigint[])`;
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
