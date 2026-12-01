/**
 * 피처 017 이야기 5 — 정해진 날이 지나면 자동 최종 마감(omf-all-around#363). 러너는 직접 만들어 `tick(now)` 로 시각을 움직인다.
 * ⭐ 회차는 이 시험 공장만 본다(`plantIds`) — 같은 DB 의 다른 검사가 남긴 마감 W/O 를 최종 마감하지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkOrderAutoFinalizeRunner } from '../src/production/work-order/work-order-auto-finalize.runner';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number) => `2026-11-27T${String(hour).padStart(2, '0')}:00:00.000Z`;
const HANOI = 'Asia/Ho_Chi_Minh';

describe('피처 017 자동 최종 마감 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let runner: WorkOrderAutoFinalizeRunner;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCA17');
    await fx.setup();
    runner = new WorkOrderAutoFinalizeRunner(true, prisma, { acquire: async () => true, release: async () => undefined }, app.get(WorkOrderFinalizeService));
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 공장 현지 날짜 `day` 의 정오(현지) 시각. */
  const noonOf = (day: string) => new Date(`${day}T05:00:00.000Z`);
  const addDays = (day: string, n: number) => { const at = new Date(`${day}T00:00:00.000Z`); at.setUTCDate(at.getUTCDate() + n); return at.toISOString().slice(0, 10); };
  const tick = (day: string) => runner.tick(noonOf(day), [fx.wip.ids.plant]);
  const finalRow = (id: bigint) => prisma.work_order_final_close.findUnique({ where: { work_order_id: id } });

  /** 마감(POP 마감)된 W/O — 그 현지 마감일을 함께 낸다. 자재 A 를 `issued`(기본 = 실적 100 → 대조 일치) 만큼 출고·투입한다(피처 020). */
  async function closed(issued = 100): Promise<{ workOrderId: bigint; resultId: bigint; day: string; lotId: bigint }> {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    const lot = await fx.issuedLot(workOrderId, issued, AT(0));
    await fx.consume(workOrderId, lot, issued, AT(0)).expect(201);
    const result = await fx.result(workOrderId, slots[0].lot_id, 100, AT(1)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    const row = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    return {
      workOrderId, resultId: BigInt(result.body.productionResultId), day: new Intl.DateTimeFormat('en-CA', { timeZone: HANOI }).format(row.closed_at as Date), lotId: lot.lotId,
    };
  }

  it('Q16·US5-1·SC-005 일수 2(정책 없음 = 2) — 마감일 + 2 에는 안 하고, + 3 에만 자동 최종 마감(AUTO · 한 사람 없음)', async () => {
    const wo = await closed();
    await tick(addDays(wo.day, 2));
    expect(await finalRow(wo.workOrderId)).toBeNull();
    expect(await tick(addDays(wo.day, 3))).toBeGreaterThanOrEqual(1);
    expect(await finalRow(wo.workOrderId)).toMatchObject({ method_code: 'AUTO', finalized_by: null });
  });

  it('Q16·US5-2 공장 일수 0 은 끔 — 날이 지나도 하지 않는다', async () => {
    const wo = await closed();
    const policy = await prisma.operation_policy.create({ data: {
      policy_code: 'WORK_ORDER_AUTO_FINALIZE_DAYS', plant_id: fx.wip.ids.plant, value_numeric: 0, effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
    try {
      await tick(addDays(wo.day, 30));
      expect(await finalRow(wo.workOrderId)).toBeNull();
    } finally {
      await prisma.operation_policy.delete({ where: { operation_policy_id: policy.operation_policy_id } });
    }
  });

  it('Q16·US5-3·FR-023 진행 중 W/O·승인 대기 정정 W/O 는 건드리지 않는다 — 건너뛴 W/O 는 그날 다시 보지 않고 다음 날 다시 본다', async () => {
    const running = await fx.released('x_10', 100, 1);
    const pending = await closed();
    const approval = await prisma.approval_request.create({ data: {
      approval_request_no: `${fx.prefix}-${fx.run}-AP-${fx.wip.next()}`, approval_type_code: 'PRODUCTION_RESULT_CORRECT', target_type_code: 'PRODUCTION_RESULT',
      target_id: pending.resultId, requested_at: new Date(), status_code: 'PENDING', reason: '수량 정정', requested_by: fx.wip.ids.userId,
    } });
    await tick(addDays(pending.day, 5));
    expect(await finalRow(running.workOrderId)).toBeNull();
    expect(await finalRow(pending.workOrderId)).toBeNull();
    await prisma.approval_request.update({ where: { approval_request_id: approval.approval_request_id }, data: { status_code: 'REJECTED', decided_at: new Date() } });
    // 같은 현지 날짜의 다음 회차(1분 뒤)는 이 공장을 돌지 않는다(T038) — 정정이 풀렸어도 그날은 그대로다.
    expect(await runner.tick(new Date(noonOf(addDays(pending.day, 5)).getTime() + 60_000), [fx.wip.ids.plant])).toBe(0);
    expect(await finalRow(pending.workOrderId)).toBeNull();
    await tick(addDays(pending.day, 6));
    expect(await finalRow(pending.workOrderId)).toMatchObject({ method_code: 'AUTO' });
  });

  it('Q14·US5-1·FR-016·SC-001·S5 소모 불일치 W/O 는 건너뛰고(경고 로그) 일치 W/O 만 최종 마감 — 맞추면 다음 날 최종 마감', async () => {
    const matched = await closed();
    const surplus = await closed(120);
    const warn = jest.spyOn((runner as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    try {
      await tick(addDays(surplus.day, 3));
      expect(await finalRow(matched.workOrderId)).toMatchObject({ method_code: 'AUTO' });
      expect(await finalRow(surplus.workOrderId)).toBeNull();
      expect(warn.mock.calls.map(([message]) => message).find((message) => message.includes(`W/O ${String(surplus.workOrderId)}`)))
        .toContain('소모 대조 막힘(CONSUMPTION_MISMATCH)');
    } finally {
      warn.mockRestore();
    }
    await fx.http().post(`/api/production/work-orders/${surplus.workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FIELD_RETURN', lotId: Number(surplus.lotId), qty: 20 }).expect(201);
    await tick(addDays(surplus.day, 4));
    expect(await finalRow(surplus.workOrderId)).toMatchObject({ method_code: 'AUTO' });
  });
});
