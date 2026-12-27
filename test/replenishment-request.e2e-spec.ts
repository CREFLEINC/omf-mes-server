/**
 * 창고 보충 직접 요청(피처 004 · omf-all-around#230 · US1 · W-02-12) — 상한·분할·배포·출고, 생산 창고·출고 자재 창고 규칙,
 * 도착 위치.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { untilLockWaits, whileLocked } from './support/lock-wait';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { expectOnceAfterFailure } from './support/resend-after-failure';

const PREFIX = `RRQ${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
function validator(path: string, method: string, status: number): ValidateFunction {
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method}/responses/${status}/content/application~1json/schema`;
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}
const created201 = validator('/logistics/replenishment-requests', 'post', 201);

describe('창고 보충 직접 요청 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let today: string;
  const w: Record<string, Place> = {};
  let flat: bigint; // 나뉘지 않은 생산 창고
  let lonely: bigint; // 생산 창고가 없는 공장의 창고

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1', HANOI);
    fx.ids.p2 = await fx.plant('P2', HANOI);
    fx.ids.p3 = await fx.plant('P3', HANOI);
    today = localDate(new Date(), HANOI);
    for (const key of ['PROD', 'MAT', 'MAT2', 'DEF']) w[key] = await fx.warehouse(fx.ids.p1, key);
    w.OTHER = await fx.warehouse(fx.ids.p2, 'OTHER');
    await prisma.warehouse.update({ where: { warehouse_id: w.DEF.warehouseId }, data: { is_defect: true } });
    // 관리 품목이 아니면 같은 공장의 자재창고(불량 아님)에서 고른다 — DEF 는 불량, OTHER 는 다른 공장이라 후보가 아니다.
    await prisma.warehouse.updateMany({ where: { warehouse_id: { in: [w.MAT, w.MAT2, w.DEF, w.OTHER].map((x) => x.warehouseId) } }, data: { warehouse_type_code: 'MATERIAL' } });
    flat = await fx.undividedWarehouse(fx.ids.p1, 'FLAT');
    lonely = await fx.undividedWarehouse(fx.ids.p3, 'LONELY');
    fx.ids.department = await fx.department('D', [w.PROD.warehouseId, flat]);
    await fx.stock(w.MAT, 'X', 100);
    await fx.stock(w.MAT, 'Y', 200);
    await fx.stock(w.MAT, 'W', 100);
    await fx.stock(w.MAT, 'V', 100);
    await fx.stock(w.MAT2, 'X', 30);
    await fx.stock(w.DEF, 'Z', 10);
    await fx.stock(w.OTHER, 'Z', 10);
    // Y 는 US1-2 가, Z 는 FR-002 가 관리 품목으로 둔다.
    for (const item of ['X', 'V', 'W'] as const) await fx.manage(w.PROD.warehouseId, item, w.MAT.warehouseId);
    await fx.manage(flat, 'W', w.MAT.warehouseId);
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  const reload = (id: number) => prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: id }, include: { material_issue_request_line: { orderBy: { line_no: 'asc' } } } });

  it('US1-1 FR-037 W-02-12 만으로 직접 요청 — W/O 없는 보충 요청이 바로 배포되고 피킹 지시·인계 알림이 생긴다', async () => {
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'X', qty: 100, source: w.MAT.warehouseId }], remarks: '라인 증설' }).expect(201);
    expect(created201(res.body)).toBe(true);
    expect(res.body.skippedLines).toEqual([]);
    expect(res.body.requests).toHaveLength(1);
    const [made] = res.body.requests;
    expect(made).toMatchObject({
      requestTypeCode: 'REPLENISHMENT',
      replenishmentOriginCode: 'DIRECT',
      workOrderId: null,
      workOrderNo: null,
      statusCode: 'REGISTERED',
      sourceWarehouseId: Number(w.MAT.warehouseId),
      destinationWarehouseId: Number(w.PROD.warehouseId),
      issueWorkDate: today,
      replenishmentStatus: 'DISPATCHED',
      receiptSummary: { issuedCount: 0, receivedCount: 0 },
      qtySummary: { requestedQty: 100, issuedQty: 0, closedQty: 0 },
      remarks: '라인 증설',
    });
    const [picking] = await fx.pickings(BigInt(made.materialIssueRequestId));
    expect(picking).toMatchObject({ warehouse_id: w.MAT.warehouseId, status_code: 'REGISTERED', assigned_worker_id: null });
    expect(picking.picking_line.reduce((s, l) => s + l.planned_qty.toNumber(), 0)).toBe(100);
    const events = await prisma.notification_event.count({ where: { event_type_code: 'MATERIAL_PICKING_REQUESTED', aggregate_type_code: 'PICKING_ORDER', aggregate_id: picking.picking_order_id } });
    expect(events).toBe(1);
  });

  it('US1-4 100 출고 확정 → 생산 창고 가용 +100·출고 누계 100·요청 완료', async () => {
    const [row] = await prisma.material_issue_request.findMany({ where: { source_warehouse_id: w.MAT.warehouseId, material_issue_request_line: { some: { item_id: fx.items.X } } } });
    const staging = await fx.systemLocation(w.PROD.warehouseId, 'PUTAWAY_STAGING');
    await fx.pick(row.material_issue_request_id, 100);
    const issued = await fx.issue(row.material_issue_request_id, 100);
    expect(issued.body.goodsIssue).toMatchObject({ statusCode: 'POSTED', destinationTypeCode: 'LOCATION', destinationId: Number(staging) });
    const balance = await prisma.inventory_balance.aggregate({ where: { warehouse_id: w.PROD.warehouseId, item_id: fx.items.X }, _sum: { available_qty: true } });
    expect(balance._sum.available_qty?.toNumber()).toBe(100);
    const after = await reload(Number(row.material_issue_request_id));
    expect(after.status_code).toBe('POSTED');
    expect(after.material_issue_request_line[0].issued_qty.toNumber()).toBe(100);
    const listed = await fx.list({ requestTypeCode: 'REPLENISHMENT', destinationWarehouseId: Number(w.PROD.warehouseId), itemId: Number(fx.items.X) });
    expect(listed[0]).toMatchObject({ replenishmentStatus: 'COMPLETED', receiptSummary: { issuedCount: 1, receivedCount: 0 }, qtySummary: { requestedQty: 100, issuedQty: 100 } });
  });

  it('US1-2 관리 품목이면 출고 자재 창고를 비워도 그 창고 · 관리 품목이 아니어도 받는다 — 쓸 수 있는 양이 가장 많은 자재창고(사용자 결정 2026-12-21)', async () => {
    await prisma.replenishment_item.create({ data: { warehouse_id: w.PROD.warehouseId, item_id: fx.items.Y, reorder_point_qty: 10, target_qty: 50, source_warehouse_id: w.MAT.warehouseId } });
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'Y', qty: 20 }] }).expect(201);
    expect(res.body.requests[0].sourceWarehouseId).toBe(Number(w.MAT.warehouseId));
    // US1-4 뒤 X 는 MAT 0 · MAT2 30. MAT 에 50 을 더하고 30 을 예정으로 잡으면 쓸 수 있는 양은 MAT 20 · MAT2 30 이다.
    await fx.stock(w.MAT, 'X', 50);
    await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'X', qty: 30 }] }).expect(201);
    const source = async (warehouseId: bigint, line: { source?: bigint }) => {
      const made = await fx.create({ productionWarehouseId: warehouseId, lines: [{ item: 'X', qty: 1, ...line }] }).expect(201);
      return made.body.requests[0].sourceWarehouseId;
    };
    // FLAT 은 X 를 관리하지 않는다 — 가용이 더 많은 MAT 가 아니라 쓸 수 있는 양이 더 많은 MAT2 에서.
    expect(await source(flat, {})).toBe(Number(w.MAT2.warehouseId));
    expect(await source(flat, { source: w.MAT.warehouseId })).toBe(Number(w.MAT.warehouseId));
    // 관리 품목은 쓸 수 있는 양이 적어도 정한 창고에서.
    expect(await source(w.PROD.warehouseId, {})).toBe(Number(w.MAT.warehouseId));
    // Z 는 불량 창고와 다른 공장에만 있다 — 고를 자재창고가 없다.
    const none = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'Y', qty: 1 }, { item: 'Z', qty: 5 }] }).expect(400);
    expect(none.body.errors).toEqual([expect.objectContaining({ field: 'lines[1].itemId', code: 'INVALID', message: '어느 자재 창고에도 보낼 수 있는 재고가 없습니다.' })]);
  });

  it('US1-5 같은 출고 자재 창고의 두 줄은 한 요청 — 두 품목이면 수량 합은 null', async () => {
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'Y', qty: 10, source: w.MAT.warehouseId }, { item: 'V', qty: 10, source: w.MAT.warehouseId }] }).expect(201);
    expect(res.body.requests).toHaveLength(1);
    expect(res.body.requests[0]).toMatchObject({ lineCount: 2, qtySummary: null });
  });

  it('US1-6 다른 생산 창고 보충이 예정을 잡으면 쓸 수 있는 양까지만 — 나머지는 부족 · FR-008 나뉘지 않은 창고는 창고 전체로', async () => {
    const other = await fx.create({ productionWarehouseId: flat, lines: [{ item: 'W', qty: 60, source: w.MAT.warehouseId }] }).expect(201);
    expect(other.body.requests[0].destinationLocationId).toBe(Number(await fx.systemLocation(flat, 'WAREHOUSE_WHOLE')));
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'W', qty: 100, source: w.MAT.warehouseId }] }).expect(201);
    const row = await reload(res.body.requests[0].materialIssueRequestId);
    expect(row.material_issue_request_line.map((l) => [l.requested_qty.toNumber(), l.shortage_qty.toNumber()])).toEqual([[40, 60]]);
    expect(row.destination_location_id).toBe(await fx.systemLocation(w.PROD.warehouseId, 'PUTAWAY_STAGING'));
  });

  it('US1-7 쓸 수 있는 양 0 인 줄은 건너뛰고, 모두 0 이면 409 PLANNED_STOCK_CONFLICT(overridable 없음)', async () => {
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'W', qty: 10, source: w.MAT.warehouseId }, { item: 'V', qty: 5, source: w.MAT.warehouseId }] }).expect(201);
    expect(res.body.skippedLines).toEqual([{ itemId: Number(fx.items.W), sourceWarehouseId: Number(w.MAT.warehouseId), requestedQty: 10, freeQty: 0 }]);
    expect(res.body.requests[0].lineCount).toBe(1);
    const none = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'W', qty: 10, source: w.MAT.warehouseId }] }).expect(409);
    expect(none.body.errors[0].code).toBe('PLANNED_STOCK_CONFLICT');
    expect(none.body.plannedStockConflicts).toEqual([expect.objectContaining({ itemId: Number(fx.items.W), freeQty: 0, overridable: false })]);
  });

  it('서로 다른 출고 자재 창고의 줄은 요청 두 장 — 출고 작업일은 공장 오늘', async () => {
    const res = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'V', qty: 5, source: w.MAT.warehouseId }, { item: 'X', qty: 10, source: w.MAT2.warehouseId }] }).expect(201);
    expect(res.body.requests.map((r: { sourceWarehouseId: number; issueWorkDate: string }) => [r.sourceWarehouseId, r.issueWorkDate])).toEqual(
      [w.MAT.warehouseId, w.MAT2.warehouseId].sort((a, b) => Number(a - b)).map((id) => [Number(id), today]),
    );
  });

  it('FR-002 출고 자재 창고 규칙·중복 줄·수량 — 400', async () => {
    await fx.manage(w.PROD.warehouseId, 'Z', w.MAT.warehouseId);
    for (const source of [w.PROD.warehouseId, w.DEF.warehouseId, w.OTHER.warehouseId]) {
      const bad = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'Z', qty: 1, source }] }).expect(400);
      expect(bad.body.errors).toContainEqual(expect.objectContaining({ field: 'lines[0].sourceWarehouseId', code: 'INVALID' }));
    }
    const dup = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'V', qty: 1, source: w.MAT.warehouseId }, { item: 'V', qty: 2, source: w.MAT.warehouseId }] }).expect(400);
    expect(dup.body.errors).toContainEqual(expect.objectContaining({ field: 'lines[1].itemId', code: 'INVALID' }));
  });

  it('US1-8 생산 창고 없는 공장·생산 창고가 아닌 창고는 400 — 생산창고가 아니게 된 창고도 400 이고 이미 나간 요청은 그대로', async () => {
    const none = await fx.create({ productionWarehouseId: lonely, lines: [{ item: 'X', qty: 1, source: w.MAT.warehouseId }] }).expect(400);
    expect(none.body.errors).toContainEqual(expect.objectContaining({ field: 'productionWarehouseId', code: 'INVALID' }));
    await fx.create({ productionWarehouseId: w.MAT.warehouseId, lines: [{ item: 'X', qty: 1, source: w.MAT2.warehouseId }] }).expect(400);

    const before = await prisma.material_issue_request.findMany({ where: { location: { warehouse_id: flat } }, select: { material_issue_request_id: true, status_code: true } });
    await prisma.warehouse.update({ where: { warehouse_id: flat }, data: { warehouse_type_code: 'GENERAL' } });
    await fx.create({ productionWarehouseId: flat, lines: [{ item: 'V', qty: 1, source: w.MAT.warehouseId }] }).expect(400);
    const after = await prisma.material_issue_request.findMany({ where: { location: { warehouse_id: flat } }, select: { material_issue_request_id: true, status_code: true } });
    expect(after).toEqual(before);
    expect(after.every((r) => r.status_code === 'REGISTERED')).toBe(true);
  });

  it('W-02-12 가 없으면 403', async () => {
    await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'V', qty: 1, source: w.MAT.warehouseId }] }, fx.cookie).expect(403);
  });
  it('US1-6 US1-7 출고 예정 조회 includeUnplanned — 예정이 없는 자재 창고도 가용 행(남은 수량), 좁히지 않으면 400', async () => {
    const fresh = await fx.warehouse(fx.ids.p1, 'MAT3');
    await fx.stock(fresh, 'V', 70);
    const planned = (query: object) =>
      request(app.getHttpServer()).get('/api/logistics/material-issue-requests/planned-stock').query({ plantId: Number(fx.ids.p1), ...query }).set('Cookie', fx.replenishmentCookie);
    expect((await planned({ sourceWarehouseId: Number(fresh.warehouseId) }).expect(200)).body.items).toEqual([]);
    const res = await planned({ sourceWarehouseId: Number(fresh.warehouseId), includeUnplanned: true }).expect(200);
    expect(res.body.items).toEqual([
      expect.objectContaining({ sourceWarehouseId: Number(fresh.warehouseId), itemId: Number(fx.items.V), availableQty: 70, plannedQty: 0, freeQty: 70, shortageQty: 0, requests: [] }),
    ]);
    // 품목으로만 좁혀도 된다 — 예정이 있는 쌍(MAT)과 없는 쌍(MAT3)이 함께 나온다.
    const byItem = await planned({ itemId: Number(fx.items.V), includeUnplanned: true }).expect(200);
    expect(byItem.body.items.map((i: { sourceWarehouseId: number }) => i.sourceWarehouseId)).toEqual(expect.arrayContaining([Number(w.MAT.warehouseId), Number(fresh.warehouseId)]));
    const bad = await planned({ includeUnplanned: true }).expect(400);
    expect(bad.body.errors).toContainEqual(expect.objectContaining({ code: 'REQUIRED' }));
  });

  describe('이미 오고 있는 자재를 또 요청할 때 (사용자 결정 2026-12-26)', () => {
    let to: Place;
    let from: Place;
    const ask = (qty: number, confirmed?: number) => fx.create({ productionWarehouseId: to.warehouseId, lines: [{ item: 'Y', qty, source: from.warehouseId, confirmed }] });
    const requestCount = () => prisma.material_issue_request.count({ where: { source_warehouse_id: from.warehouseId } });

    beforeEach(async () => {
      const key = randomUUID().slice(0, 4);
      to = await fx.warehouse(fx.ids.p1, `CP${key}`, 'PRODUCTION');
      from = await fx.warehouse(fx.ids.p1, `CM${key}`, 'MATERIAL');
      await fx.stock(from, 'Y', 100);
    });

    it('본 것보다 많이 오고 있으면 409 와 오는 수량을 주고 만들지 않는다 — 그 수량을 확인하고 다시 보내면 만든다', async () => {
      const id = BigInt((await ask(30, 0).expect(201)).body.requests[0].materialIssueRequestId);
      await fx.pick(id, 10);
      await fx.issue(id, 10);

      const refused = await ask(20, 0).expect(409);
      expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'ALREADY_REQUESTED' })]);
      expect(refused.body.alreadyRequested).toEqual([{ itemId: Number(fx.items.Y), confirmedInProgressQty: 0, inProgressQty: 30, pendingIssueQty: 20, inTransitQty: 10 }]);
      const validate = validator('/logistics/replenishment-requests', 'post', 409);
      expect(validate(refused.body) ? [] : validate.errors).toEqual([]);
      // 안 나간 20 만 보고 이동 중 10 을 놓친 화면도 막는다.
      await ask(20, 20).expect(409);
      expect(await requestCount()).toBe(1);

      await ask(20, 30).expect(201);
      expect(await requestCount()).toBe(2);
    });

    it('두 사람이 동시에 누르면 한 명만 만들고 다른 한 명은 확인을 받는다', async () => {
      const statuses = await whileLocked(
        prisma,
        (tx) => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mir:${from.warehouseId}:${fx.items.Y}`}, 0))::text`,
        async (release) => {
          const running = Promise.all([ask(20, 0).then((r) => r.status), ask(20, 0).then((r) => r.status)]);
          await untilLockWaits(prisma, 2);
          release();
          return running;
        },
      );
      expect(statuses.sort()).toEqual([201, 409]);
      expect(await requestCount()).toBe(1);
    });

    it('칸을 보내지 않는 옛 화면은 확인하지 않는다', async () => {
      await ask(20).expect(201);
      await ask(20).expect(201);
    });
  });

  it('저장이 실패하면 요청이 남지 않고, 같은 키로 다시 보내면 요청 한 장만 생긴다', async () => {
    const shelf = await fx.warehouse(fx.ids.p1, 'MAT5', 'MATERIAL');
    await fx.stock(shelf, 'Y', 100);
    const key = randomUUID();
    const send = () => fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'Y', qty: 30, source: shelf.warehouseId }] }).set('Idempotency-Key', key);

    const done = await expectOnceAfterFailure(prisma, send, 201);

    expect(created201(done.body)).toBe(true);
    expect(done.body.requests).toEqual([expect.objectContaining({ sourceWarehouseId: Number(shelf.warehouseId), lineCount: 1 })]);
    expect(await prisma.material_issue_request.count({ where: { source_warehouse_id: shelf.warehouseId } })).toBe(1);
  });

  it('배정은 열린 피킹 지시가 LOT 에 잡아 두고 아직 집지 않은 양을 빼고 센다 — 두 요청이 한 LOT 을 넘치게 받지 않는다(사용자 결정 2026-12-21)', async () => {
    const shelf = await fx.warehouse(fx.ids.p1, 'MAT4', 'MATERIAL');
    const older = await fx.stock(shelf, 'Y', 100, '2026-09-01T00:00:00Z');
    const newer = await fx.stock(shelf, 'Y', 100, '2026-09-02T00:00:00Z');
    const ask = async (qty: number) => {
      const made = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'Y', qty, source: shelf.warehouseId }] }).expect(201);
      const id = BigInt(made.body.requests[0].materialIssueRequestId);
      const [order] = await fx.pickings(id);
      return { id, lines: [...order.picking_line].sort((x, y) => x.line_no - y.line_no).map((l) => [l.lot_id, l.planned_qty.toNumber()]) };
    };
    const a = await ask(30);
    expect(a.lines).toEqual([[older, 30]]);
    // 집은 30 은 이미 가용에서 빠졌다 — A 의 계획을 한 번 더 빼면 B 가 older 40 · newer 40 을 받는다.
    await fx.pick(a.id, 30);
    expect((await ask(80)).lines).toEqual([[older, 70], [newer, 10]]);
    // B 가 older 70 을 잡았다 — 빼지 않으면 C 도 older 를 받아 늦게 집는 쪽이 재고 부족에 막힌다.
    expect((await ask(20)).lines).toEqual([[newer, 20]]);
  });
});
