/**
 * W/O별 자재 준비(C3a · 사용자 결정 2026-12-21). 생산일이 빠른 W/O 부터 생산 창고 재고 → 재생재 → 이동 중 → 출고 대기로 덮는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { weeklyWorkingDays } from '../src/app/policy/working-days';
import { issueWorkDate } from '../src/core/calendar/issue-work-date';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `MRD${randomUUID().slice(0, 6)}`;
const BASE = '/api/logistics/material-readiness/work-orders';
const DAY_MS = 86_400_000;
const plusDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** 하노이 그날 03:00 — UTC 로는 전날이라 생산일을 공장 현지로 푸는지 본다. */
const hanoiThreeAm = (date: string): Date => new Date(`${plusDays(date, -1)}T20:00:00.000Z`);

interface Line { itemCode: string; requiredQty: number; stockQty: number; inTransitQty: number; pendingIssueQty: number; shortageQty: number; materialWarehouseQty: number; statusCode: string }
interface WorkOrder { workOrderNo: string; productionDate: string; arrivalDueDate: string; dueCode: string; statusCode: string; lines: Line[] }

describe('W/O별 자재 준비 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  const no: Record<string, string> = {};
  const id: Record<string, bigint> = {};
  let code: Record<'X' | 'Y' | 'Z', string>;
  let today: string;
  let days: 5 | 6;
  let d1: string;
  let d2: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    w.PROD = await fx.warehouse(fx.ids.p1, 'PROD');
    w.PROD2 = await fx.warehouse(fx.ids.p1, 'PROD2');
    w.MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    const department = await fx.department('D', [w.PROD.warehouseId, w.PROD2.warehouseId]);
    const items = await prisma.item.findMany({ where: { item_id: { in: Object.values(fx.items) } } });
    const codeOf = (key: 'X' | 'Y' | 'Z' | 'W') => items.find((i) => i.item_id === fx.items[key])?.item_code as string;
    code = { X: codeOf('X'), Y: codeOf('Y'), Z: codeOf('Z') };
    // W 를 X 의 재생재로 — 생산 창고 재생재는 신재 줄을 요청 90% 까지 덮는다.
    await prisma.item.update({ where: { item_id: fx.items.W }, data: { item_code: `${code.X}S` } });
    const plant = await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.ids.p1 } });
    today = localDate(new Date(), plant.timezone_code);
    days = await weeklyWorkingDays(prisma, fx.ids.p1, today);
    d1 = fx.nextWeekday('P1', 2);
    d2 = plusDays(d1, 1);

    // 배포하면 생산 창고(부서의 창고)에서 나가는 요청 줄이 생긴다. 라인을 나눠 W/O 끼리 넘겨받는 양을 만들지 않는다.
    const line = await fx.line('P1', 'L', department);
    const release = async (key: string, operation: string, productionDate: string) => {
      id[key] = await fx.workOrder({ plantKey: 'P1', lineId: await fx.lineBeside(line), operation, productionDate });
      await fx.release(id[key]).expect(200);
      no[key] = (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: id[key] } })).work_order_no;
    };
    await release('A', 'XYZ', d1);
    await release('B', 'XYZ', d2);
    await release('EARLY', 'X20', d1); // 아래에서 생산일을 앞당긴다 — 조회 기간 밖에서도 X 20 을 먼저 가져간다.
    await release('DONE', 'XYZ', d1); // 마감 — 배정하지 않는다.
    await prisma.work_order.update({ where: { work_order_id: id.DONE }, data: { status_code: 'CLOSED' } });
    await moveTo('EARLY', 2);

    await fx.stock(w.PROD, 'X', 30);
    await fx.stock(w.PROD, 'W', 5);
    await fx.stock(w.PROD, 'Y', 4);
    await fx.stock(w.PROD, 'Z', 20);
    const travelling = await fx.stock(w.PROD, 'Y', 6);
    await prisma.inventory_balance.updateMany({ where: { lot_id: travelling }, data: { inventory_status_code: 'IN_TRANSIT' } });
    await fx.stock(w.MAT, 'X', 100);
    await fx.stock(w.MAT, 'Y', 100);
    // 출고 대기 — 보충 요청했으나 아직 안 나간 양. 자재창고 여유는 X 100 − 20 = 80.
    await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'X', qty: 20 }, { item: 'Y', qty: 5 }] }).expect(201);
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  /** 생산일을 오늘에서 `back` 일 앞으로 옮긴다 — 배포는 지난 생산일을 받지 않아 배포한 뒤에 옮긴다. */
  async function moveTo(key: string, back: number): Promise<string> {
    const date = plusDays(today, -back);
    await prisma.work_order.update({ where: { work_order_id: id[key] }, data: { planned_start_at: hanoiThreeAm(date) } });
    return date;
  }

  async function list(query: Record<string, string | number>, status = 200, cookie = fx.replenishmentCookie) {
    const res = await request(app.getHttpServer()).get(BASE).query({ plantId: Number(fx.ids.p1), ...query }).set('Cookie', cookie).expect(status);
    return res.body as { items: WorkOrder[]; page: { total: number }; statusCounts: Record<string, number> };
  }

  const line = (item: 'X' | 'Y' | 'Z', qty: [number, number, number, number, number], statusCode: string, materialWarehouseQty = 0) => ({
    itemCode: code[item], requiredQty: qty[0], stockQty: qty[1], inTransitQty: qty[2], pendingIssueQty: qty[3], shortageQty: qty[4], materialWarehouseQty, statusCode,
  });

  it('생산일이 빠른 W/O 부터 재고 → 재생재 → 이동 중 → 출고 대기 — 기간 밖 W/O 가 먼저 가져가고 마감한 W/O 는 빠진다', async () => {
    const body = await list({ productionDateFrom: d1, productionDateTo: d2 });
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/material-readiness/work-orders');
    expect(validate(body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(body.items.map((wo) => wo.workOrderNo)).toEqual([no.A, no.B]);
    const [a, b] = body.items;
    // X: 재고 30 가운데 20 은 기간 앞 W/O 몫. A 는 재고 10 + 재생재 5 + 출고 대기 5, B 는 남은 출고 대기 15 · 부족 5.
    expect(a).toMatchObject({ productionDate: d1, arrivalDueDate: issueWorkDate(d1, days, 1), dueCode: 'LATER', statusCode: 'INCOMING' });
    expect(a.lines).toEqual([
      expect.objectContaining(line('X', [20, 15, 0, 5, 0], 'INCOMING', 80)),
      expect.objectContaining(line('Y', [10, 4, 6, 0, 0], 'INCOMING', 95)),
      expect.objectContaining(line('Z', [10, 10, 0, 0, 0], 'READY')),
    ]);
    // 모자란 줄이 먼저.
    expect(b).toMatchObject({ productionDate: d2, statusCode: 'SHORT' });
    expect(b.lines).toEqual([
      expect.objectContaining(line('X', [20, 0, 0, 15, 5], 'SHORT', 80)),
      expect.objectContaining(line('Y', [10, 0, 0, 5, 5], 'SHORT', 95)),
      expect.objectContaining(line('Z', [10, 10, 0, 0, 0], 'READY')),
    ]);
    expect(body.statusCounts).toEqual({ SHORT: 1, INCOMING: 1, READY: 0 });
    expect(body.page.total).toBe(2);
  });

  it('도착 기한 — 지났으면 OVERDUE · 오늘이면 TODAY', async () => {
    const early = await list({ productionDateFrom: plusDays(today, -2), productionDateTo: plusDays(today, 20) });
    expect(early.items[0]).toMatchObject({ workOrderNo: no.EARLY, productionDate: plusDays(today, -2), dueCode: 'OVERDUE', statusCode: 'READY' });
    let tomorrow = plusDays(today, 1);
    while (issueWorkDate(tomorrow, days, 1) !== today) tomorrow = plusDays(tomorrow, 1);
    await prisma.work_order.update({ where: { work_order_id: id.EARLY }, data: { planned_start_at: hanoiThreeAm(tomorrow) } });
    try {
      const due = await list({ productionDateFrom: tomorrow, productionDateTo: tomorrow });
      expect(due.items.map((wo) => [wo.workOrderNo, wo.arrivalDueDate, wo.dueCode])).toEqual([[no.EARLY, today, 'TODAY']]);
    } finally {
      await moveTo('EARLY', 2);
    }
  });

  it('거르기 — 상태(개수는 상태 조건 빼고) · W/O 번호 앞부분 · 품목(생산 품목 또는 자재) · 생산 창고', async () => {
    const range = { productionDateFrom: d1, productionDateTo: d2 };
    const short = await list({ ...range, statusCode: 'SHORT' });
    expect(short.items.map((wo) => wo.workOrderNo)).toEqual([no.B]);
    expect(short.statusCounts).toEqual({ SHORT: 1, INCOMING: 1, READY: 0 });
    expect(short.page.total).toBe(1);
    expect((await list({ ...range, workOrderNo: no.B })).items.map((wo) => wo.workOrderNo)).toEqual([no.B]);
    const wide = { productionDateFrom: plusDays(today, -2), productionDateTo: d2 };
    expect((await list({ ...wide, itemId: Number(fx.items.Y) })).items.map((wo) => wo.workOrderNo)).toEqual([no.A, no.B]);
    expect((await list({ ...wide, itemId: Number(fx.ids.fg) })).items.map((wo) => wo.workOrderNo)).toEqual([no.EARLY, no.A, no.B]);
    expect((await list({ ...wide, productionWarehouseId: Number(w.PROD2.warehouseId) })).items).toEqual([]);
    expect((await list({ ...range, size: 1, page: 2 })).items.map((wo) => wo.workOrderNo)).toEqual([no.B]);
  });

  it('생산일 기간이 거꾸로이거나 31일을 넘으면 400 RANGE · 없는 공장 400 · 권한이 없으면 403', async () => {
    const ok = await list({ productionDateFrom: d1, productionDateTo: plusDays(d1, 30) });
    expect(ok.items.length).toBe(2);
    for (const to of [plusDays(d1, 31), plusDays(d1, -1)]) {
      const res = await request(app.getHttpServer()).get(BASE).query({ plantId: Number(fx.ids.p1), productionDateFrom: d1, productionDateTo: to }).set('Cookie', fx.replenishmentCookie).expect(400);
      expect(res.body.errors[0]).toMatchObject({ field: 'productionDateTo', code: 'RANGE' });
    }
    const none = await request(app.getHttpServer()).get(BASE).query({ plantId: 999_999_999, productionDateFrom: d1, productionDateTo: d1 }).set('Cookie', fx.replenishmentCookie).expect(400);
    expect(none.body.errors[0]).toMatchObject({ field: 'plantId', code: 'INVALID' });
    await list({ productionDateFrom: d1, productionDateTo: d1 }, 403, fx.cookie);
  });
});
