/**
 * 자재 요청의 도착 기한과 긴급(사용자 결정 2026-12-26). 추적 W/O 배포 · 자동 보충 요청이 같은 규칙(`arrivalDeadline`)을 탄다.
 * 피킹 알림은 요청의 도착 기한을 싣고, 긴급이면 새벽에도 Zalo 를 미루지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { workDateAfter } from '../src/core/calendar/issue-work-date';
import { formatEventTime } from '../src/core/notification';
import { ReleaseMaterialRequest } from '../src/logistics/material-readiness/release-material-request';
import { ReplenishmentExecution } from '../src/logistics/replenishment/replenishment-execution';
import { localDate, zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `MRD${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

describe('자재 요청의 도착 기한과 긴급 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let plantId: bigint;
  let mat: Place;
  /** 요청하는 날(공장 현지) — 앞으로의 근무일이라 지금 배포한 W/O 는 제때 배포한 것이다. */
  let day: string;
  const at = (date: string, time: string) => zonedToUtc(date, time, HANOI);
  /** `fx.workOrder` 의 계획 시작 — 현지 10:00. */
  const start = (date: string) => at(date, '10:00:00');

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    plantId = await fx.plant('A', HANOI);
    mat = await fx.warehouse(plantId, 'A-MAT', 'MATERIAL');
    for (const item of ['X', 'Y', 'Z'] as const) await fx.stock(mat, item, 1_000);
    day = workDateAfter(localDate(new Date(), HANOI), 5, 6);
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-ZALO`, user_name: 'Zalo 담당', status_code: 'EMPLOYED', phone_number: '84912345671' } });
    const setting = await prisma.handover_alert_setting.create({
      data: { plant_id: plantId, alert_type_code: 'MATERIAL_PICKING_REQUESTED', is_enabled: true, zalo_enabled: true },
    });
    await prisma.handover_alert_recipient.create({ data: { handover_alert_setting_id: setting.handover_alert_setting_id, app_user_id: user.app_user_id } });
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  /** 이 요청의 피킹 알림 — 본문과 Zalo 를 보낼 시각. */
  async function noticeOf(requestId: bigint) {
    const [picking] = await fx.pickings(requestId);
    const { notification_event_id: id } = await prisma.notification_event.findFirstOrThrow({ where: { aggregate_type_code: 'PICKING_ORDER', aggregate_id: picking.picking_order_id } });
    const delivery = await prisma.zalo_delivery.findFirstOrThrow({ where: { notification_event_id: id } });
    return { data: JSON.stringify(delivery.template_data), sendAt: delivery.next_attempt_at };
  }

  describe('추적 W/O 배포', () => {
    let lineId: bigint;
    let planId: bigint;

    beforeAll(async () => {
      const prod = await fx.warehouse(plantId, 'A-TR');
      lineId = await fx.line('A', 'A-LT', await fx.department('A-DT', [prod.warehouseId]));
      await prisma.operation_policy.create({
        data: { policy_code: 'BACKFLUSH_WAREHOUSE', plant_id: plantId, value_text: `${PREFIX}-A-TR`, effective_from: new Date('2026-01-01') },
      });
      const bom = await prisma.bom.create({
        data: { parent_item_id: fx.ids.fg, bom_code: `${PREFIX}-BOM-TR`, bom_version: 1, status_code: 'CONFIRMED', effective_from: new Date('2026-01-01'), base_qty: 1, base_uom_id: fx.ids.uom },
      });
      await prisma.bom_component.create({ data: { bom_id: bom.bom_id, component_item_id: fx.items.X, required_qty: 2, uom_id: fx.ids.uom, sequence_no: 1 } });
      planId = await fx.plan(plantId, 'A-TR', fx.ids.unit);
      await prisma.production_plan.update({ where: { production_plan_id: planId }, data: { created_automatically: true, bom_id: bom.bom_id } });
    });

    it.each([
      ['생산 전날에 배포하면 계획 시작까지 · 긴급', '09:00:00', -1, (date: string) => start(date)],
      ['계획 시작 뒤에 배포하면 요청한 시각 · 긴급', '15:00:00', 0, (date: string) => at(date, '15:00:00')],
    ])('%s', async (_name, time, offset, expected) => {
      const productionDate = workDateAfter(day, 5, 1);
      const now = at(offset === 0 ? productionDate : day, time);
      const wo = await fx.workOrder({ plantKey: 'A', lineId, operation: 'XYZ', productionDate, planId });
      await prisma.work_order.update({ where: { work_order_id: wo }, data: { order_qty: 10, status_code: 'RELEASED', released_at: now } });

      await app.get(ReleaseMaterialRequest).requestFor(wo, now);

      const made = await prisma.material_issue_request.findFirstOrThrow({ where: { demand_work_order_id: wo } });
      expect(made).toMatchObject({ is_urgent: true, required_at: expected(productionDate) });
      expect((await noticeOf(made.material_issue_request_id)).data).toContain(formatEventTime(expected(productionDate)));
    });
  });

  describe('자동 보충 — 현장 새벽 01:00 에 돈다', () => {
    /** 배포한 W/O 들이 쓰는 생산창고를 새로 만들어 자동 보충을 돌리고 만든 요청을 준다. */
    async function replenish(key: string, workOrders: { productionDate: string; releasedAt?: Date }[], minimum = false) {
      const prod = await fx.warehouse(plantId, `A-${key}`);
      const line = await fx.line('A', `A-L${key}`, await fx.department(`A-D${key}`, [prod.warehouseId]));
      // 배포가 바로 요청하면 자동 보충이 채울 부족이 없다 — 배포 때 요청을 못 만든 W/O 로 둔다.
      const afterRelease = jest.spyOn(app.get(ReleaseMaterialRequest), 'afterRelease').mockResolvedValue();
      for (const { productionDate, releasedAt } of workOrders) {
        const wo = await fx.workOrder({ plantKey: 'A', lineId: await fx.lineBeside(line), operation: 'XYZ', productionDate });
        await fx.release(wo).expect(200);
        if (releasedAt !== undefined) await prisma.work_order.update({ where: { work_order_id: wo }, data: { released_at: releasedAt } });
      }
      afterRelease.mockRestore();
      if (minimum) {
        await prisma.replenishment_item.create({
          data: { warehouse_id: prod.warehouseId, item_id: fx.items.X, reorder_point_qty: 5, target_qty: 50, source_warehouse_id: mat.warehouseId },
        });
      }
      const runId = await app.get(ReplenishmentExecution).run(plantId, prod.warehouseId, day, at(day, '01:00:00'));
      return prisma.material_issue_request.findFirstOrThrow({ where: { replenishment_run_id: runId } });
    }

    it('제때 배포한 W/O 만 묶으면 2근무일 전 0시 · 긴급 아님, Zalo 는 07:00', async () => {
      const made = await replenish('R1', [{ productionDate: workDateAfter(day, 5, 3) }]);
      expect(made).toMatchObject({ is_urgent: false, required_at: at(workDateAfter(day, 5, 1), '00:00:00') });
      const notice = await noticeOf(made.material_issue_request_id);
      expect(notice.data).toContain(formatEventTime(made.required_at as Date));
      expect(notice.sendAt).toEqual(at(day, '07:00:00'));
    });

    it('늦게 배포한 W/O 를 함께 묶으면 가장 이른 기한 · 긴급이고 Zalo 를 미루지 않는다', async () => {
      const before = Date.now();
      const made = await replenish('R2', [
        { productionDate: workDateAfter(day, 5, 2) },
        { productionDate: workDateAfter(day, 5, 1), releasedAt: at(day, '00:30:00') },
      ]);
      expect(made).toMatchObject({ is_urgent: true, required_at: at(day, '00:00:00') });
      const { sendAt } = await noticeOf(made.material_issue_request_id);
      expect(sendAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(sendAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it('최소 재고만 채우는 요청은 기한이 없고 긴급이 아니다', async () => {
      expect(await replenish('R3', [], true)).toMatchObject({ is_urgent: false, required_at: null });
    });
  });

  /** 위 시험들이 만든 지시서 — 긴급 셋(추적 둘 · R2), 긴급 아님 둘(R1 · R3). */
  describe('응답', () => {
    const get = async (path: string, query: Record<string, unknown>, cookie = fx.cookie) =>
      (await request(app.getHttpServer()).get(`/api/logistics/${path}`).query(query).set('Cookie', cookie).expect(200)).body;
    type Order = { pickingOrderId: number; statusCode: string; urgent: boolean; requiredAt: string | null; sourceDocumentId: number };
    const orders = async (query: Record<string, unknown> = {}): Promise<Order[]> =>
      (await get('picking-orders', { warehouseId: Number(mat.warehouseId), size: 100, ...query })).items;
    const newestFirst = (rows: Order[]) => rows.map((row) => row.pickingOrderId).sort((a, b) => b - a);

    it('피킹 목록은 끝나지 않은 긴급 지시서가 맨 앞이다 — 쪽을 나눠도 빠지거나 겹치지 않는다', async () => {
      const all = await orders();
      expect(contractValidator('logistics-01자재창고.json', 'GET /logistics/picking-orders')(await get('picking-orders', { size: 5 }))).toBe(true);
      expect(all.map((row) => row.urgent)).toEqual([true, true, true, false, false]);
      expect(all.map((row) => row.pickingOrderId)).toEqual([...newestFirst(all.slice(0, 3)), ...newestFirst(all.slice(3))]);
      // 가장 나중 지시서(R3)가 긴급이 아니라 PK 역순이면 맨 앞이 된다.
      expect(Math.max(...all.map((row) => row.pickingOrderId))).toBe(all[3].pickingOrderId);
      const paged = [...(await orders({ size: 2, page: 1 })), ...(await orders({ size: 2, page: 2 })), ...(await orders({ size: 2, page: 3 }))];
      expect(paged).toEqual(all);
    });

    it('끝난 긴급 지시서는 앞으로 올리지 않는다', async () => {
      const [first] = await orders();
      await prisma.picking_order.update({ where: { picking_order_id: first.pickingOrderId }, data: { status_code: 'CANCELLED' } });
      const all = await orders();
      expect(all.map((row) => row.urgent && row.statusCode === 'REGISTERED')).toEqual([true, true, false, false, false]);
      expect(all.slice(2).map((row) => row.pickingOrderId)).toEqual(newestFirst(all.slice(2)));
      await prisma.picking_order.update({ where: { picking_order_id: first.pickingOrderId }, data: { status_code: 'REGISTERED' } });
    });

    it('피킹 상세와 출고 요청도 같은 긴급을 싣는다', async () => {
      const all = await orders();
      for (const row of [all[0], all[4]]) {
        expect((await get(`picking-orders/${row.pickingOrderId}`, {})).pickingOrder).toMatchObject({ urgent: row.urgent, requiredAt: row.requiredAt });
        const detail = await get(`material-issue-requests/${row.sourceDocumentId}`, {}, fx.replenishmentCookie);
        expect(detail.materialIssueRequest).toMatchObject({ urgent: row.urgent, requiredAt: row.requiredAt });
      }
    });

    it('자재 준비는 늦게 배포한 W/O 만 긴급이다', async () => {
      // 부서를 만들 때마다 앞 생산창고가 일반 창고로 바뀐다(`fx.department`) — 모두 생산창고로 되돌린다.
      await prisma.warehouse.updateMany({ where: { plant_id: plantId, warehouse_id: { not: mat.warehouseId } }, data: { warehouse_type_code: 'PRODUCTION' } });
      const body = await get('material-readiness/work-orders', { plantId: Number(plantId), productionDateFrom: day, productionDateTo: workDateAfter(day, 5, 5), size: 100 }, fx.replenishmentCookie);
      expect(contractValidator('logistics-01자재창고.json', 'GET /logistics/material-readiness/work-orders')(body)).toBe(true);
      const late = workDateAfter(day, 5, 1);
      expect(body.items.length).toBeGreaterThan(3);
      for (const row of body.items) expect(row).toMatchObject({ urgent: row.productionDate === late });
    });
  });
});
