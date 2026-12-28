/**
 * 받을 창고에서 보는 출고 요청(생산 창고 POP 「자재 창고에 요청」 · omf-mes-client#3140 · 사용자 결정 2026-12-28) — 보내는 창고와
 * 받는 창고가 같은 지시서를 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `PRW${randomUUID().slice(0, 6)}`;
const ORDERS = '/api/logistics/picking-orders';

describe('받을 창고에서 보는 출고 요청 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let plantId: bigint;
  const w: Record<string, Place> = {};
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    plantId = await fx.plant('P1', 'Asia/Ho_Chi_Minh');
    w.PROD = await fx.warehouse(plantId, 'PROD');
    w.PROD2 = await fx.warehouse(plantId, 'PROD2');
    w.MAT = await fx.warehouse(plantId, 'MAT', 'MATERIAL');
    w.MAT2 = await fx.warehouse(plantId, 'MAT2', 'MATERIAL');
    await fx.department('D', [w.PROD.warehouseId, w.PROD2.warehouseId]);
    for (const item of ['X', 'Y', 'Z'] as const) for (const place of [w.MAT, w.MAT2]) await fx.stock(place, item, 1_000);
    await terminal('popProd', 'POP', w.PROD);
    await terminal('popMat', 'POP', w.MAT);
    await terminal('popNone', 'POP', null);
    await terminal('pdaProd', 'MOBILE', w.PROD);
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  describe('받을 창고 조건', () => {
    let toProd: number;
    let toProd2: number;
    let inside: number;

    beforeAll(async () => {
      toProd = (await ask('X', 10)).pickingOrderId;
      toProd2 = (await ask('Y', 10, { to: w.PROD2, from: w.MAT2 })).pickingOrderId;
      inside = await insideOrder();
    });

    it('⭐ 생산 창고 POP · PDA 는 자기 창고로 올 요청을 보고, 같은 창고 안의 지시서와 다른 창고로 갈 요청은 빠진다', async () => {
      for (const key of ['popProd', 'pdaProd']) {
        const ids = await idsOf(key, { toWarehouseId: Number(w.PROD.warehouseId) });
        expect(ids).toEqual([toProd]);
      }
      expect(await idsOf('popProd', { toWarehouseId: Number(w.PROD.warehouseId), warehouseId: Number(w.MAT2.warehouseId) })).toEqual([]);
    });

    it('조건을 안 보내면 지금처럼 자기 창고에서 나갈 지시서만이다', async () => {
      expect(await idsOf('popProd', {})).toEqual([inside]);
      expect(await idsOf('popMat', {})).toEqual([toProd]);
    });

    it('다른 창고를 받을 창고로 보내거나 창고 없는 단말이면 401 이다', async () => {
      await read('popProd', ORDERS, { toWarehouseId: Number(w.PROD2.warehouseId) }).expect(401);
      await read('popMat', ORDERS, { toWarehouseId: Number(w.PROD.warehouseId) }).expect(401);
      await read('popNone', ORDERS, { toWarehouseId: Number(w.PROD.warehouseId) }).expect(401);
    });

    it('⭐ 상세는 보내는 창고와 받는 창고 POP 이 모두 읽고, 자기와 상관없는 지시서는 401 이다', async () => {
      await read('popProd', `${ORDERS}/${toProd}`).expect(200);
      await read('popMat', `${ORDERS}/${toProd}`).expect(200);
      await read('popProd', `${ORDERS}/${toProd2}`).expect(401);
      await read('popMat', `${ORDERS}/${toProd2}`).expect(401);
    });
  });

  /** 생산 창고가 자재 창고에 요청한다 — 지시서가 난다. */
  async function ask(item: ItemKey, qty: number, { to = w.PROD, from = w.MAT }: { to?: Place; from?: Place } = {}) {
    await fx.manage(to.warehouseId, item, from.warehouseId);
    const made = await fx.create({ productionWarehouseId: to.warehouseId, lines: [{ item, qty, source: from.warehouseId }] }).expect(201);
    const requestId = BigInt(made.body.requests[0].materialIssueRequestId);
    const order = await prisma.picking_order.findFirstOrThrow({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId } });
    return { requestId, pickingOrderId: Number(order.picking_order_id) };
  }

  /** 생산 창고 안에서 라인으로 내보내는 지시서 — 보낼 창고와 받을 창고가 같다. */
  async function insideOrder(): Promise<number> {
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-IN`, status_code: 'REGISTERED', source_warehouse_id: w.PROD.warehouseId, destination_location_id: w.PROD.locationId,
        released_at: new Date(), request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT',
        material_issue_request_line: { create: [{ line_no: 1, item_id: fx.items.X, requested_qty: 10, uom_id: fx.ids.uom }] },
      },
    });
    const order = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-IN`, source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
        source_document_id: made.material_issue_request_id, warehouse_id: w.PROD.warehouseId, status_code: 'REGISTERED',
      },
    });
    return Number(order.picking_order_id);
  }

  async function terminal(key: string, type: 'POP' | 'MOBILE', place: Place | null): Promise<void> {
    const row = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${key}`, plant_id: plantId, terminal_type_code: type, status_code: 'RUNNING', warehouse_id: place?.warehouseId ?? null },
    });
    tokens[key] = app.get(JwtService).sign({ sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plantId) });
  }

  function read(key: string, path: string, query: object = {}) {
    return request(app.getHttpServer()).get(path).query(query).set('Authorization', `Bearer ${tokens[key]}`);
  }

  async function idsOf(key: string, query: object): Promise<number[]> {
    const res = await read(key, ORDERS, { size: 100, ...query }).expect(200);
    return res.body.items.map((row: { pickingOrderId: number }) => row.pickingOrderId);
  }
});
