/**
 * 새벽 유지 작업(성능 #1395 2단계 2-1b) — 보관 정리. 앱의 러너는 global-setup 이 끄고(`NIGHTLY_MAINTENANCE_ENABLED='false'`),
 * 시험이 러너를 직접 만들어 `tick(now)` 로 시각을 움직인다. 지우는 경계는 DB 의 `now()` 라 행 시각은 DB 기준으로 넣는다.
 * 같은 DB 의 다른 검사 행도 지워질 수 있으니 건수가 아니라 이 검사가 넣은 행만 본다.
 */
import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { NightlyMaintenanceRunner, StepReport } from '../src/app/nightly-maintenance/nightly-maintenance.runner';
import { SyncLease } from '../src/integration/erp/sync-lease';
import { zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'E2NM';
const HANOI = 'Asia/Ho_Chi_Minh';
const SEOUL = 'Asia/Seoul';
const DAY = '2030-01-10';
const NEXT_DAY = '2030-01-11';
const at = (day: string, time: string, timezone = HANOI): Date => zonedToUtc(day, time, timezone);
const always = { acquire: async () => true, release: async () => undefined };
/** 경계 바로 안쪽·바깥 — 회차가 도는 사이 DB 시각이 몇 초 흐르므로 1분 띄운다. */
const INBOUND_OUT = '90 days 1 minute';
const INBOUND_IN = '89 days 23 hours 59 minutes';
const CLIENT_EVENT_OUT = '30 days 1 minute';
const CLIENT_EVENT_IN = '29 days 23 hours 59 minutes';
const EVENT_OUT = '180 days 1 minute';
const EVENT_IN = '179 days 23 hours 59 minutes';

describe('새벽 유지 작업 — 보관 정리 (e2e)', () => {
  let prisma: PrismaService;
  const ids: Record<string, bigint> = {};
  let seq = 0;

  const runner = (lease: Pick<SyncLease, 'acquire' | 'release'> = always, batchSize?: number): NightlyMaintenanceRunner =>
    new NightlyMaintenanceRunner(true, prisma, lease, batchSize);
  /** 하노이 공장만 보고 창 안(03:00)에 한 번 돈다. */
  const runOnce = async (batchSize?: number): Promise<StepReport[]> => {
    const reports = await runner(always, batchSize).tick(at(DAY, '03:00:00'), [ids.hanoi]);
    if (reports === null) throw new Error('돌지 않았다');
    return reports;
  };
  const reportOf = (reports: StepReport[], step: string): StepReport | undefined => reports.find((r) => r.step === step);

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await cleanup();
    await makeMasters();
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  async function makeMasters(): Promise<void> {
    const legal = await prisma.legal_entity.create({
      data: { legal_entity_code: PREFIX, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: HANOI },
    });
    ids.unit = (await prisma.business_unit.create({
      data: { legal_entity_id: legal.legal_entity_id, business_unit_code: PREFIX, business_unit_name: PREFIX },
    })).business_unit_id;
    const plant = (code: string, timezone: string) => prisma.plant.create({
      data: { legal_entity_id: legal.legal_entity_id, plant_code: code, plant_name: code, timezone_code: timezone },
    });
    ids.hanoi = (await plant(`${PREFIX}-HAN`, HANOI)).plant_id;
    ids.seoul = (await plant(`${PREFIX}-SEL`, SEOUL)).plant_id;
    ids.user = (await prisma.app_user.findFirstOrThrow({ where: { login_id: 'admin' } })).app_user_id;
    const uom = await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } });
    ids.item = (await prisma.item.create({
      data: { item_code: PREFIX, item_name: PREFIX, item_type_code: 'FINISHED_GOODS', base_uom_id: uom.uom_id },
    })).item_id;
    ids.order = (await prisma.production_order.create({
      data: {
        production_order_no: PREFIX, business_unit_id: ids.unit, plant_id: ids.hanoi, item_id: ids.item, order_qty: 1,
        uom_id: uom.uom_id, status_code: 'RELEASED',
      },
    })).production_order_id;
  }

  async function cleanup(): Promise<void> {
    const messages = { message_key: { startsWith: `${PREFIX}-` } };
    await prisma.production_order_acknowledgement.deleteMany({ where: { production_order: { production_order_no: PREFIX } } });
    await prisma.record_provenance.deleteMany({ where: { integration_message: messages } });
    await prisma.erp_outbound_row.deleteMany({ where: { relay_table_name: PREFIX } });
    await prisma.integration_message.deleteMany({ where: messages });
    const events = { notification_event: { aggregate_type_code: PREFIX } };
    await prisma.zalo_delivery.deleteMany({ where: events });
    await prisma.notification.deleteMany({ where: events });
    await prisma.notification_event.deleteMany({ where: { aggregate_type_code: PREFIX } });
    await prisma.idempotency_record.deleteMany({ where: { request_fingerprint: PREFIX } });
    await prisma.client_event.deleteMany({ where: { app_version: PREFIX } });
    await prisma.table_size_daily.deleteMany({ where: { table_name: PREFIX } });
    await prisma.production_order.deleteMany({ where: { production_order_no: PREFIX } });
    await prisma.item.deleteMany({ where: { item_code: PREFIX } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: `${PREFIX}-` } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: PREFIX } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: PREFIX } });
    await prisma.sync_lease.deleteMany({ where: { lease_name: `${PREFIX}-lease` } });
  }

  const clientEvent = (route: string, age: string): Promise<number> => prisma.$executeRaw`
    INSERT INTO app.client_event (kind_code, app_code, app_version, route, occurred_at, received_at)
    VALUES ('SLOW_REQUEST', 'WEB', ${PREFIX}, ${route}, now(), now() - ${age}::interval)`;

  /** 만료 시각을 DB 의 지금에서 `offset`(interval) 만큼 옮긴 중복 요청 기록. */
  async function idempotency(offset: string): Promise<string> {
    const key = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO app.idempotency_record (idempotency_key, request_fingerprint, status, response_status, completed_at, expires_at)
      VALUES (${key}::uuid, ${PREFIX}, 'COMPLETED', 200, now(), now() + ${offset}::interval)`;
    return key;
  }

  /** `ago` 전에 끝난 연동 메시지. */
  async function message(direction: string, status: string, ago: string): Promise<bigint> {
    seq += 1;
    const rows = await prisma.$queryRaw<{ id: bigint }[]>`
      INSERT INTO integration.integration_message
        (message_key, interface_code, direction_code, target_type_code, target_id, payload, status_code, completed_at)
      VALUES (${`${PREFIX}-${String(seq)}`}, ${PREFIX}, ${direction}, ${PREFIX}, ${seq}, '{}', ${status}, now() - ${ago}::interval)
      RETURNING integration_message_id AS id`;
    return rows[0].id;
  }

  /** `ago` 전에 생긴 알림 이벤트 + 받는 사람 알림 + (있으면) Zalo 발송 행. */
  async function event(ago: string, zaloStatus?: string): Promise<bigint> {
    seq += 1;
    const rows = await prisma.$queryRaw<{ id: bigint }[]>`
      INSERT INTO app.notification_event (event_type_code, aggregate_type_code, aggregate_id, occurred_at, created_at)
      VALUES (${PREFIX}, ${PREFIX}, ${seq}, now() - ${ago}::interval, now() - ${ago}::interval)
      RETURNING notification_event_id AS id`;
    const id = rows[0].id;
    await prisma.notification.create({ data: { notification_event_id: id, recipient_user_id: ids.user, title: PREFIX, message: PREFIX } });
    if (zaloStatus !== undefined) {
      await prisma.zalo_delivery.create({
        data: {
          notification_event_id: id, recipient_user_id: ids.user, phone_number: '0900000000', event_type_code: PREFIX, template_data: {},
          tracking_id: `${PREFIX}-${String(seq)}-${randomUUID().slice(0, 8)}`, status_code: zaloStatus, expires_at: new Date(Date.now() + 3_600_000),
        },
      });
    }
    return id;
  }

  const idempotencyLeft = async (keys: string[]) =>
    (await prisma.idempotency_record.findMany({ where: { idempotency_key: { in: keys } }, select: { idempotency_key: true } }))
      .map((row) => row.idempotency_key).sort();
  const messagesLeft = async (messageIds: bigint[]) =>
    (await prisma.integration_message.findMany({ where: { integration_message_id: { in: messageIds } }, select: { integration_message_id: true } }))
      .map((row) => row.integration_message_id);
  const eventsLeft = async (eventIds: bigint[]) =>
    (await prisma.notification_event.findMany({ where: { notification_event_id: { in: eventIds } }, select: { notification_event_id: true } }))
      .map((row) => row.notification_event_id);

  it('중복 요청 기록 — 만료가 지난 것만 지운다', async () => {
    // 회차가 도는 사이 DB 시각이 몇 초 흐르므로 경계 양쪽을 1분 띄운다.
    const expired = await idempotency('-1 minute');
    const alive = await idempotency('1 minute');

    const reports = await runOnce();

    expect(reportOf(reports, 'purgeExpiredIdempotency')?.failure).toBeUndefined();
    expect(await idempotencyLeft([expired, alive])).toEqual([alive]);
  });

  it('연동 메시지 — 90일 지난 받기 완료·취소만 지우고, 보내기·실패·처리 중·경계 안쪽·다른 행이 가리키는 것은 남긴다', async () => {
    const doneOld = await message('INBOUND', 'DONE', INBOUND_OUT);
    const cancelledOld = await message('INBOUND', 'CANCELLED', INBOUND_OUT);
    const doneInside = await message('INBOUND', 'DONE', INBOUND_IN);
    const outboundOld = await message('OUTBOUND', 'DONE', '1000 days');
    const failedOld = await message('INBOUND', 'FAILED', '1000 days');
    const processingOld = await message('INBOUND', 'PROCESSING', '1000 days');
    const withProvenance = await message('INBOUND', 'DONE', '1000 days');
    await prisma.record_provenance.create({
      data: { entity_type_code: 'LOT', entity_id: -seq, source_system_code: PREFIX, received_at: new Date(), integration_message_id: withProvenance },
    });
    const withOutboundRow = await message('INBOUND', 'DONE', '1000 days');
    await prisma.erp_outbound_row.create({
      data: {
        integration_message_id: withOutboundRow, relay_table_name: PREFIX, document_no: PREFIX, relay_key: `${PREFIX}-${String(seq)}`,
        create_type_code: 'A', row_values: {}, status_code: 'INSERTED',
      },
    });
    const withAck = await message('INBOUND', 'DONE', '1000 days');
    await prisma.production_order_acknowledgement.create({
      data: {
        production_order_id: ids.order, acknowledgement_type_code: PREFIX, received_at: new Date(), status_code: 'PENDING',
        integration_message_id: withAck,
      },
    });

    const reports = await runOnce();

    expect(reportOf(reports, 'purgeInboundMessages')?.failure).toBeUndefined();
    const kept = [doneInside, outboundOld, failedOld, processingOld, withProvenance, withOutboundRow, withAck];
    expect((await messagesLeft([doneOld, cancelledOld, ...kept])).sort()).toEqual([...kept].sort());
  });

  it('화면 오류 · 느린 요청 — 받은 지 30일 지난 것만 지운다', async () => {
    await clientEvent('/out', CLIENT_EVENT_OUT);
    await clientEvent('/in', CLIENT_EVENT_IN);

    const reports = await runOnce();

    expect(reportOf(reports, 'purgeClientEvents')?.failure).toBeUndefined();
    const left = await prisma.client_event.findMany({ where: { app_version: PREFIX }, select: { route: true } });
    expect(left).toEqual([{ route: '/in' }]);
  });

  it('표 크기 — 표마다 한 줄을 적고 월별 칸은 부모 표로 합친다 · 400일 지난 기록은 지운다', async () => {
    const size = (age: string) => prisma.$executeRaw`
      INSERT INTO app.table_size_daily (measured_at, table_name, total_bytes, live_rows, dead_rows)
      VALUES (now() - ${age}::interval, ${PREFIX}, 1, 1, 0)`;
    await size('401 days');
    await size('399 days');
    // 앞 검사들의 회차가 적은 줄을 치운다.
    await prisma.table_size_daily.deleteMany({ where: { table_name: { startsWith: 'audit.audit_event' } } });

    const reports = await runOnce();

    expect(reportOf(reports, 'recordTableSizes')?.failure).toBeUndefined();
    expect(await prisma.table_size_daily.count({ where: { table_name: PREFIX } })).toBe(1);
    const rows = await prisma.table_size_daily.findMany({ where: { table_name: { startsWith: 'audit.audit_event' } } });
    const [{ bytes }] = await prisma.$queryRaw<{ bytes: bigint }[]>`
      SELECT sum(pg_total_relation_size(inhrelid))::bigint AS bytes FROM pg_inherits WHERE inhparent = 'audit.audit_event'::regclass`;
    expect(rows.map((row) => [row.table_name, Number(row.total_bytes)])).toEqual([['audit.audit_event', Number(bytes)]]);
  });

  it('알림 — 180일 지난 이벤트를 알림·Zalo 와 함께 지우고, 보내는 중인 Zalo 가 걸린 것·경계 안쪽은 남긴다', async () => {
    const oldPlain = await event(EVENT_OUT);
    const oldSent = await event(EVENT_OUT, 'SENT');
    const oldFailed = await event(EVENT_OUT, 'FAILED');
    const oldPending = await event('1000 days', 'PENDING');
    const oldSending = await event('1000 days', 'SENDING');
    const inside = await event(EVENT_IN, 'SENT');

    const reports = await runOnce();

    expect(reportOf(reports, 'purgeNotifications')?.failure).toBeUndefined();
    const kept = [oldPending, oldSending, inside];
    expect((await eventsLeft([oldPlain, oldSent, oldFailed, ...kept])).sort()).toEqual([...kept].sort());
    const gone = [oldPlain, oldSent, oldFailed];
    expect(await prisma.notification.count({ where: { notification_event_id: { in: gone } } })).toBe(0);
    expect(await prisma.zalo_delivery.count({ where: { notification_event_id: { in: gone } } })).toBe(0);
    expect(await prisma.notification.count({ where: { notification_event_id: { in: kept } } })).toBe(3);
    expect(await prisma.zalo_delivery.count({ where: { notification_event_id: { in: kept } } })).toBe(3);
  });

  it('묶음 크기보다 많은 행도 끝까지 지운다', async () => {
    const keys: string[] = [];
    const messageIds: bigint[] = [];
    const eventIds: bigint[] = [];
    for (let i = 0; i < 7; i += 1) {
      keys.push(await idempotency('-1 hour'));
      messageIds.push(await message('INBOUND', 'DONE', INBOUND_OUT));
      eventIds.push(await event(EVENT_OUT, 'SENT'));
      await clientEvent('/bulk', CLIENT_EVENT_OUT);
    }

    const reports = await runOnce(3);

    // toEqual 은 배열의 undefined 칸을 건너뛰어 길이를 보지 않는다 — null 로 바꿔 단계 수까지 본다.
    expect(reports.map((r) => r.failure ?? null)).toEqual([null, null, null, null, null, null]);
    expect(await idempotencyLeft(keys)).toEqual([]);
    expect(await messagesLeft(messageIds)).toEqual([]);
    expect(await eventsLeft(eventIds)).toEqual([]);
    for (const report of reports.filter((r) => r.step.startsWith('purge'))) expect(report.count).toBeGreaterThanOrEqual(7);
  });

  it('공장 현지 03:00 이상 06:00 미만에만 돌고, 같은 날 두 번째 회차는 돌지 않는다 · 다음 날 다시 돈다', async () => {
    expect(await runner().tick(at(DAY, '02:59:59'), [ids.hanoi])).toBeNull();
    expect(await runner().tick(at(DAY, '06:00:00'), [ids.hanoi])).toBeNull();

    const once = runner();
    expect(await once.tick(at(DAY, '03:00:00'), [ids.hanoi])).not.toBeNull();
    expect(await once.tick(at(DAY, '05:59:00'), [ids.hanoi])).toBeNull();
    expect(await once.tick(at(NEXT_DAY, '03:00:00'), [ids.hanoi])).not.toBeNull();
  });

  it('시간대가 다른 공장 — 먼저 창에 든 공장에서 한 번 돌고, 같은 날 다른 공장의 창에서는 다시 돌지 않는다', async () => {
    const both = runner();
    // 서울 03:00 = 하노이 01:00 — 서울 창에서 돈다.
    expect(await both.tick(at(DAY, '03:00:00', SEOUL), [ids.hanoi, ids.seoul])).not.toBeNull();
    expect(await both.tick(at(DAY, '03:30:00', HANOI), [ids.hanoi, ids.seoul])).toBeNull();
  });

  it('리스를 다른 인스턴스가 쥐면 돌지 않는다', async () => {
    const expired = await idempotency('-1 minute');
    const other = new SyncLease(prisma, `${PREFIX}-lease`);
    const mine = new SyncLease(prisma, `${PREFIX}-lease`);
    expect(await other.acquire()).toBe(true);

    expect(await runner(mine).tick(at(DAY, '03:00:00'), [ids.hanoi])).toBeNull();
    expect(await idempotencyLeft([expired])).toEqual([expired]);

    await other.release();
    expect(await runner(mine).tick(at(DAY, '03:00:00'), [ids.hanoi])).not.toBeNull();
    expect(await idempotencyLeft([expired])).toEqual([]);
    await mine.release();
  });

  it('잠긴 행 — 다른 연결이 잡고 있는 기록은 기다리지 않고 건너뛴다', async () => {
    const lockedKey = await idempotency('-1 minute');
    const freeKey = await idempotency('-1 minute');
    const holder = new PrismaService();
    await holder.$connect();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => { locked = resolve; });
    const holding = holder.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM app.idempotency_record WHERE idempotency_key = ${lockedKey}::uuid FOR UPDATE`;
      locked();
      await gate;
    }, { timeout: 30_000 });

    try {
      await ready;
      const startedAt = Date.now();
      const reports = await runOnce();

      expect(reportOf(reports, 'purgeExpiredIdempotency')?.failure).toBeUndefined();
      expect(await idempotencyLeft([lockedKey, freeKey])).toEqual([lockedKey]);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      release();
      await holding;
      await holder.$disconnect();
    }
  });

  it('잠긴 행 — 고를 때 잠긴 메시지는 건너뛰고, 지우다 잠금에 걸린 단계는 2초 뒤 접고 다음 단계로 간다', async () => {
    const lockedMessage = await message('INBOUND', 'DONE', INBOUND_OUT);
    const freeMessage = await message('INBOUND', 'DONE', INBOUND_OUT);
    const blockedEvent = await event(EVENT_OUT);
    const holder = new PrismaService();
    await holder.$connect();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => { locked = resolve; });
    const holding = holder.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM integration.integration_message WHERE integration_message_id = ${lockedMessage} FOR UPDATE`;
      // 알림 행만 잡는다 — 이벤트는 골라지고, 알림을 지울 때 기다리다 잠금 대기 2초에 걸린다.
      await tx.$queryRaw`SELECT 1 FROM app.notification WHERE notification_event_id = ${blockedEvent} FOR UPDATE`;
      locked();
      await gate;
    }, { timeout: 30_000 });

    try {
      await ready;
      const startedAt = Date.now();
      const reports = await runOnce();

      expect(reportOf(reports, 'purgeNotifications')?.failure).toMatch(/55P03/);
      expect(reportOf(reports, 'purgeInboundMessages')?.failure).toBeUndefined();
      expect(await messagesLeft([lockedMessage, freeMessage])).toEqual([lockedMessage]);
      expect(await eventsLeft([blockedEvent])).toEqual([blockedEvent]);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
    } finally {
      release();
      await holding;
      await holder.$disconnect();
    }
  });
});
