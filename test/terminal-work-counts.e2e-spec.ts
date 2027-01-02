/**
 * 단말 작업 수(omf-all-around#190 · 장부 P-137) — 배지 수 = 그 화면 목록 건수(SC-003).
 *
 * 각 키를 «같은 단말 토큰으로 그 화면이 부르는 목록 API» 의 `page.total` 과 대조한다. 단말에 창고가 있으면
 * 적치·피킹·이동(도착)·출하 포장 목록과 수가 그 창고로 걸리고(FR-017), 없으면 공장 전체다(US3-8).
 * ⚠ 같은 DB 를 다른 스위트와 쓰므로 접두어(`ROOT`)로 짚는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { daysBefore } from '../src/app/terminal-work/terminal-work-count.service';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { acceptLotOqc } from './support/accepted-lot-oqc';
import { FinalCloseFixture } from './support/final-close-fixture';
import { legacyGoodsReceiptOk } from './support/legacy-goods-receipt';
import { ShipmentBuWarehouseFixture, TerminalKey } from './support/shipment-bu-warehouse-fixture';

const ROOT = 'E2EHOWC';
const PREFIX = `${ROOT}${randomUUID().slice(0, 6).toUpperCase()}`;
const TODAY = localDate(new Date(), 'Asia/Ho_Chi_Minh');

describe('단말 작업 수 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string;
  const ids: Record<string, bigint> = {};
  const tokens: Record<string, string> = {};
  const userIds: bigint[] = [];
  const roleIds: bigint[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await fixtures();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('US3-1 US3-5 SC-003 모바일 M1(창고 A) — 아홉 키가 같은 단말로 부른 각 목록의 건수와 같다', async () => {
    const counts = await countsOf('M1');
    expect(Object.keys(counts).sort()).toEqual(['materialPicking', 'materialReturn', 'productionIssue', 'putaway', 'shipmentPicking', 'shopfloorReceipt', 'shopfloorReceiptOrder', 'shopfloorReceiptPartial', 'stockTransferArrival']);
    expect(contractValidator()(counts)).toBe(true);

    // D-11 US5-7 — 적치 = PENDING 지시 + 적치 대기 LOT(공장 기준 — LOT 은 아직 창고에 없다 · 피처 009).
    expect(counts.putaway).toBe(await total('M1', '/api/logistics/putaway-tasks', { statusCode: 'PENDING', size: 100 })
      + await total('M1', '/api/logistics/putaway-pending-lots', { size: 100 }));
    expect(counts.materialPicking).toBe(await materialPickingListed('M1'));
    expect(counts.productionIssue).toBe(await total('M1', '/api/logistics/picking-orders', { statusCode: 'REGISTERED', wholeLot: 'true', size: 100 }));
    expect(counts.stockTransferArrival).toBe(await total('M1', '/api/logistics/stock-transfers', { inTransitOnly: 'true', size: 100 }));
    // 확정 항목 5 — 목록은 피킹 끝난 지시도 보이지만 배지는 남은 일(피킹 미완료)만 센다.
    const requests = await list('M1', '/api/logistics/shipment-requests', { shipDateFrom: TODAY, shipDateTo: TODAY, size: 100 });
    expect(counts.shipmentPicking).toBe(requests.items.filter((r: { pickingStatusCode?: string; pickingProgressCode?: string }) => isPickingOpen(r)).length);

    // 고정값 — 창고 A 의 것만 센다(창고 B 의 같은 일은 세지 않는다). 적치는 창고 A 지시 1 + 공장의 적치 대기 LOT(공장 전체 —
    // 이 스위트가 재고 없이 만든 입하 원천 LOT 이 모두 든다 · 피처 009).
    const pending = await total('M1', '/api/logistics/putaway-pending-lots', { size: 100 });
    expect(pending).toBeGreaterThanOrEqual(1);
    expect(counts).toMatchObject({ putaway: 1 + pending, materialPicking: 1, stockTransferArrival: 1, shipmentPicking: 1 });
  });

  it('#2098 반납 입고 — 출고 창고와 공장 범위에서 일부 입고·전량 입고·취소 뒤 목록과 같은 LOT 수를 센다', async () => {
    const fx = new FinalCloseFixture(app, prisma, `RT${randomUUID().slice(0, 6).toUpperCase()}`);
    await fx.setup();
    const plant = fx.wip.ids.plant;
    const other = await prisma.warehouse.findFirstOrThrow({ where: { plant_id: plant, warehouse_id: { not: fx.ids.g } } });
    for (const [key, warehouse] of [['SOURCE', fx.ids.g], ['OTHER', other.warehouse_id], ['ALL', null]] as const) {
      const terminal = await prisma.terminal.create({
        data: { terminal_code: `${fx.prefix}-${key}`, plant_id: plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouse },
      });
      tokens[key] = app.get(JwtService).sign({
        sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plant),
      });
    }
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const first = await fx.issuedLot(workOrderId, 50, '2026-11-28T00:10:00.000Z');
    const second = await fx.issuedLot(workOrderId, 50, '2026-11-28T00:20:00.000Z');
    const path = `/api/production/work-orders/${workOrderId}/close-adjustments`;
    const adjust = (lotId: bigint) => fx.http().post(path).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FIELD_RETURN', lotId: Number(lotId), qty: 10 }).expect(201);
    const check = async (expected: number) => {
      const { items } = await list('SOURCE', '/api/production/material-returns/work-orders', {
        scope: 'fieldReturn', withLots: 'true', issueWarehouseId: Number(fx.ids.g),
      });
      const lots = items.flatMap((order: { lots: { fieldReturnPendingQty: number }[] }) => order.lots);
      expect(lots.filter((lot: { fieldReturnPendingQty: number }) => lot.fieldReturnPendingQty > 0)).toHaveLength(expected);
      expect((await countsOf('SOURCE')).materialReturn).toBe(expected);
    };
    await adjust(first.lotId);
    const pending = await adjust(second.lotId);
    await check(2);
    expect((await countsOf('OTHER')).materialReturn).toBe(0);
    expect((await countsOf('ALL')).materialReturn).toBe(2);
    expect((await countsOf('M3')).materialReturn).toBe(0);
    expect(await countsOf('P1')).not.toHaveProperty('materialReturn');
    await fx.returnLot(first.lotId, 4).expect(201);
    await check(2);
    await fx.returnLot(first.lotId, 6).expect(201);
    await check(1);
    await fx.http().post(`${path}/${pending.body.adjustmentId}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send().expect(200);
    await check(0);
  }, 120_000);

  it('FR-017 창고가 지정된 단말의 목록도 같은 창고로 걸리고, 창고 없는 단말 목록은 공장 전체다', async () => {
    const m1 = await list('M1', '/api/logistics/picking-orders', { statusCode: 'REGISTERED', size: 100 });
    expect(m1.items.every((p: { warehouseId: number }) => p.warehouseId === Number(ids.whA))).toBe(true);
    const m3 = await list('M3', '/api/logistics/picking-orders', { statusCode: 'REGISTERED', size: 100 });
    expect([...new Set(m3.items.map((p: { warehouseId: number }) => p.warehouseId))].sort()).toEqual([Number(ids.whA), Number(ids.whB)].sort());
    const arrivals = await list('M1', '/api/logistics/stock-transfers', { inTransitOnly: 'true', size: 100 });
    expect(arrivals.items.every((t: { toWarehouseId: number }) => t.toWarehouseId === Number(ids.whA))).toBe(true);
  });

  it('client#2758 창고 POP P1 은 작업자 없이 자기 창고(A)의 열린 피킹 목록을 읽는다 — 다른 창고를 보내면 비고, 창고 없는 POP 은 401 이다', async () => {
    const own = await list('P1', '/api/logistics/picking-orders', { statusCode: 'REGISTERED', size: 100 });
    expect(own.items.length).toBeGreaterThan(0);
    expect(own.items.every((p: { warehouseId: number }) => p.warehouseId === Number(ids.whA))).toBe(true);
    expect(await total('P1', '/api/logistics/picking-orders', { statusCode: 'REGISTERED', warehouseId: Number(ids.whB), size: 100 })).toBe(0);
    await request(app.getHttpServer()).get('/api/logistics/picking-orders').query({ statusCode: 'REGISTERED' })
      .set('Authorization', `Bearer ${tokens.P0}`).expect(401);
  });

  it('P-06-05 창고 POP P1 은 자기 창고(A)의 피킹 지시 상세만 읽는다 — 창고 B 지시서와 창고 없는 POP 은 401 이고 PDA M3 는 둘 다 읽는다', async () => {
    const all = await list('M3', '/api/logistics/picking-orders', { statusCode: 'REGISTERED', size: 100 });
    const of = (warehouseId: bigint) => all.items.find((p: { warehouseId: number }) => p.warehouseId === Number(warehouseId)).pickingOrderId;
    const detail = (key: string, pickingOrderId: number) => request(app.getHttpServer())
      .get(`/api/logistics/picking-orders/${pickingOrderId}`).set('Authorization', `Bearer ${tokens[key]}`);
    const own = await detail('P1', of(ids.whA)).expect(200);
    expect(own.body.pickingOrder.warehouseId).toBe(Number(ids.whA));
    await detail('P1', of(ids.whB)).expect(401);
    await detail('P0', of(ids.whA)).expect(401);
    await detail('M3', of(ids.whB)).expect(200);
  });

  it('US3-8 FR-016 창고 없는 단말 M3 는 공장 전체 수다', async () => {
    const counts = await countsOf('M3');
    const pending = await total('M3', '/api/logistics/putaway-pending-lots', { size: 100 });
    expect(counts).toMatchObject({ putaway: 2 + pending, materialPicking: 2, stockTransferArrival: 2, shipmentPicking: 1 });
    expect(counts.putaway).toBe(await total('M3', '/api/logistics/putaway-tasks', { statusCode: 'PENDING', size: 100 })
      + await total('M3', '/api/logistics/putaway-pending-lots', { size: 100 }));
  });

  it('client#2727 생산창고 입고 — 단말 창고로 오는 출고 목록과 같은 수, 수령하면 줄고 취소하면 다시 는다', async () => {
    const listed = () => total('M4', '/api/logistics/goods-issues', { awaitingShopfloorReceiptOnly: 'true', destinationWarehouseId: Number(ids.whP), size: 100 });
    expect((await countsOf('M4')).shopfloorReceipt).toBe(2);
    expect(await listed()).toBe(2);
    const receipt = await prisma.shopfloor_receipt.create({
      data: { shopfloor_receipt_no: `${PREFIX}-SR`, goods_issue_id: ids.issueP1, destination_location_id: ids.locP, received_at: new Date(), status_code: 'REGISTERED' },
    });
    expect((await countsOf('M4')).shopfloorReceipt).toBe(1);
    expect(await listed()).toBe(1);
    await prisma.shopfloor_receipt.update({ where: { shopfloor_receipt_id: receipt.shopfloor_receipt_id }, data: { status_code: 'CANCELLED', cancelled_at: new Date() } });
    expect((await countsOf('M4')).shopfloorReceipt).toBe(2);
  });

  it('client#2727 창고 없는 단말은 공장의 생산 창고 전체를 세고, 도착 위치 없는 W/O 출고는 세지 않는다', async () => {
    expect((await countsOf('M3')).shopfloorReceipt).toBe(3);
  });

  it('US3-6 SC-003 POP P1 — 다섯 키가 같은 단말로 부른 각 목록의 건수와 같다', async () => {
    const counts = await countsOf('P1');
    // 피처 010 이 P-04-07 출하 완료(완료 대기 지시서)를 더했다: 5 → 6.
    // P-04-01 출하 포장(shipmentPacking)을 뺐다(포장 폐지 · 사용자 결정 2026-12-03): 6 → 5.
    expect(Object.keys(counts).sort()).toEqual(['emergencyWorkOrder', 'oqcInspection', 'reworkResult', 'shipmentCompletion', 'workStart']);
    expect(counts.shipmentCompletion).toBe(
      // 검증 1회차 — 찾기 「완료 대기만」과 같은 범위(오늘 −30일부터 끝 없이).
      await total('P1', '/api/logistics/shipment-requests', { completionReadyOnly: 'true', shipDateFrom: daysBefore(TODAY, 30), size: 100 }),
    );
    expect(counts.workStart).toBe(
      await total('P1', '/api/production/work-orders', { open: 'true', withProgress: 'true', plannedEquipmentId: Number(ids.equipment), includeUnplannedEquipment: 'true', size: 20 }),
    );
    expect(counts.emergencyWorkOrder).toBe(await total('P1', '/api/production/work-orders', { workOrderTypeCode: 'EMERGENCY', open: 'true', size: 20 }));
    expect(counts.reworkResult).toBe(await total('P1', '/api/production/work-orders', { workOrderTypeCode: 'REWORK', open: 'true', size: 20 }));
    expect(counts.oqcInspection).toBe(await total('P1', '/api/quality/inspection-requests', { inspectionTypeCode: 'OQC', pendingOnly: 'true', size: 50 }));
    // 작업 시작 목록은 유형을 거르지 않는다 — 설비 E1·설비 미정의 일반·긴급·재작업 넷(다른 설비 W/O 는 빠진다).
    expect(counts).toMatchObject({ workStart: 4, emergencyWorkOrder: 1, reworkResult: 1, oqcInspection: 1 });
  });

  it('FR-019 인계작업 알림 설정을 모두 켜도 꺼도 수는 같다', async () => {
    const before = await countsOf('M1');
    const setting = await prisma.handover_alert_setting.upsert({
      where: { plant_id_alert_type_code: { plant_id: ids.plant, alert_type_code: 'PUTAWAY_REQUESTED' } },
      create: { plant_id: ids.plant, alert_type_code: 'PUTAWAY_REQUESTED', is_enabled: true },
      update: { is_enabled: true },
    });
    const after = await countsOf('M1');
    await prisma.handover_alert_setting.delete({ where: { handover_alert_setting_id: setting.handover_alert_setting_id } });
    expect(after).toEqual(before);
  });

  it('단말 토큰이 아니면 401, 질의를 실으면 401', async () => {
    await request(app.getHttpServer()).get('/api/app/terminal-work-counts').expect(401);
    await request(app.getHttpServer()).get('/api/app/terminal-work-counts').set('Cookie', cookie).expect(401);
    await request(app.getHttpServer()).get('/api/app/terminal-work-counts').query({ plantId: 1 }).set('Authorization', `Bearer ${tokens.M1}`).expect(401);
  });

  async function countsOf(terminal: string): Promise<Record<string, number>> {
    const response = await request(app.getHttpServer())
      .get('/api/app/terminal-work-counts')
      .set('Authorization', `Bearer ${tokens[terminal]}`)
      .expect(200);
    return response.body;
  }

  async function list(terminal: string, path: string, query: object) {
    const response = await request(app.getHttpServer()).get(path).query(query).set('Authorization', `Bearer ${tokens[terminal]}`).expect(200);
    return response.body;
  }

  async function total(terminal: string, path: string, query: object): Promise<number> {
    return (await list(terminal, path, query)).page.total;
  }

  /** 모바일 자재 출고·피킹 화면은 출처가 자재 출고 요청인 지시만 남긴다(화면 후처리). */
  async function materialPickingListed(terminal: string): Promise<number> {
    const body = await list(terminal, '/api/logistics/picking-orders', { statusCode: 'REGISTERED', wholeLot: 'false', size: 100 });
    return body.items.filter((p: { sourceDocumentTypeCode: string }) => p.sourceDocumentTypeCode === 'MATERIAL_ISSUE_REQUEST').length;
  }

  /** 피처 012 FR-010 — 이 기기 범위 안 줄(`inTerminalScope`)의 피킹이 남은 지시서만 센다. */
  function isPickingOpen(row: Record<string, unknown>): boolean {
    const lines = (row.lines ?? []) as { allocatedQty: number; pickedQty: number; inTerminalScope?: boolean }[];
    return lines.some((line) => line.inTerminalScope !== false && line.pickedQty < line.allocatedQty);
  }

  function contractValidator() {
    const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/app-공통.json'), 'utf8')) as object;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
    ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
    return ajv.compile({ $ref: 'https://omf-mes.invalid/contract#/components/schemas/TerminalWorkCounts' });
  }

  async function fixtures(): Promise<void> {
    const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    const unit = await prisma.business_unit.findFirstOrThrow({ orderBy: { business_unit_id: 'asc' } });
    ids.businessUnit = unit.business_unit_id;
    ids.plant = (
      // 공장은 고정 코드로 다시 쓴다 — 원장이 붙어 지울 수 없어, 실행마다 새로 만들면 공장 목록의 쪽을 밀어낸다.
      (await prisma.plant.findFirst({ where: { plant_code: `${ROOT}-P` } })) ??
      await prisma.plant.create({
        data: { plant_code: `${ROOT}-P`, plant_name: `${ROOT} 공장`, legal_entity_id: base.legal_entity_id, business_unit_id: unit.business_unit_id, timezone_code: 'Asia/Ho_Chi_Minh' },
      })
    ).plant_id;
    ids.uom = (await prisma.uom.findFirstOrThrow()).uom_id;
    const item = async (code: string, type: string) =>
      (await prisma.item.create({ data: { item_code: `${PREFIX}${code}`, item_name: `${PREFIX} ${code}`, item_type_code: type, base_uom_id: ids.uom } })).item_id;
    ids.itemA = await item('A', 'RAW_MATERIAL');
    ids.itemFg = await item('FG', 'FINISHED');
    ids.itemOqc = await item('OQC', 'FINISHED');
    const plan = await prisma.inspection_plan.create({
      data: { inspection_plan_code: `${PREFIX}-OQC`, inspection_plan_name: `${PREFIX} OQC`, item_id: ids.itemOqc, inspection_type_code: 'OQC', is_active: true },
    });
    await prisma.inspection_plan_version.create({
      data: { inspection_plan_id: plan.inspection_plan_id, plan_version: 1, effective_from: new Date('2020-01-01'), sampling_method_code: 'FULL_INSPECTION', inspection_frequency_code: 'PRODUCTION_LOT', status_code: 'CONFIRMED' },
    });

    for (const name of ['A', 'B']) {
      const wh = await prisma.warehouse.create({
        data: { plant_id: ids.plant, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-${name}`, warehouse_name: `${PREFIX} 창고${name}`, warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION' },
      });
      ids[`wh${name}`] = wh.warehouse_id;
      ids[`loc${name}`] = (
        await prisma.location.create({ data: { warehouse_id: wh.warehouse_id, location_code: `${PREFIX}-L${name}`, location_name: name, location_type_code: 'BIN' } })
      ).location_id;
    }

    // 사람·권한 — 자료는 웹 세션으로 만든다.
    const admin = (await prisma.app_user.create({ data: { login_id: `${PREFIX}_A`, user_name: `${PREFIX} A`, status_code: 'EMPLOYED' } })).app_user_id;
    userIds.push(admin);
    await prisma.user_data_scope.create({ data: { app_user_id: admin, business_unit_id: unit.business_unit_id, plant_id: ids.plant } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_R`, role_name: '작업 수 시험' } });
    roleIds.push(role.role_id);
    await prisma.role_permission.createMany({ data: ['M-04-04', 'W-04-01'].map((code) => ({ role_id: role.role_id, permission_code: code })) });
    await prisma.user_role.create({ data: { app_user_id: admin, role_id: role.role_id } });
    cookie = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(admin), typ: 'session' })}`;

    // 적치 — 창고 A·B 에 입고 1건씩(적치 지시 PENDING 1건씩).
    for (const name of ['A', 'B']) await receive(ids[`wh${name}`], ids[`loc${name}`]);
    // 적치 대기 LOT 하나(피처 009) — 입하에서 왔고 입고가 없다. 공장을 다시 쓰므로 앞 실행이 남긴 것은 먼저 지운다.
    await prisma.lot.deleteMany({ where: { plant_id: ids.plant, lot_no: { endsWith: '-PENDING' } } });
    await prisma.lot.create({
      data: { lot_no: `${PREFIX}-PENDING`, item_id: ids.itemA, lot_type_code: 'MATERIAL', plant_id: ids.plant, initial_qty: 5, uom_id: ids.uom, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: 1, status_code: 'NORMAL' },
    });

    // 피킹 지시 — A·B 에 자재 출고 요청 출처 1건씩 + A 에 제품 출하 출처 1건(화면이 거르는 것).
    for (const [name, source] of [['A', 'MATERIAL_ISSUE_REQUEST'], ['B', 'MATERIAL_ISSUE_REQUEST'], ['A', 'SHIPMENT_REQUEST']] as const) {
      await prisma.picking_order.create({
        data: {
          picking_order_no: `${PREFIX}-PK-${name}-${source.slice(0, 3)}`,
          picking_type_code: source === 'SHIPMENT_REQUEST' ? 'PRODUCT' : 'MATERIAL',
          source_document_type_code: source,
          source_document_id: 1,
          warehouse_id: ids[`wh${name}`],
          status_code: 'REGISTERED',
        },
      });
    }

    // 생산창고 입고(M-01-09) — 생산 창고 P 로 2건 · Q 로 1건, 도착 위치 없는 W/O 출고 1건.
    for (const name of ['P', 'Q']) {
      const wh = await prisma.warehouse.create({
        data: { plant_id: ids.plant, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-${name}`, warehouse_name: `${PREFIX} 생산${name}`, warehouse_type_code: 'PRODUCTION', management_level_code: 'LOCATION' },
      });
      ids[`wh${name}`] = wh.warehouse_id;
      ids[`loc${name}`] = (
        await prisma.location.create({ data: { warehouse_id: wh.warehouse_id, location_code: `${PREFIX}-L${name}`, location_name: name, location_type_code: 'BIN' } })
      ).location_id;
    }
    for (const [key, destination] of [['P1', ids.locP], ['P2', ids.locP], ['Q1', ids.locQ], ['WO', null]] as const) {
      ids[`issue${key}`] = (await prisma.goods_issue.create({
        data: {
          goods_issue_no: `${PREFIX}-GI-${key}`, issue_type_code: 'PRODUCTION', source_document_type_code: 'PICKING_ORDER', source_document_id: 1,
          source_warehouse_id: ids.whA, destination_type_code: destination === null ? null : 'LOCATION', destination_id: destination,
          issued_at: new Date(), status_code: 'POSTED',
        },
      })).goods_issue_id;
    }

    // 재고 이동 — 반출됐고 도착 안 한 것: B→A, A→B 각 1건 + 도착 끝난 A→B 1건.
    for (const [from, to, arrived] of [['B', 'A', false], ['A', 'B', false], ['A', 'B', true]] as const) {
      await prisma.stock_transfer.create({
        data: {
          stock_transfer_no: `${PREFIX}-ST-${from}${to}${arrived ? 'X' : ''}`,
          transfer_type_code: 'NORMAL',
          from_business_unit_id: unit.business_unit_id,
          to_business_unit_id: unit.business_unit_id,
          from_warehouse_id: ids[`wh${from}`],
          to_warehouse_id: ids[`wh${to}`],
          requested_at: new Date(),
          shipped_at: new Date(),
          received_at: arrived ? new Date() : null,
          status_code: arrived ? 'RECEIVED' : 'REGISTERED',
        },
      });
    }

    // 제품 출하 피킹 — 오늘 출하일·이 공장 출하지시 1건(OQC 품목이라 OQC 의뢰도 1건 선다).
    ids.customer = (await prisma.partner.create({ data: { partner_code: `${PREFIX}C`, partner_name: `${PREFIX} 고객` } })).partner_id;
    await request(app.getHttpServer())
      .post('/api/logistics/shipment-requests')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({
        customerId: Number(ids.customer),
        shipToPartnerId: Number(ids.customer),
        requestedShipDate: TODAY,
        // 피처 012 — 사업부 지시서, 줄 출고 창고 A(창고 A 지정 단말 M1 과 창고 없는 M3 가 함께 센다).
        businessUnitId: Number(ids.businessUnit),
        lines: [{ itemId: Number(ids.itemOqc), requestedQty: 5, allocatedQty: 5, uomId: Number(ids.uom), shippingInspectionRequired: true, warehouseId: Number(ids.whA) }],
      })
      .expect(201);

    // 검사 필요 품목은 줄 창고에 OQC 합격 LOT 이 있어야 PDA 목록·배지에 든다(omf-all-around#518).
    const whA = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: ids.whA }, include: { plant: true, location: { take: 1 } } });
    const oqcLot = await prisma.lot.create({ data: {
      lot_no: `${PREFIX}-OQCLOT`, item_id: ids.itemOqc, lot_type_code: 'PRODUCTION', plant_id: ids.plant, initial_qty: 5, uom_id: ids.uom,
      source_type_code: 'WORK_ORDER', source_id: 1, status_code: 'NORMAL',
    } });
    await prisma.inventory_balance.create({ data: {
      legal_entity_id: whA.plant.legal_entity_id, business_unit_id: whA.business_unit_id, plant_id: ids.plant, warehouse_id: ids.whA,
      location_id: whA.location[0].location_id, item_id: ids.itemOqc, lot_id: oqcLot.lot_id, quality_status_code: 'NORMAL',
      inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: 5, uom_id: ids.uom,
    } });
    await acceptLotOqc(prisma, oqcLot.lot_id);

    // POP — 설비 E1·공정(작업 시작·실적 입력), W/O: 일반(E1) · 일반(설비 미정) · 긴급 · 재작업 · 다른 설비 일반(세지 않음).
    const process = await prisma.process.create({ data: { plant_id: ids.plant, process_code: `${PREFIX}-PR`, process_name: '사출', process_type_code: 'MACHINING' } });
    const routing = await prisma.routing.create({ data: { item_id: ids.itemFg, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'CONFIRMED' } });
    const operation = await prisma.routing_operation.create({
      data: { routing_id: routing.routing_id, operation_seq: 10, process_id: process.process_id, operation_name: '사출' },
    });
    const line = await prisma.production_line.create({ data: { plant_id: ids.plant, line_code: `${PREFIX}-LN`, line_name: `${PREFIX} 라인` } });
    const equipmentType = await prisma.equipment.findFirst({ select: { equipment_type_code: true } });
    for (const key of ['equipment', 'otherEquipment']) {
      ids[key] = (
        await prisma.equipment.create({
          data: {
            equipment_code: `${PREFIX}-${key}`,
            equipment_name: `${PREFIX} ${key}`,
            plant_id: ids.plant,
            equipment_type_code: equipmentType?.equipment_type_code ?? 'INJECTION',
            status_code: 'RUNNING',
          },
        })
      ).equipment_id;
    }
    const order = await prisma.production_order.create({
      data: { production_order_no: `${PREFIX}-PO`, business_unit_id: unit.business_unit_id, plant_id: ids.plant, item_id: ids.itemFg, order_qty: 100, uom_id: ids.uom, status_code: 'RECEIVED' },
    });
    const bom = await prisma.bom.create({
      data: { parent_item_id: ids.itemFg, bom_code: `${PREFIX}-BOM`, bom_version: 1, status_code: 'CONFIRMED', effective_from: new Date('2026-01-01'), base_qty: 1, base_uom_id: ids.uom },
    });
    const productionPlan = await prisma.production_plan.create({
      data: { production_order_id: order.production_order_id, plan_no: `${PREFIX}-PP`, plan_date: new Date(`${TODAY}T00:00:00.000Z`), planned_qty: 100, uom_id: ids.uom, bom_id: bom.bom_id, routing_id: routing.routing_id, status_code: 'CONFIRMED' },
    });
    let seq = 0;
    for (const [type, equipment] of [['NORMAL', ids.equipment], ['NORMAL', null], ['EMERGENCY', ids.equipment], ['REWORK', null], ['NORMAL', ids.otherEquipment]] as const) {
      await prisma.work_order.create({
        data: {
          work_order_no: `${PREFIX}-WO${++seq}`,
          production_plan_id: productionPlan.production_plan_id,
          routing_operation_id: operation.routing_operation_id,
          item_id: ids.itemFg,
          order_qty: 10,
          uom_id: ids.uom,
          work_order_type_code: type,
          status_code: 'RELEASED',
          released_at: new Date(),
          production_line_id: line.production_line_id,
          planned_equipment_id: equipment,
        },
      });
    }

    const jwt = app.get(JwtService);
    for (const [key, type, warehouse, equipment] of [
      ['M1', 'MOBILE', ids.whA, null],
      ['M3', 'MOBILE', null, null],
      ['M4', 'MOBILE', ids.whP, null],
      ['P1', 'POP', ids.whA, ids.equipment],
      ['P0', 'POP', null, null],
    ] as const) {
      const terminal = await prisma.terminal.create({
        data: { terminal_code: `${PREFIX}-${key}`, plant_id: ids.plant, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: warehouse, equipment_id: equipment },
      });
      if (type === 'POP') {
        await prisma.terminal_process.create({
          data: { terminal_id: terminal.terminal_id, process_id: process.process_id, can_start_work: true, can_input_result: true },
        });
      }
      tokens[key] = jwt.sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(ids.plant) });
    }
  }

  async function receive(warehouseId: bigint, locationId: bigint): Promise<void> {
    const lot = await prisma.lot.create({
      data: { lot_no: `${PREFIX}-LOT-${randomUUID().slice(0, 6)}`, item_id: ids.itemA, lot_type_code: 'MATERIAL', plant_id: ids.plant, initial_qty: 10, uom_id: ids.uom, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: 1, status_code: 'NORMAL' },
    });
    await legacyGoodsReceiptOk(app, cookie, {
        receiptTypeCode: 'MATERIAL',
        plantId: Number(ids.plant),
        warehouseId: Number(warehouseId),
        receiptDatetime: new Date().toISOString(),
        businessDate: TODAY,
        lines: [{ itemId: Number(ids.itemA), lotId: Number(lot.lot_id), receiptQty: 10, uomId: Number(ids.uom), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(locationId) }],
      });
  }

  /** 전역 목록에 끼어드는 전표는 지운다(이전 실행 찌꺼기 포함). ⛔ 원장·LOT·마스터는 남긴다. */
  async function cleanup(): Promise<void> {
    await prisma.lot.deleteMany({ where: { lot_no: `${PREFIX}-PENDING` } });
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${ROOT}%'`;
    const wh = `SELECT warehouse_id FROM mdm.warehouse WHERE plant_id IN (${plants})`;
    const requests = `SELECT shipment_request_id FROM logistics.shipment_request WHERE fulfillment_plant_id IN (${plants})
      OR shipment_request_id IN (SELECT shipment_request_id FROM logistics.shipment_request_line WHERE warehouse_id IN (${wh}))`;
    for (const statement of [
      `DELETE FROM app.handover_alert_setting WHERE plant_id IN (${plants})`,
      `DELETE FROM quality.inspection_request WHERE target_type_code = 'SHIPMENT_REQUEST' AND target_id IN (${requests})`,
      `DELETE FROM logistics.shipment_request_line WHERE shipment_request_id IN (${requests})`,
      `DELETE FROM logistics.shipment_request WHERE shipment_request_id IN (${requests})`,
      `DELETE FROM logistics.stock_transfer WHERE from_warehouse_id IN (${wh})`,
      `DELETE FROM logistics.shopfloor_receipt WHERE goods_issue_id IN (SELECT goods_issue_id FROM logistics.goods_issue WHERE source_warehouse_id IN (${wh}))`,
      `DELETE FROM logistics.goods_issue WHERE source_warehouse_id IN (${wh})`,
      `DELETE FROM logistics.picking_order WHERE warehouse_id IN (${wh})`,
      `DELETE FROM logistics.putaway_task WHERE goods_receipt_line_id IN (SELECT goods_receipt_line_id FROM logistics.goods_receipt_line l JOIN logistics.goods_receipt g USING (goods_receipt_id) WHERE g.warehouse_id IN (${wh}))`,
      `DELETE FROM logistics.goods_receipt_line WHERE goods_receipt_id IN (SELECT goods_receipt_id FROM logistics.goods_receipt WHERE warehouse_id IN (${wh}))`,
      `DELETE FROM logistics.goods_receipt WHERE warehouse_id IN (${wh})`,
      `DELETE FROM mdm.terminal_process WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE plant_id IN (${plants}))`,
      `DELETE FROM production.work_order WHERE production_line_id IN (SELECT production_line_id FROM mdm.production_line WHERE plant_id IN (${plants}))`,
      `DELETE FROM mdm.terminal WHERE plant_id IN (${plants})`,
    ]) {
      await prisma.$executeRawUnsafe(statement);
    }
    await prisma.idempotency_record.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_data_scope.deleteMany({ where: { app_user_id: { in: userIds } } });
    await prisma.user_role.deleteMany({ where: { role_id: { in: roleIds } } });
    await prisma.role_permission.deleteMany({ where: { role_id: { in: roleIds } } });
    await prisma.role.deleteMany({ where: { role_id: { in: roleIds } } });
    // 시험 계정은 사용 중지한다 — 활성 계정 전부를 세는 화면(공지 확인 현황 등)에 끼어든다.
    await prisma.app_user.updateMany({ where: { app_user_id: { in: userIds } }, data: { is_active: false } });
  }
});

/**
 * 피처 012(omf-all-around#338) — 사업부 단위 지시서의 POP 배지. 바탕은 `support/shipment-bu-warehouse-fixture.ts`
 * (사업부 X: P1·P2, 사업부 Y: P3). 같은 워커 DB 의 다른 스위트 행이 섞이지 않도록 «전후 차이»로 본다.
 */
describe('단말 작업 수 — 피처 012 사업부 POP (e2e)', () => {
  let app: INestApplication;
  let f: ShipmentBuWarehouseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    f = new ShipmentBuWarehouseFixture(app, app.get(PrismaService));
    await f.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const countsOf = async (terminal: TerminalKey): Promise<Record<string, number>> =>
    (await f.asTerminal(f.http().get('/api/app/terminal-work-counts'), terminal).expect(200)).body;
  const countsOfAll = async (terminals: TerminalKey[]) =>
    Object.fromEntries(await Promise.all(terminals.map(async (terminal) => [terminal, await countsOf(terminal)] as const))) as Record<TerminalKey, Record<string, number>>;
  /** 오늘 출하일(공장 시간대)·줄 A·B 의 검사 없는 지시서를 만들고 두 줄을 각 공장 PDA 로 다 피킹한다 — 완료 대기. */
  const readyRequest = async () => {
    const made = await f.made([{ allocated: 4, warehouse: 'A', item: 'G' }, { allocated: 3, warehouse: 'B', item: 'G' }], { requestedShipDate: TODAY });
    for (const [index, warehouse, terminal] of [[0, 'A', 'PDA_P1'], [1, 'B', 'PDA_P2']] as const) {
      const lot = await f.lot([{ warehouse, qty: index === 0 ? 4 : 3 }], 'G');
      await f.asTerminal(f.http().post(`/api/logistics/shipment-requests/${made.requestId}/lines/${made.lineIds[index]}:pick-lot`), terminal)
        .set('Idempotency-Key', randomUUID()).send({ lotId: lot.lotId }).expect(200);
    }
    return made;
  };

  it('US3-4 POP 홈 「출하 완료」 배지는 사업부 안 완료 대기 지시서를 사업부 X 의 POP(P1·P2)에서 세고, 다른 사업부 POP(P3)은 세지 않는다', async () => {
    const terminals: TerminalKey[] = ['POP_P1', 'POP_P2', 'POP_P3'];
    const before = await countsOfAll(terminals);
    const made = await readyRequest();
    const after = await countsOfAll(terminals);
    expect(after.POP_P1.shipmentCompletion - before.POP_P1.shipmentCompletion).toBe(1);
    expect(after.POP_P2.shipmentCompletion - before.POP_P2.shipmentCompletion).toBe(1);
    expect(after.POP_P3.shipmentCompletion).toBe(before.POP_P3.shipmentCompletion);
    // 배지 = 찾기 「완료 대기만」 목록 건수(같은 단말·같은 범위), 그 목록에 지시서가 있다.
    const ready = (await f.asTerminal(f.http().get('/api/logistics/shipment-requests'), 'POP_P2')
      .query({ completionReadyOnly: 'true', shipDateFrom: daysBefore(TODAY, 30), size: 100 }).expect(200)).body as {
      items: { shipmentRequestId: number }[]; page: { total: number };
    };
    expect(after.POP_P2.shipmentCompletion).toBe(ready.page.total);
    expect(ready.items.map((row) => row.shipmentRequestId)).toContain(made.requestId);
  });
});
