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
import { localDate, zonedToUtc } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `MRD${randomUUID().slice(0, 6)}`;
const BASE = '/api/logistics/material-readiness/work-orders';
const ITEMS = '/api/logistics/material-readiness/items';
const DAY_MS = 86_400_000;
const plusDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** 하노이 그날 03:00 — UTC 로는 전날이라 생산일을 공장 현지로 푸는지 본다. */
const hanoiThreeAm = (date: string): Date => new Date(`${plusDays(date, -1)}T20:00:00.000Z`);

interface Line { itemCode: string; requiredQty: number; stockQty: number; inTransitQty: number; pendingIssueQty: number; shortageQty: number; materialWarehouseQty: number; statusCode: string }
interface Usage { workOrderNo: string; arrivalDueDate: string; itemCode: string; requiredQty: number; remainingQty: number }
interface Item extends Line { productionWarehouseId: number; arrivalDueDate: string | null; dueCode: string | null; usages: Usage[] }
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
    // PROD2 에서 나가는 W/O 둘(자재 X 25 · Y 5 씩) — d1 전날과 d2 다음 날. 이동 중 X 30 은 앞 W/O 가 25 를 먼저 가져간다.
    await release('P2W', 'XX', plusDays(d1, -1));
    await release('P2W2', 'XX', plusDays(d2, 1));
    await prisma.material_issue_request.updateMany({ where: { work_order_id: { in: [id.P2W, id.P2W2] } }, data: { source_warehouse_id: w.PROD2.warehouseId } });
    const travelling2 = await fx.stock(w.PROD2, 'X', 30);
    await prisma.inventory_balance.updateMany({ where: { lot_id: travelling2 }, data: { inventory_status_code: 'IN_TRANSIT' } });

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
    expect(a).toMatchObject({ productionDate: d1, arrivalDueDate: issueWorkDate(d1, days, 2), dueCode: 'LATER', statusCode: 'INCOMING' });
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
    // 도착 기한이 오늘인 생산일(오늘이 근무일이면 2근무일 뒤).
    let tomorrow = plusDays(today, 1);
    for (let i = 0; i < 14 && issueWorkDate(tomorrow, days, 2) !== today; i += 1) tomorrow = plusDays(tomorrow, 1);
    if (issueWorkDate(tomorrow, days, 2) !== today) return; // 오늘이 휴일이면 기한이 오늘인 날이 없다.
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
    expect((await list({ ...wide, itemId: Number(fx.items.Y) })).items.map((wo) => wo.workOrderNo)).toEqual([no.P2W, no.A, no.B]);
    expect((await list({ ...wide, itemId: Number(fx.ids.fg) })).items.map((wo) => wo.workOrderNo)).toEqual([no.EARLY, no.P2W, no.A, no.B]);
    expect((await list({ ...wide, productionWarehouseId: Number(w.PROD2.warehouseId) })).items.map((wo) => wo.workOrderNo)).toEqual([no.P2W]);
    expect((await list({ ...range, size: 1, page: 2 })).items.map((wo) => wo.workOrderNo)).toEqual([no.B]);
  });

  it('생산일 기간이 거꾸로이거나 31일을 넘으면 400 RANGE · 없는 공장 400 · 권한이 없으면 403', async () => {
    const ok = await list({ productionDateFrom: d1, productionDateTo: plusDays(d1, 30) });
    expect(ok.items.map((wo) => wo.workOrderNo)).toEqual([no.A, no.B, no.P2W2]);
    for (const to of [plusDays(d1, 31), plusDays(d1, -1)]) {
      const res = await request(app.getHttpServer()).get(BASE).query({ plantId: Number(fx.ids.p1), productionDateFrom: d1, productionDateTo: to }).set('Cookie', fx.replenishmentCookie).expect(400);
      expect(res.body.errors[0]).toMatchObject({ field: 'productionDateTo', code: 'RANGE' });
    }
    const none = await request(app.getHttpServer()).get(BASE).query({ plantId: 999_999_999, productionDateFrom: d1, productionDateTo: d1 }).set('Cookie', fx.replenishmentCookie).expect(400);
    expect(none.body.errors[0]).toMatchObject({ field: 'plantId', code: 'INVALID' });
    await list({ productionDateFrom: d1, productionDateTo: d1 }, 403, fx.cookie);
  });

  describe('자재별(C3b)', () => {
    async function items(query: Record<string, string | number>) {
      const res = await request(app.getHttpServer()).get(ITEMS).query({ plantId: Number(fx.ids.p1), ...query }).set('Cookie', fx.replenishmentCookie).expect(200);
      return res.body as { items: Item[]; page: { total: number }; statusCounts: Record<string, number> };
    }
    const range = () => ({ productionDateFrom: d1, productionDateTo: d2 });

    it('W/O 별 계산을 생산 창고 · 자재마다 더한다 — 도착 기한은 재고로 다 덮이지 않은 W/O 가운데 가장 이른 것, 쓰임은 생산일 순', async () => {
      const body = await items(range());
      const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/material-readiness/items');
      expect(validate(body)).toBe(true);
      expect(validate.errors ?? []).toEqual([]);
      const aDue = issueWorkDate(d1, days, 2);
      const bDue = issueWorkDate(d2, days, 2);
      // A 는 부족이 없지만 출고 대기 · 이동 중이라 기한을 낸다.
      expect(body.items).toEqual([
        expect.objectContaining({ ...line('X', [40, 15, 0, 20, 5], 'SHORT', 80), arrivalDueDate: aDue, dueCode: 'LATER' }),
        expect.objectContaining({ ...line('Y', [20, 4, 6, 5, 5], 'SHORT', 95), arrivalDueDate: aDue, dueCode: 'LATER' }),
        expect.objectContaining({ ...line('Z', [20, 20, 0, 0, 0], 'READY'), arrivalDueDate: null, dueCode: null }),
      ]);
      const fg = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.ids.fg } });
      expect(body.items[0].usages).toEqual([
        expect.objectContaining({ workOrderNo: no.A, arrivalDueDate: aDue, itemCode: fg.item_code, requiredQty: 20, remainingQty: 0 }),
        expect.objectContaining({ workOrderNo: no.B, arrivalDueDate: bDue, itemCode: fg.item_code, requiredQty: 20, remainingQty: 5 }),
      ]);
      expect(body.statusCounts).toEqual({ SHORT: 2, INCOMING: 0, READY: 1 });
      expect(body.page.total).toBe(3);
    });

    it('기한이 지난 W/O 가 재고로 다 덮였으면 도착 기한은 그다음 덮이지 않은 W/O 의 것이다', async () => {
      const body = await items({ productionDateFrom: plusDays(today, -2), productionDateTo: d2, productionWarehouseId: Number(w.PROD.warehouseId) });
      expect(body.items[0]).toMatchObject({ itemCode: code.X, requiredQty: 60, shortageQty: 5, arrivalDueDate: issueWorkDate(d1, days, 2) });
      expect(body.items[0].usages.map((u) => u.workOrderNo)).toEqual([no.EARLY, no.A, no.B]);
    });

    it('생산 창고가 다르면 다른 줄 — 덮이지 않은 W/O 가 여럿이면 가장 이른 기한, 모자란 줄은 이른 기한 순 · 같은 W/O 의 같은 자재 줄은 쓰임 하나', async () => {
      const d0 = plusDays(d1, -1);
      const d3 = plusDays(d2, 1);
      const due = (date: string) => issueWorkDate(date, days, 2);
      const body = await items({ productionDateFrom: d0, productionDateTo: d3 });
      expect(body.items.map((i) => [i.itemCode, i.productionWarehouseId, i.arrivalDueDate])).toEqual([
        [code.X, Number(w.PROD2.warehouseId), due(d0)],
        [code.Y, Number(w.PROD2.warehouseId), due(d0)],
        [code.X, Number(w.PROD.warehouseId), due(d1)],
        [code.Y, Number(w.PROD.warehouseId), due(d1)],
        [code.Z, Number(w.PROD.warehouseId), null],
      ]);
      const x2 = body.items[0];
      expect(x2).toMatchObject(line('X', [50, 0, 30, 0, 20], 'SHORT', 80));
      expect(x2.usages.map((u) => [u.workOrderNo, u.requiredQty, u.remainingQty])).toEqual([[no.P2W, 25, 0], [no.P2W2, 25, 20]]);
      expect(body.items[1]).toMatchObject(line('Y', [10, 0, 0, 0, 10], 'SHORT', 95));
      expect(body.statusCounts).toEqual({ SHORT: 4, INCOMING: 0, READY: 1 });
    });

    it('도착 기한이 지났으면 OVERDUE — 부족 없이 이동 중인 자재도', async () => {
      const yesterday = await moveTo('P2W', 1);
      try {
        const body = await items({ productionDateFrom: yesterday, productionDateTo: yesterday });
        expect(body.items.map((i) => [i.itemCode, i.statusCode, i.dueCode])).toEqual([[code.Y, 'SHORT', 'OVERDUE'], [code.X, 'INCOMING', 'OVERDUE']]);
      } finally {
        await prisma.work_order.update({ where: { work_order_id: id.P2W }, data: { planned_start_at: hanoiThreeAm(plusDays(d1, -1)) } });
      }
    });

    it('거르기 — 자재 · 생산 품목 · W/O 번호 · 상태(개수는 상태 조건 빼고) · 쪽', async () => {
      expect((await items({ ...range(), itemId: Number(fx.items.Y) })).items.map((i) => i.itemCode)).toEqual([code.Y]);
      expect((await items({ ...range(), itemId: Number(fx.ids.fg) })).items.map((i) => i.itemCode)).toEqual([code.X, code.Y, code.Z]);
      const aDue = issueWorkDate(d1, days, 2);
      const onlyA = await items({ ...range(), workOrderNo: no.A });
      expect(onlyA.items.map((i) => [i.itemCode, i.statusCode, i.arrivalDueDate])).toEqual([[code.X, 'INCOMING', aDue], [code.Y, 'INCOMING', aDue], [code.Z, 'READY', null]]);
      const ready = await items({ ...range(), statusCode: 'READY' });
      expect(ready.items.map((i) => i.itemCode)).toEqual([code.Z]);
      expect(ready.statusCounts).toEqual({ SHORT: 2, INCOMING: 0, READY: 1 });
      expect((await items({ ...range(), size: 1, page: 2 })).items.map((i) => i.itemCode)).toEqual([code.Y]);
      expect((await items({ ...range(), productionWarehouseId: Number(w.PROD2.warehouseId) })).items).toEqual([]);
    });

    it('기간 400 RANGE · 권한 403', async () => {
      const res = await request(app.getHttpServer()).get(ITEMS).query({ plantId: Number(fx.ids.p1), productionDateFrom: d1, productionDateTo: plusDays(d1, 31) }).set('Cookie', fx.replenishmentCookie).expect(400);
      expect(res.body.errors[0]).toMatchObject({ field: 'productionDateTo', code: 'RANGE' });
      await request(app.getHttpServer()).get(ITEMS).query({ plantId: Number(fx.ids.p1), productionDateFrom: d1, productionDateTo: d1 }).set('Cookie', fx.cookie).expect(403);
    });
  });

  describe('준비 화면에서 보충 요청(C4)', () => {
    const REQUESTS = '/api/logistics/material-readiness/requests';
    type ReqLine = { productionWarehouseId: bigint; itemId: bigint; requestedQty: number; workOrderId?: bigint; carryUnitCount?: number };
    function post(lines: ReqLine[], status: number, cookie = fx.replenishmentCookie) {
      return request(app.getHttpServer())
        .post(REQUESTS)
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({
          plantId: Number(fx.ids.p1),
          productionDateFrom: plusDays(d1, -1),
          productionDateTo: plusDays(d2, 1),
          lines: lines.map((l) => ({
            productionWarehouseId: Number(l.productionWarehouseId), itemId: Number(l.itemId), requestedQty: l.requestedQty,
            carryUnitCount: l.carryUnitCount ?? null, workOrderId: l.workOrderId === undefined ? null : Number(l.workOrderId),
          })),
        })
        .expect(status);
    }
    const madeOf = (no: string) =>
      prisma.material_issue_request.findUniqueOrThrow({ where: { issue_request_no: no }, include: { material_issue_request_line: { include: { demand: { orderBy: { work_order_id: 'asc' } } } }, location: { select: { warehouse_id: true } } } });
    const midnight = async (date: string) => zonedToUtc(date, '00:00:00', (await prisma.plant.findUniqueOrThrow({ where: { plant_id: fx.ids.p1 } })).timezone_code);

    const askedFor = (made: Awaited<ReturnType<typeof madeOf>>) => made.material_issue_request_line.map((l) => l.demand.map((d) => d.work_order_id));

    it('W/O 를 지정해도 배정은 생산일 순 — 지정한 W/O 는 필요 시각과 비고 · 줄의 W/O 에만', async () => {
      // PROD2 의 Y: 앞 W/O(P2W) 5 · 뒤 W/O(P2W2) 5 가 모자라다. 뒤 W/O 를 지정해 5 를 요청한다.
      const res = await post([{ productionWarehouseId: w.PROD2.warehouseId, itemId: fx.items.Y, requestedQty: 5, workOrderId: id.P2W2 }], 201);
      const validate = contractValidator('logistics-01자재창고.json', 'POST /logistics/material-readiness/requests', 201);
      expect(validate(res.body)).toBe(true);
      expect(res.body.requestedItemCount).toBe(1);
      const made = await madeOf(res.body.issueRequestNos[0]);
      expect(made).toMatchObject({ request_type_code: 'REPLENISHMENT', source_warehouse_id: w.MAT.warehouseId, remarks: `자재 준비 — W/O ${no.P2W2}` });
      expect(made.location?.warehouse_id).toBe(w.PROD2.warehouseId);
      expect(made.required_at).toEqual(await midnight(issueWorkDate(plusDays(d2, 1), days, 2)));
      expect(made.material_issue_request_line.map((l) => l.requested_qty.toNumber())).toEqual([5]);
      // 앞 W/O(P2W)도 Y 가 모자라지만 고른 W/O 만 남긴다.
      expect(askedFor(made)).toEqual([[id.P2W2]]);
      const after = await request(app.getHttpServer()).get(BASE)
        .query({ plantId: Number(fx.ids.p1), productionDateFrom: plusDays(d1, -1), productionDateTo: plusDays(d2, 1), productionWarehouseId: Number(w.PROD2.warehouseId) })
        .set('Cookie', fx.replenishmentCookie).expect(200);
      const yOf = (wo: string) => (after.body.items as WorkOrder[]).find((x) => x.workOrderNo === wo)?.lines.find((l) => l.itemCode === code.Y);
      expect(yOf(no.P2W)).toMatchObject({ pendingIssueQty: 5, shortageQty: 0, statusCode: 'INCOMING' });
      expect(yOf(no.P2W2)).toMatchObject({ pendingIssueQty: 0, shortageQty: 5, statusCode: 'SHORT' });
    });

    it('같은 생산 창고 · 출고 자재 창고 · 자재는 한 줄로 더하고, 필요 시각은 가장 이른 도착 기한', async () => {
      const res = await post([
        { productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.X, requestedQty: 3 },
        { productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.X, requestedQty: 2, workOrderId: id.B },
      ], 201);
      expect(res.body).toMatchObject({ requestedItemCount: 1 });
      expect(res.body.issueRequestNos).toHaveLength(1);
      const made = await madeOf(res.body.issueRequestNos[0]);
      expect(made.material_issue_request_line.map((l) => l.requested_qty.toNumber())).toEqual([5]);
      // 지정 없는 줄은 기간 안 X 를 쓰는 W/O 가운데 가장 이른 도착 기한(A) — B 보다 이르다.
      expect(made.required_at).toEqual(await midnight(issueWorkDate(d1, days, 2)));
      expect(made.remarks).toBe(`자재 준비 — W/O ${no.B}`);
      expect(askedFor(made)).toEqual([[id.B]]);
    });

    it('W/O 를 고르지 않은 줄은 조회 기간에 그 자재가 모자란 W/O — 재고 · 이동 중으로 덮인 W/O 는 빠진다', async () => {
      // PROD2 의 X: 이동 중 30 이 앞 W/O(P2W) 25 를 덮고 뒤 W/O(P2W2) 는 20 이 모자라다.
      const res = await post([{ productionWarehouseId: w.PROD2.warehouseId, itemId: fx.items.X, requestedQty: 1 }], 201);
      expect(askedFor(await madeOf(res.body.issueRequestNos[0]))).toEqual([[id.P2W2]]);
    });

    it('줄 검사 — 생산 창고 · 운반 단위 · 같은 줄 · 받을 것이 없는 W/O · 보낼 재고 없음을 모아 400', async () => {
      const res = await post([
        { productionWarehouseId: w.MAT.warehouseId, itemId: fx.items.Y, requestedQty: 1 },
        { productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.Y, requestedQty: 1, carryUnitCount: 2 },
        { productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.Y, requestedQty: 1, workOrderId: id.A },
        { productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.Y, requestedQty: 1, workOrderId: id.A },
        { productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.Y, requestedQty: 1, workOrderId: id.DONE },
        { productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.Z, requestedQty: 1 },
      ], 400);
      expect(res.body.errors.map((e: { field: string; code: string }) => [e.field, e.code])).toEqual([
        ['lines[0].productionWarehouseId', 'INVALID'],
        ['lines[1].carryUnitCount', 'INVALID'],
        ['lines[3].itemId', 'INVALID'],
        ['lines[4].workOrderId', 'INVALID'],
        ['lines[5].itemId', 'INVALID'],
      ]);
    });

    it('저장이 실패하면 요청이 남지 않고, 같은 키로 다시 보내면 요청 한 장만 생긴다', async () => {
      await fx.stock(w.MAT, 'Y', 10);
      const key = randomUUID();
      const send = () => request(app.getHttpServer()).post(REQUESTS).set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', key)
        .send({ plantId: Number(fx.ids.p1), productionDateFrom: d1, productionDateTo: d2, lines: [{ productionWarehouseId: Number(w.PROD.warehouseId), itemId: Number(fx.items.Y), requestedQty: 2, carryUnitCount: null, workOrderId: null }] });

      const done = await expectOnceAfterFailure(prisma, send, 201);

      expect(done.body).toEqual({ issueRequestNos: [expect.any(String)], requestedItemCount: 1 });
      expect((await madeOf(done.body.issueRequestNos[0])).material_issue_request_line.map((l) => l.requested_qty.toNumber())).toEqual([2]);
    });

    it('쓸 수 있는 양이 모두 0 이면 409 · 기간 400 · 권한 403', async () => {
      await fx.manage(w.PROD.warehouseId, 'Z', w.MAT.warehouseId);
      const none = await post([{ productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.Z, requestedQty: 1 }], 409);
      expect(none.body.errors[0].code).toBe('PLANNED_STOCK_CONFLICT');
      const range = await request(app.getHttpServer()).post(REQUESTS).set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
        .send({ plantId: Number(fx.ids.p1), productionDateFrom: d1, productionDateTo: plusDays(d1, 31), lines: [{ productionWarehouseId: Number(w.PROD.warehouseId), itemId: Number(fx.items.Y), requestedQty: 1, carryUnitCount: null, workOrderId: null }] })
        .expect(400);
      expect(range.body.errors[0]).toMatchObject({ field: 'productionDateTo', code: 'RANGE' });
      await post([{ productionWarehouseId: w.PROD.warehouseId, itemId: fx.items.Y, requestedQty: 1 }], 403, fx.cookie);
    });
  });
});
