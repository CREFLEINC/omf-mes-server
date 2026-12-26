/**
 * 품목 단위 피킹(사용자 결정 2026-12-26) — 지시서에는 품목과 남은 수량만 있고, PDA 가 LOT 을 찍을 때 피킹 줄이 생긴다.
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
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `PIL${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;
const DAY = '2026-12-26';

describe('품목 단위 피킹 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let pda: string;
  let prod: Place;
  let mat: Place;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    await prisma.worker.create({ data: { worker_no: WORKER_NO, worker_name: '자재 창고 작업자', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
  });

  // 시험마다 새 창고 짝 — 앞 시험의 재고와 요청이 섞이지 않는다.
  beforeEach(async () => {
    seq += 1;
    prod = await fx.warehouse(fx.ids.p1, `PROD${seq}`);
    mat = await fx.warehouse(fx.ids.p1, `MAT${seq}`);
    await fx.department(`D${seq}`, [prod.warehouseId]);
    pda = await terminalToken(`T${seq}`, mat.warehouseId);
  });

  afterAll(async () => {
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: WORKER_NO } });
    await app.close();
  });

  it('수량을 비우면 남은 수량과 LOT 재고 중 작은 쪽을 집고, 다 집으면 더 집을 수 없다', async () => {
    const small = await fx.stock(mat, 'X', 30);
    const large = await fx.stock(mat, 'X', 200);
    const order = await itemLevelOrder([{ item: 'X', qty: 100 }]);

    const first = await pick(order, small, 200);
    expect(first.body.pickingOrder).toMatchObject({ itemLevel: true, wholeLot: false });
    expect(first.body.items).toEqual([expect.objectContaining({ requestedQty: 100, pickedQty: 30, remainingQty: 70 })]);
    expect(first.body.lines).toEqual([expect.objectContaining({ lotId: Number(small), plannedQty: 30, pickedQty: 30, recommended: false })]);
    const validate = responseContract();
    expect(validate(first.body) ? [] : validate.errors).toEqual([]);

    const second = await pick(order, large, 200);
    expect(second.body.lines.map((line: { pickedQty: number }) => line.pickedQty)).toEqual([30, 70]);
    expect(await balance(large)).toEqual({ onHand: 200, picked: 70, available: 130 });

    const refused = await pick(order, large, 409);
    expect(refused.body).toMatchObject({ code: 'NO_REMAINING_NEED' });
    expect(await prisma.audit_event.count({ where: { target_type_code: 'PICKING_LINE', event_type_code: 'PICK', target_id: { in: second.body.lines.map((line: { pickingLineId: number }) => BigInt(line.pickingLineId)) } } })).toBe(2);
  });

  it('같은 LOT 을 나눠 집으면 한 줄의 집은 양이 늘고, 남은 수량이나 재고를 넘으면 집지 않는다', async () => {
    const lot = await fx.stock(mat, 'X', 60);
    const order = await itemLevelOrder([{ item: 'X', qty: 100 }]);

    await pick(order, lot, 200, { qty: 20 });
    const again = await pick(order, lot, 200, { qty: 15 });
    expect(again.body.lines).toEqual([expect.objectContaining({ plannedQty: 35, pickedQty: 35 })]);

    const overStock = await pick(order, lot, 400, { qty: 40 });
    expect(overStock.body.errors).toEqual([expect.objectContaining({ field: 'qty', code: 'NEGATIVE_BALANCE' })]);
    const overNeed = await pick(order, lot, 400, { qty: 66 });
    expect(overNeed.body.errors).toEqual([expect.objectContaining({ field: 'qty', code: 'RANGE', message: '남은 수량(65)보다 많이 집을 수 없습니다.' })]);
    expect(await balance(lot)).toMatchObject({ picked: 35 });
    expect((await linesOf(order)).map((line) => [line.planned_qty.toNumber(), line.picked_qty.toNumber()])).toEqual([[35, 35]]);
  });

  it('재고 없이 낸 지시서에서 나중에 들어온 LOT 을 집는다', async () => {
    const order = await itemLevelOrder([{ item: 'Y', qty: 10 }]);
    const lot = await fx.stock(mat, 'Y', 10);

    const response = await pick(order, lot, 200);

    expect(response.body.items).toEqual([expect.objectContaining({ pickedQty: 10, remainingQty: 0 })]);
  });

  it('필요 없는 자재 · 다른 창고 · 보류 · 없는 LOT 은 거절한다', async () => {
    const order = await itemLevelOrder([{ item: 'X', qty: 10 }]);
    const [wrong, elsewhere, held] = [await fx.stock(mat, 'Z', 5), await fx.stock(prod, 'X', 5), await fx.stock(mat, 'X', 5)];
    await prisma.lot_hold.create({ data: { lot_id: held, reason_code: 'QUALITY', status_code: 'HELD', held_at: new Date(), held_by: fx.ids.user } });

    expect((await pick(order, wrong, 409)).body).toMatchObject({ code: 'ITEM_NOT_REQUIRED' });
    expect((await pick(order, elsewhere, 409)).body).toMatchObject({ code: 'NOT_IN_WAREHOUSE', meta: { whereCode: 'OTHER_WAREHOUSE' } });
    expect((await pick(order, held, 409)).body).toMatchObject({ code: 'LOT_NOT_PICKABLE', meta: { reasonCode: 'HELD' } });
    expect((await post(`${order}:pick-item`, { lotNo: 'NO-SUCH-LOT' }).expect(400)).body.errors).toEqual([expect.objectContaining({ field: 'lotNo', code: 'INVALID' })]);
    expect(await linesOf(order)).toEqual([]);
    await prisma.lot_hold.deleteMany({ where: { lot_id: held } });
  });

  it('LOT 이 여러 위치에 있으면 위치를 골라 집는다', async () => {
    const lot = await fx.stock(mat, 'X', 30);
    const other = await prisma.location.create({
      data: { warehouse_id: mat.warehouseId, location_code: `${PREFIX}-MAT${seq}-02`, location_name: '둘째', location_type_code: 'DEFAULT' },
    });
    const { inventory_balance_id: _id, available_qty: _available, ...copy } = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lot } });
    await prisma.inventory_balance.create({ data: { ...copy, location_id: other.location_id, on_hand_qty: 8 } });
    const order = await itemLevelOrder([{ item: 'X', qty: 20 }]);

    const asked = await pick(order, lot, 409);
    expect(asked.body.code).toBe('LOT_LOCATION_REQUIRED');
    expect(asked.body.meta.locations.map((row: { qty: number }) => row.qty)).toEqual([30, 8]);

    const response = await pick(order, lot, 200, { locationId: Number(other.location_id) });
    expect(response.body.lines).toEqual([expect.objectContaining({ locationId: Number(other.location_id), pickedQty: 8 })]);
    expect((await pick(order, lot, 400, { locationId: Number(prod.locationId) })).body.errors).toEqual([expect.objectContaining({ field: 'locationId' })]);
  });

  it('줄 피킹 지시서에는 쓸 수 없고, 품목 단위 지시서는 줄로 집을 수 없다', async () => {
    const lot = await fx.stock(mat, 'X', 50);
    const made = (await fx.create({ productionWarehouseId: prod.warehouseId, lines: [{ item: 'X', qty: 10, source: mat.warehouseId }] }).expect(201)).body.requests[0];
    const [byLine] = await fx.pickings(BigInt(made.materialIssueRequestId));
    expect((await pick(byLine.picking_order_id, lot, 409)).body).toMatchObject({ code: 'STATE_LOCKED' });

    const order = await itemLevelOrder([{ item: 'X', qty: 10 }]);
    const [line] = (await pick(order, lot, 200, { qty: 3 })).body.lines;
    expect((await post(`${order}/lines/${line.pickingLineId}:pick`, { pickedQty: 3 }).expect(409)).body).toMatchObject({ code: 'STATE_LOCKED' });
  });

  it('동시에 집어도 요청 수량을 넘지 않는다', async () => {
    const lots = [await fx.stock(mat, 'X', 10), await fx.stock(mat, 'X', 10)];
    const order = await itemLevelOrder([{ item: 'X', qty: 15 }]);

    await Promise.all(lots.map((lot) => pick(order, lot, 200)));

    expect((await linesOf(order)).map((line) => line.picked_qty.toNumber()).sort((a, b) => a - b)).toEqual([5, 10]);
  });

  /** 보충 요청과 그 품목 단위 지시서 — 지시서에는 줄이 없다. */
  async function itemLevelOrder(lines: { item: ItemKey; qty: number }[]): Promise<bigint> {
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-${++seq}`, request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT', status_code: 'REGISTERED',
        source_warehouse_id: mat.warehouseId, destination_location_id: prod.locationId, released_at: new Date(),
        material_issue_request_line: {
          create: lines.map((line, index) => ({ line_no: index + 1, item_id: fx.items[line.item], requested_qty: line.qty, uom_id: fx.ids.uom })),
        },
      },
    });
    const order = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-${seq}`, source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: made.material_issue_request_id,
        warehouse_id: mat.warehouseId, status_code: 'REGISTERED', item_level: true,
      },
    });
    return order.picking_order_id;
  }

  async function lotNo(lotId: bigint): Promise<string> {
    return (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId }, select: { lot_no: true } })).lot_no;
  }

  function post(path: string, body: object): request.Test {
    return request(app.getHttpServer())
      .post(`/api/logistics/picking-orders/${path}`)
      .set('Authorization', `Bearer ${pda}`)
      .set('X-Worker-No', WORKER_NO)
      .set('Idempotency-Key', randomUUID())
      .send({ businessDate: DAY, occurredAt: new Date().toISOString(), ...body });
  }

  const pick = async (order: bigint, lotId: bigint, status: number, extra: { qty?: number; locationId?: number } = {}): Promise<request.Response> =>
    post(`${order}:pick-item`, { lotNo: await lotNo(lotId), ...extra }).expect(status);

  function linesOf(order: bigint) {
    return prisma.picking_line.findMany({ where: { picking_order_id: order }, orderBy: { line_no: 'asc' } });
  }

  async function balance(lotId: bigint) {
    const row = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: lotId } });
    return { onHand: row.on_hand_qty.toNumber(), picked: row.picked_qty.toNumber(), available: row.available_qty?.toNumber() };
  }

  function responseContract() {
    const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
    const pointer = '/paths/~1logistics~1picking-orders~1{pickingOrderId}:pick-item/post/responses/200/content/application~1json/schema';
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const format of ['int64', 'int32', 'double', 'float']) ajv.addFormat(format, true);
    ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
    return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  }

  async function terminalToken(code: string, warehouseId: bigint): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1),
    });
  }
});
