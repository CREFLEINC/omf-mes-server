/**
 * W/O 배포 → 생산 창고별 대기 출고 요청(피처 003 · omf-all-around#66 · US1·US2·US7).
 *
 * 시나리오마다 생산 창고·부서·라인을 새로 만든다 — 출고 예정 재고는 (창고, 품목)에 쌓이므로 시나리오끼리 섞이면
 * 앞 시험의 예정이 뒤 시험의 상한을 바꾼다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { issueWorkDate } from '../src/core/calendar/issue-work-date';
import { completionPreview } from '../src/logistics/picking/whole-lot/completion-preview';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { ITEMS, ItemKey, MaterialIssueFixture, OPERATIONS } from './support/material-issue-fixture';

const PREFIX = `MIW${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

describe('배포 → 대기 출고 요청 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  let scenarioSeq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1', HANOI);
    fx.ids.p2 = await fx.plant('P2', 'Asia/Seoul');
    fx.ids.p4 = await fx.plant('P4', HANOI);
    await prisma.operation_policy.create({
      data: { policy_code: 'WEEKLY_WORKING_DAYS', plant_id: fx.ids.p2, value_numeric: 6, effective_from: new Date('2026-01-01T00:00:00Z') },
    });
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  /** 공장에 생산 창고 `codes` 를 만들고 재고를 넣은 뒤 그 창고들을 그 공장의 생산창고로 두고 라인을 낸다. */
  async function scenario(
    plantKey: string,
    stocks: Record<string, [ItemKey, number, string?][]>,
  ): Promise<{ lineId: bigint; warehouses: Record<string, bigint> }> {
    const code = `S${++scenarioSeq}`;
    const plantId = fx.ids[plantKey.toLowerCase()];
    const warehouses: Record<string, bigint> = {};
    for (const [key, rows] of Object.entries(stocks)) {
      const at = await fx.warehouse(plantId, `${code}-${key}`);
      warehouses[key] = at.warehouseId;
      for (const [item, qty, created] of rows) await fx.stock(at, item, qty, created);
    }
    const department = await fx.department(`${code}-D`, Object.values(warehouses));
    return { lineId: await fx.line(plantKey, `${code}-L`, department), warehouses };
  }

  const qtys = (lines: { item_id: bigint; requested_qty: { toNumber(): number }; shortage_qty: { toNumber(): number } }[]) =>
    lines.map((line) => [itemKey(line.item_id), line.requested_qty.toNumber(), line.shortage_qty.toNumber()]);
  const itemKey = (id: bigint) => ITEMS.find((key) => fx.items[key] === id);

  it('US1-1 US7-2 US2-1 US2-3 US1-4 주 5일·설정 없는 공장, 월요일 생산 → 대기 1장 · 출고 작업일 전주 금 · 피킹 없음', async () => {
    const { lineId, warehouses } = await scenario('P1', { A: [['X', 100], ['Y', 50], ['Z', 60]] });
    const monday = fx.nextWeekday('P1', 1);
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: monday });

    const response = await fx.release(workOrderId).expect(200);

    const [only, ...rest] = await fx.requests(workOrderId);
    expect(rest).toEqual([]);
    const friday = issueWorkDate(monday, 5);
    expect(new Date(`${friday}T00:00:00Z`).getUTCDay()).toBe(5);
    expect(only).toMatchObject({ status_code: 'WAITING', source_warehouse_id: warehouses.A, released_at: null });
    expect(only.issue_work_date?.toISOString().slice(0, 10)).toBe(friday);
    expect(only.destination_location_id).toBeNull();
    expect(qtys(only.material_issue_request_line)).toEqual([['X', 20, 0], ['Y', 10, 0], ['Z', 10, 0]]);
    // US1-4 — 대기 요청은 피킹 지시가 없다: 모바일 피킹 목록·대기 작업 수·T2 는 모두 피킹 지시를 센다.
    expect(await fx.pickings(only.material_issue_request_id)).toEqual([]);
    expect(response.body.materialIssueRequests).toEqual([
      { materialIssueRequestId: Number(only.material_issue_request_id), issueRequestNo: only.issue_request_no, sourceWarehouseId: Number(warehouses.A), statusCode: 'WAITING', issueWorkDate: friday },
    ]);
    expect(response.body.materialReadiness).toMatchObject({ toReplenish: [], unavailable: [], semiFinishedPending: [], readyByDate: issueWorkDate(monday, 5, 2) });
  });

  it('US1-5 출고 요청 응답에 출고 작업일·출발 창고·상태가 실리고 도착 위치가 비어 있다', async () => {
    const { lineId, warehouses } = await scenario('P1', { A: [['X', 100]] });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X20', productionDate: fx.nextWeekday('P1', 3) });
    await fx.release(workOrderId).expect(200);
    const [row] = await fx.requests(workOrderId);

    const detail = await request(app.getHttpServer())
      .get(`/api/logistics/material-issue-requests/${row.material_issue_request_id}`)
      .set('Cookie', fx.cookie)
      .expect(200);
    expect(detail.body.materialIssueRequest).toMatchObject({
      statusCode: 'WAITING',
      sourceWarehouseId: Number(warehouses.A),
      issueWorkDate: row.issue_work_date?.toISOString().slice(0, 10),
      destinationLocationId: null,
      releasedAt: null,
      closedAt: null,
    });
    expect(detail.body.lines[0]).toMatchObject({ requestedQty: 20, shortageQty: 0, issuedQty: 0 });
  });

  it('US1-2 US7-8 주 6일 공장(시간대 다름)의 월요일 생산 → 전주 토, 설정을 바꿔도 만든 요청의 날짜는 그대로', async () => {
    const { lineId } = await scenario('P2', { A: [['X', 100]] });
    const monday = fx.nextWeekday('P2', 1);
    const workOrderId = await fx.workOrder({ plantKey: 'P2', lineId, operation: 'X20', productionDate: monday });
    await fx.release(workOrderId).expect(200);
    const [row] = await fx.requests(workOrderId);
    const saturday = issueWorkDate(monday, 6);
    expect(new Date(`${saturday}T00:00:00Z`).getUTCDay()).toBe(6);
    expect(row.issue_work_date?.toISOString().slice(0, 10)).toBe(saturday);

    await prisma.operation_policy.updateMany({ where: { plant_id: fx.ids.p2 }, data: { value_numeric: 5 } });
    const [after] = await fx.requests(workOrderId);
    expect(after.issue_work_date?.toISOString().slice(0, 10)).toBe(saturday);
    await prisma.operation_policy.updateMany({ where: { plant_id: fx.ids.p2 }, data: { value_numeric: 6 } });
  });

  it('US1-3 출고 작업일이 이미 지났으면 같은 트랜잭션에서 배포 — 피킹 지시·T2', async () => {
    const { lineId, warehouses } = await scenario('P1', { A: [['X', 100]] });
    const today = localDate(new Date(), HANOI);
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X20', productionDate: today });
    const response = await fx.release(workOrderId).expect(200);

    const [row] = await fx.requests(workOrderId);
    expect(row.status_code).toBe('REGISTERED');
    expect(row.released_at).not.toBeNull();
    expect(response.body.materialIssueRequests[0].statusCode).toBe('REGISTERED');
    const pickings = await fx.pickings(row.material_issue_request_id);
    expect(pickings).toHaveLength(1);
    expect(pickings[0]).toMatchObject({ warehouse_id: warehouses.A, status_code: 'REGISTERED' });
    // 피처 021 — 생산 창고 W/O 출고는 통째 지시서 머리만 낸다(품목 단위 피킹 1단계 ③). 집을 재고가 있어 T2 를 알린다.
    expect([pickings[0].whole_lot, pickings[0].picking_line]).toEqual([true, []]);
    const events = await prisma.notification_event.count({
      where: { aggregate_type_code: 'PICKING_ORDER', aggregate_id: pickings[0].picking_order_id },
    });
    expect(events).toBe(1);
  });

  it('계획 시작 시각이 없는 W/O 는 생산일을 공장 오늘로 보고 바로 배포한다(총괄 확인 2026-11-03)', async () => {
    const { lineId } = await scenario('P1', { A: [['X', 100]] });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X20', productionDate: fx.nextWeekday('P1', 1) });
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { planned_start_at: null } });

    await fx.release(workOrderId).expect(200);

    const [row] = await fx.requests(workOrderId);
    const today = localDate(new Date(), HANOI);
    expect(row.status_code).toBe('REGISTERED');
    expect(row.issue_work_date?.toISOString().slice(0, 10)).toBe(issueWorkDate(today, 5));
    expect(await fx.pickings(row.material_issue_request_id)).toHaveLength(1);
  });

  it('US2-2 US2-3 SC-007 창고 A·B 에 자재가 갈리면 창고별 요청 — 입고지·출고 작업일 같음, 자재는 정확히 한 번', async () => {
    const { lineId, warehouses } = await scenario('P1', { A: [['X', 100], ['Y', 50]], B: [['Z', 60]] });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: fx.nextWeekday('P1', 2) });
    await fx.release(workOrderId).expect(200);

    const rows = await fx.requests(workOrderId);
    expect(rows.map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([
      [warehouses.A, [['X', 20, 0], ['Y', 10, 0]]],
      [warehouses.B, [['Z', 10, 0]]],
    ]);
    expect(new Set(rows.map((r) => String(r.destination_location_id))).size).toBe(1);
    expect(new Set(rows.map((r) => r.issue_work_date?.toISOString())).size).toBe(1);
    await expectEachMaterialOnce(workOrderId, 'XYZ');
  });

  it('US2-4 두 창고 모두 재고 → 쓸 수 있는 양이 큰 창고(A 30 · B 80 → B)에 전량', async () => {
    const { lineId, warehouses } = await scenario('P1', { A: [['X', 30]], B: [['X', 80]] });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X50', productionDate: fx.nextWeekday('P1', 2) });
    await fx.release(workOrderId).expect(200);
    const rows = await fx.requests(workOrderId);
    expect(rows.map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([[warehouses.B, [['X', 50, 0]]]]);
  });

  it('US2-10 쓸 수 있는 양이 같으면 가장 오래된 LOT 이 있는 창고', async () => {
    const { lineId, warehouses } = await scenario('P1', {
      A: [['X', 50, '2026-10-20T00:00:00Z']],
      B: [['X', 50, '2026-10-02T00:00:00Z']],
    });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X20', productionDate: fx.nextWeekday('P1', 2) });
    await fx.release(workOrderId).expect(200);
    const [row] = await fx.requests(workOrderId);
    expect(row.source_warehouse_id).toBe(warehouses.B);
  });

  it('US2-11 가용은 있으나 예정이 다 잡은 창고 → 그래도 그 창고에 소요 전량 · 부족 0(사용자 결정 2026-12-09)', async () => {
    const { lineId, warehouses } = await scenario('P1', { A: [['X', 50]] });
    const first = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X50', productionDate: fx.nextWeekday('P1', 2) });
    await fx.release(first).expect(200);
    const second = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X20', productionDate: fx.nextWeekday('P1', 3) });
    await fx.release(second).expect(200);
    const [row] = await fx.requests(second);
    expect(row.source_warehouse_id).toBe(warehouses.A);
    expect(qtys(row.material_issue_request_line)).toEqual([['X', 20, 0]]);
  });

  it('US2-9 SC-007 어느 창고에도 재고 없는 자재도 줄을 만든다 — 짝이 없으면 코드순 첫 생산 창고 · 부족 행 없음', async () => {
    const { lineId, warehouses } = await scenario('P1', { A: [['X', 100]], B: [] });
    // V 는 B 에 있었으나 보류돼 집을 수 없다 — 재고가 없는 것과 같다.
    const vLot = await fx.stock({ warehouseId: warehouses.B, locationId: (await prisma.location.findFirstOrThrow({ where: { warehouse_id: warehouses.B } })).location_id }, 'V', 40);
    await prisma.lot_hold.create({ data: { lot_id: vLot, reason_code: 'OTHER', status_code: 'HELD', held_at: new Date(), held_by: fx.ids.user } });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'WVX', productionDate: fx.nextWeekday('P1', 2) });

    const response = await fx.release(workOrderId).expect(200);

    const rows = await fx.requests(workOrderId);
    expect(rows.map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([[warehouses.A, [['W', 20, 0], ['V', 10, 0], ['X', 30, 0]]]]);
    // 자재창고가 없는 공장 — W·V 는 채울 곳이 없다.
    expect(response.body.materialReadiness.toReplenish).toEqual([]);
    expect(response.body.materialReadiness.unavailable.map((r: { itemId: number; qty: number }) => [r.itemId, r.qty])).toEqual([[Number(fx.items.V), 10], [Number(fx.items.W), 20]]);
    await expectEachMaterialOnce(workOrderId, 'WVX');
    await prisma.lot_hold.deleteMany({ where: { lot_id: vLot } });
  });

  it('생산 창고에 없는 자재는 가장 많이 가진 자재 창고의 짝 생산 창고에서 나간다 — 자재 창고에도 없으면 위치 지정의 짝', async () => {
    const { lineId, warehouses } = await scenario('P4', { A: [['X', 100]], B: [] });
    const small = await fx.warehouse(fx.ids.p4, `M${scenarioSeq}-1`, 'MATERIAL');
    const large = await fx.warehouse(fx.ids.p4, `M${scenarioSeq}-2`, 'MATERIAL');
    const assigned = await fx.warehouse(fx.ids.p4, `M${scenarioSeq}-3`, 'MATERIAL');
    await fx.stock(small, 'W', 5);
    await fx.stock(large, 'W', 50);
    await prisma.location_item.create({ data: { location_id: assigned.locationId, item_id: fx.items.V } });
    await prisma.warehouse.update({ where: { warehouse_id: warehouses.A }, data: { replenish_source_warehouse_id: small.warehouseId } });
    await prisma.warehouse.update({ where: { warehouse_id: warehouses.B }, data: { replenish_source_warehouse_id: large.warehouseId } });
    const productionDate = fx.nextWeekday('P4', 2);
    const workOrderId = await fx.workOrder({ plantKey: 'P4', lineId, operation: 'WVX', productionDate });
    const released = await fx.release(workOrderId).expect(200);
    // W 는 자재 창고에서 채울 수 있고 V 는 어디에도 없다. 채울 날 = 생산일 D-2 근무일.
    const pick = (rows: { itemId: number; qty: number }[]) => rows.map((r) => [r.itemId, r.qty]);
    expect(pick(released.body.materialReadiness.toReplenish)).toEqual([[Number(fx.items.W), 20]]);
    expect(pick(released.body.materialReadiness.unavailable)).toEqual([[Number(fx.items.V), 10]]);
    const readyByDate = issueWorkDate(productionDate, 5, 2);
    expect(released.body.materialReadiness).toMatchObject({ readyByDate, readyByPassed: readyByDate < localDate(new Date(), HANOI) });
    let rows = await fx.requests(workOrderId);
    // W: 자재 창고 중 큰 쪽(large)의 짝 B. V: 어디에도 없고 지정 위치의 창고(assigned)는 짝이 없다 → 코드순 첫 A.
    expect(rows.map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([
      [warehouses.A, [['V', 10, 0], ['X', 30, 0]]],
      [warehouses.B, [['W', 20, 0]]],
    ]);

    await prisma.warehouse.update({ where: { warehouse_id: warehouses.A }, data: { replenish_source_warehouse_id: null } });
    await prisma.warehouse.update({ where: { warehouse_id: warehouses.B }, data: { replenish_source_warehouse_id: assigned.warehouseId } });
    const again = await fx.workOrder({ plantKey: 'P4', lineId, operation: 'WVX', productionDate: fx.nextWeekday('P4', 2) });
    await fx.release(again).expect(200);
    rows = await fx.requests(again);
    // W: large 에 짝이 없다 → 코드순 첫 A. V: 지정 위치의 창고(assigned)의 짝 B.
    expect(rows.map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([
      [warehouses.A, [['W', 20, 0], ['X', 30, 0]]],
      [warehouses.B, [['V', 10, 0]]],
    ]);
  });

  it('재고와 보관 위치로 정할 수 없는 자재는 그 유형을 담는 생산 창고에서 나간다 — 재고가 있으면 재고가 먼저, 담는 창고가 없으면 코드순 첫 창고', async () => {
    const { lineId, warehouses } = await scenario('P4', { A: [['X', 100]], B: [] });
    const unpaired = await fx.warehouse(fx.ids.p4, `M${scenarioSeq}-1`, 'MATERIAL');
    await fx.stock(unpaired, 'W', 50);
    const types = await prisma.item.findMany({ where: { item_id: { in: [fx.items.X, fx.items.V, fx.items.W] } }, select: { item_id: true, item_type_code: true } });
    await prisma.item.updateMany({ where: { item_id: { in: [fx.items.X, fx.items.W] } }, data: { item_type_code: 'SUBSIDIARY_MATERIAL' } });
    await prisma.item.update({ where: { item_id: fx.items.V }, data: { item_type_code: 'MERCHANDISE' } });
    await prisma.warehouse.update({ where: { warehouse_id: warehouses.B }, data: { handled_item_type_codes: ['SUBSIDIARY_MATERIAL'] } });
    try {
      const workOrderId = await fx.workOrder({ plantKey: 'P4', lineId, operation: 'WVX', productionDate: fx.nextWeekday('P4', 2) });
      await fx.release(workOrderId).expect(200);
      // X 는 부자재지만 A 에 재고가 있다. W 는 짝 없는 자재 창고에만 있어 유형으로 B. V 유형을 담는 창고는 없다 → 코드순 첫 A.
      expect((await fx.requests(workOrderId)).map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([
        [warehouses.A, [['V', 10, 0], ['X', 30, 0]]],
        [warehouses.B, [['W', 20, 0]]],
      ]);
    } finally {
      for (const { item_id, item_type_code } of types) await prisma.item.update({ where: { item_id }, data: { item_type_code } });
    }
  });

  it('품목에 정한 생산 창고가 재고 · 짝 · 자재 유형보다 먼저다 — 다른 공장에 정한 것과 사용 중지한 창고는 보지 않는다', async () => {
    const { lineId, warehouses } = await scenario('P4', { A: [['X', 100], ['V', 100]], B: [], C: [] });
    const paired = await fx.warehouse(fx.ids.p4, `M${scenarioSeq}-A`, 'MATERIAL');
    await fx.stock(paired, 'W', 50);
    await prisma.warehouse.update({ where: { warehouse_id: warehouses.A }, data: { replenish_source_warehouse_id: paired.warehouseId } });
    await prisma.warehouse.update({ where: { warehouse_id: warehouses.C }, data: { is_active: false } });
    const elsewhere = await fx.warehouse(fx.ids.p2, `E${scenarioSeq}`);
    const assign = (plantId: bigint, item: ItemKey, warehouseId: bigint) =>
      prisma.item_production_warehouse.create({ data: { plant_id: plantId, item_id: fx.items[item], warehouse_id: warehouseId } });
    await assign(fx.ids.p4, 'X', warehouses.B);
    await assign(fx.ids.p4, 'W', warehouses.B);
    await assign(fx.ids.p4, 'V', warehouses.C);
    await assign(fx.ids.p2, 'V', elsewhere.warehouseId);
    try {
      const workOrderId = await fx.workOrder({ plantKey: 'P4', lineId, operation: 'WVX', productionDate: fx.nextWeekday('P4', 2) });
      await fx.release(workOrderId).expect(200);
      // X 재고는 A 에만, W 는 A 의 짝 자재 창고에만 있어도 정한 B 에서 나간다. V 가 정한 C 는 사용 중지라 재고가 있는 A.
      expect((await fx.requests(workOrderId)).map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([
        [warehouses.A, [['V', 10, 0]]],
        [warehouses.B, [['W', 20, 0], ['X', 30, 0]]],
      ]);
    } finally {
      await prisma.item_production_warehouse.deleteMany({ where: { item_id: { in: Object.values(fx.items) } } });
    }
  });

  it('반제품·제품 자재는 생산 창고 요청에 담지 않고, 제품창고에 있는 만큼만 그 창고 출발 요청으로 담는다', async () => {
    await prisma.item.update({ where: { item_id: fx.items.Y }, data: { item_type_code: 'SEMI_FINISHED' } });
    try {
      const { lineId, warehouses } = await scenario('P4', { A: [['X', 100], ['Y', 100], ['Z', 100]] });
      const product = await fx.warehouse(fx.ids.p4, `G${scenarioSeq}`, 'PRODUCT');
      await fx.stock(product, 'Y', 4);
      const workOrderId = await fx.workOrder({ plantKey: 'P4', lineId, operation: 'XYZ', productionDate: fx.nextWeekday('P4', 2) });
      const released = await fx.release(workOrderId).expect(200);
      expect(released.body.materialReadiness.semiFinishedPending).toEqual([expect.objectContaining({ itemId: Number(fx.items.Y), qty: 6 })]);
      const rows = await fx.requests(workOrderId);
      // Y 는 생산 창고 A 에 있어도 담지 않는다. 제품창고의 4 만 담고 나머지 6 은 재공에 생기길 기다린다.
      expect(rows.map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([
        [warehouses.A, [['X', 20, 0], ['Z', 10, 0]]],
        [product.warehouseId, [['Y', 4, 0]]],
      ].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
    } finally {
      await prisma.item.update({ where: { item_id: fx.items.Y }, data: { item_type_code: 'RAW_MATERIAL' } });
    }
  });

  it('같은 자재 줄이 여럿이면 자재 단위로 한 창고 — 상한 없이 줄마다 소요대로', async () => {
    const { lineId, warehouses } = await scenario('P1', { A: [['X', 20], ['Y', 50]], B: [['X', 18]] });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XX', productionDate: fx.nextWeekday('P1', 2) });
    await fx.release(workOrderId).expect(200);
    const rows = await fx.requests(workOrderId);
    expect(rows.map((r) => [r.source_warehouse_id, qtys(r.material_issue_request_line)])).toEqual([
      [warehouses.A, [['X', 10, 0], ['X', 15, 0], ['Y', 5, 0]]],
    ]);
  });

  it('US2-5 WIP 없이 배포하고 활성 생산창고가 없을 때만 막는다', async () => {
    const { warehouses } = await scenario('P1', { A: [['X', 10]] });
    const bare = await fx.line('P1', 'BARE', null, false);
    const noFloor = await fx.workOrder({ plantKey: 'P1', lineId: bare, operation: 'X20', productionDate: fx.nextWeekday('P1', 2) });
    await prisma.work_order.update({ where: { work_order_id: noFloor }, data: { default_wip_location_id: null } });
    await fx.release(noFloor).expect(200);
    expect((await fx.requests(noFloor))[0]).toMatchObject({
      destination_location_id: null,
      source_warehouse_id: warehouses.A,
    });

    const noDepartment = await fx.line('P1', `S${scenarioSeq}-ND`, null);
    const released = await fx.workOrder({ plantKey: 'P1', lineId: noDepartment, operation: 'X20', productionDate: fx.nextWeekday('P1', 2) });
    await fx.release(released).expect(200);
    expect((await fx.requests(released)).map((r) => r.source_warehouse_id)).toEqual([warehouses.A]);

    // 이 공장의 생산창고가 모두 꺼졌다 — 다른 공장 생산창고는 후보가 아니다.
    const elsewhere = await fx.warehouse(fx.ids.p2, `S${scenarioSeq}-OTHER`);
    await prisma.warehouse.update({ where: { warehouse_id: elsewhere.warehouseId }, data: { warehouse_type_code: 'PRODUCTION' } });
    await prisma.warehouse.update({ where: { warehouse_id: warehouses.A }, data: { is_active: false } });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId: noDepartment, operation: 'X20', productionDate: fx.nextWeekday('P1', 2) });
    const noWarehouse = await fx.release(workOrderId).expect(400);
    expect(noWarehouse.body.errors).toEqual([expect.objectContaining({ field: 'plantId', code: 'PRODUCTION_WAREHOUSE_MISSING' })]);
    expect(await fx.requests(workOrderId)).toEqual([]);
    await prisma.warehouse.update({ where: { warehouse_id: warehouses.A }, data: { is_active: true } });
  });

  it('FR-035 다른 사업부의 W/O 도 같은 규칙이다', async () => {
    const { lineId } = await scenario('P1', { A: [['X', 100]] });
    const planId = await fx.otherUnitPlan('P1');
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X20', productionDate: fx.nextWeekday('P1', 2), planId });
    await fx.release(workOrderId).expect(200);
    const [row] = await fx.requests(workOrderId);
    expect(row.status_code).toBe('WAITING');
  });

  it('US2-7 US2-8 생산 창고 없는 공장은 지금 방식 — 생산창고를 둔 뒤 새 W/O 부터 대기, 먼저 나간 요청은 그대로', async () => {
    fx.ids.p3 = await fx.plant('P3', HANOI);
    const material = await fx.warehouse(fx.ids.p3, 'P3-MAT', 'MATERIAL');
    await fx.stock(material, 'X', 100);
    const oldLine = await fx.line('P3', 'P3-L0', null);
    const before = await fx.workOrder({ plantKey: 'P3', lineId: oldLine, operation: 'X20', productionDate: fx.nextWeekday('P3', 2) });
    const response = await fx.release(before).expect(200);
    expect(response.body.materialIssueRequests).toBeUndefined();
    const [old] = await fx.requests(before);
    expect(old).toMatchObject({ status_code: 'REGISTERED', source_warehouse_id: null, issue_work_date: null });
    expect((await fx.pickings(old.material_issue_request_id))[0]).toMatchObject({ warehouse_id: material.warehouseId });

    const { lineId } = await scenario('P3', { A: [['X', 100]] });
    const after = await fx.workOrder({ plantKey: 'P3', lineId, operation: 'X20', productionDate: fx.nextWeekday('P3', 2) });
    await fx.release(after).expect(200);
    const [fresh] = await fx.requests(after);
    expect(fresh.status_code).toBe('WAITING');
    const [unchanged] = await fx.requests(before);
    expect(unchanged).toMatchObject({ status_code: 'REGISTERED', source_warehouse_id: null, version_no: old.version_no });
  });

  // US2-8 의 「지금 방식 요청은 PUT·:cancel 대상이 아니다(409)」는 material-issue-edit.e2e-spec.ts 가 본다.

  it('BOM 단위(GR)와 재고 단위(KG)가 다른 자재 — 쓸 수 있는 양을 재고 단위로 견줘 0.037 KG 를 담고 부족을 남기지 않는다', async () => {
    const [kg, gr] = await Promise.all(['KG', 'GR'].map(async (code) => (await prisma.uom.findUniqueOrThrow({ where: { uom_code: code } })).uom_id));
    const resin = await prisma.item.create({ data: { item_code: `${PREFIX}-RESIN`, item_name: 'RESIN', item_type_code: 'RAW_MATERIAL', base_uom_id: kg } });
    await prisma.item_uom_conversion.create({
      data: { item_id: resin.item_id, from_uom_id: kg, to_uom_id: gr, conversion_rate: 1000, effective_from: new Date('2026-01-01T00:00:00.000Z') },
    });
    const process = await prisma.process.findFirstOrThrow({ where: { process_code: `${PREFIX}-PR` } });
    const operation = await prisma.routing_operation.create({
      data: { routing_id: fx.ids.routing, operation_seq: 900, process_id: process.process_id, operation_name: 'RESIN' },
    });
    const component = await prisma.bom_component.create({
      data: { bom_id: fx.ids.bom, component_item_id: resin.item_id, required_qty: 36.7, routing_operation_id: operation.routing_operation_id, uom_id: gr, sequence_no: 900 },
    });
    fx.operations.RESIN = operation.routing_operation_id;
    const target = await fx.warehouse(fx.ids.p1, 'RESIN-A');
    const resinLine = await fx.line('P1', 'RESIN-L', await fx.department('RESIN-D', [target.warehouseId]));
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-RESIN-LOT`, item_id: resin.item_id, lot_type_code: 'MATERIAL', plant_id: fx.ids.p1, initial_qty: 25,
        uom_id: kg, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL',
      },
    });
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, warehouse_id: target.warehouseId, location_id: target.locationId,
        item_id: resin.item_id, lot_id: lot.lot_id, quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED',
        on_hand_qty: 25, uom_id: kg,
      },
    });
    const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId: resinLine, operation: 'RESIN', productionDate: localDate(new Date(), HANOI) });

    const response = await request(app.getHttpServer())
      .post(`/api/production/work-orders/${workOrderId}:release`)
      .set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '1')
      .send({ lotSize: 1, materialUomConfirmations: [{ bomComponentId: Number(component.bom_component_id), confirmed: true }] })
      .expect(200);
    expect(response.body.materialReadiness).toMatchObject({ toReplenish: [], unavailable: [] });
    const [only] = await fx.requests(workOrderId);
    // 36.7 GR → 0.0367 KG → 재고 단위 3자리 올림 0.037 KG. 단위 없이 견주면 min(36.7, 25) = 25 · 부족 11.7 이 된다.
    expect(only.material_issue_request_line.map((line) => [line.uom_id, line.requested_qty.toNumber(), line.shortage_qty.toNumber()])).toEqual([[kg, 0.037, 0]]);
    const pickings = await fx.pickings(only.material_issue_request_id);
    // 피처 021 — 지금 완료하면 LOT 통째(재고 단위 25 KG)가 나간다. 요청은 위처럼 0.037 KG 이다.
    const preview = await completionPreview(prisma, pickings[0]);
    expect(preview.lots.map((row) => [BigInt(row.lotId), row.qty])).toEqual([[lot.lot_id, 25]]);
    expect(preview.items.map((row) => [row.requestedQty, row.shortageQty])).toEqual([[0.037, 0]]);
  });

  /** SC-007 — BOM 의 자재마다 요청 «한 장»에만 있다. */
  async function expectEachMaterialOnce(workOrderId: bigint, operation: string): Promise<void> {
    const rows = await fx.requests(workOrderId);
    for (const item of new Set(OPERATIONS[operation].map(([key]) => key))) {
      const id = fx.items[item];
      const requestsWithItem = rows.filter((r) => r.material_issue_request_line.some((l) => l.item_id === id)).length;
      expect([item, requestsWithItem]).toEqual([item, 1]);
    }
  }
});
