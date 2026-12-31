/**
 * PDA 가 고른 구역 함께 보기(사용자 승인 2026-12-31) — 한 지시서를 나눠 집는 PDA 끼리 고른 구역을 보여 준다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `PZS${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;

interface Pda { id: number; token: string; workerNo: string }

describe('PDA 가 고른 구역 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let warehouseId: bigint;
  let destination: bigint;
  let order: bigint;
  let a: Pda;
  let b: Pda;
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
    await worker(WORKER_NO, fx.ids.p1);
    ({ warehouseId } = await fx.warehouse(fx.ids.p1, 'MAT'));
    ({ locationId: destination } = await fx.warehouse(fx.ids.p1, 'PROD'));
    [a, b] = [await terminal(fx.ids.p1), await terminal(fx.ids.p1)];
  });

  beforeEach(async () => {
    const made = await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-MIR-${++seq}`, request_type_code: 'REPLENISHMENT', replenishment_origin_code: 'DIRECT', status_code: 'REGISTERED',
        source_warehouse_id: warehouseId, destination_location_id: destination, released_at: new Date(),
        material_issue_request_line: { create: [{ line_no: 1, item_id: fx.items.X, requested_qty: 1, uom_id: fx.ids.uom }] },
      },
    });
    ({ picking_order_id: order } = await prisma.picking_order.create({
      data: {
        picking_type_code: 'MATERIAL', picking_order_no: `${PREFIX}-PK-${seq}`, source_document_type_code: 'MATERIAL_ISSUE_REQUEST',
        source_document_id: made.material_issue_request_id, warehouse_id: warehouseId, status_code: 'REGISTERED', item_level: true,
      },
    }));
  });

  afterAll(async () => {
    await fx.cleanup();
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: WORKER_NO } } });
    await app.close();
  });

  it('같은 사번이라도 PDA 마다 따로 보이고, 다시 보내면 덮어쓰고, 빈 배열이면 사라진다 — 지시서 버전은 그대로다', async () => {
    await save(a, ['K-45', 'K-47']);
    await save(b, ['K-50']);
    expect(await seen()).toEqual([
      { terminalId: a.id, workerNo: WORKER_NO, zones: ['K-45', 'K-47'] }, { terminalId: b.id, workerNo: WORKER_NO, zones: ['K-50'] },
    ]);

    await save(a, ['K-46']);
    await save(b, []);
    expect(await seen()).toEqual([{ terminalId: a.id, workerNo: WORKER_NO, zones: ['K-46'] }]);
    expect(await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: order } })).toMatchObject({ version_no: 1 });
  });

  it('마지막 저장 뒤 10분이 지나면 안 보이고, 다시 보내면 보인다', async () => {
    await save(a, ['K-45']);
    await age(9);
    expect(await seen()).toHaveLength(1);
    await age(11);
    expect(await seen()).toEqual([]);
    await save(a, ['K-45']);
    expect(await seen()).toHaveLength(1);
  });

  it('다른 공장 PDA 와 POP 은 저장하지 못한다', async () => {
    const other = await fx.plant('P2');
    await worker(`${WORKER_NO}2`, other);
    await save({ ...(await terminal(other)), workerNo: `${WORKER_NO}2` }, ['K-45'], 401);
    await save(await terminal(fx.ids.p1, 'POP'), ['K-45'], 401);
    expect(await seen()).toEqual([]);
  });

  const save = (pda: Pda, zones: string[], status = 204) =>
    request(app.getHttpServer()).put(`/api/logistics/picking-orders/${order}/my-zones`)
      .set('Authorization', `Bearer ${pda.token}`).set('X-Worker-No', pda.workerNo).send({ zones }).expect(status);

  async function seen(): Promise<unknown> {
    const { body } = await request(app.getHttpServer()).get(`/api/logistics/picking-orders/${order}`).set('Authorization', `Bearer ${b.token}`).expect(200);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/picking-orders/{pickingOrderId}');
    expect(validate(body) ? [] : validate.errors).toEqual([]);
    return body.zoneSelections;
  }

  const age = (minutes: number) => prisma.picking_zone_selection.updateMany({
    where: { picking_order_id: order }, data: { updated_at: new Date(Date.now() - minutes * 60_000) },
  });

  const worker = (workerNo: string, plantId: bigint) => prisma.worker.create({
    data: { worker_no: workerNo, worker_name: '자재 창고 작업자', business_unit_id: fx.ids.unit, plant_id: plantId, status_code: 'EMPLOYED' },
  });

  async function terminal(plantId: bigint, type = 'MOBILE'): Promise<Pda> {
    const row = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-T${++seq}`, plant_id: plantId, terminal_type_code: type, status_code: 'RUNNING' },
    });
    const id = Number(row.terminal_id);
    return { id, workerNo: WORKER_NO, token: app.get(JwtService).sign({ sub: id, typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plantId) }) };
  }
});
