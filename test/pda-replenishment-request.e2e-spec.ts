/**
 * 생산 창고 PDA 의 자재 요청(사용자 결정 2026-12-25) — 생산 창고 작업자가 재고 조회에서 모자란 자재를 자재 창고에 바로 요청한다.
 * 관리웹 창고 보충 직접 요청과 같은 길(배포 · 피킹 지시 · 인계 알림)이고, 요청자만 계정이 아니라 작업자다.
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

const PREFIX = `PDR${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;
const WORKER_NAME = '생산 창고 작업자';

describe('생산 창고 PDA 의 자재 요청 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let pda: string;
  let materialPda: string;
  let pdaWithoutWarehouse: string;
  let workerId: bigint;
  const w: Record<string, Place> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    for (const key of ['PROD', 'PROD2', 'MAT']) w[key] = await fx.warehouse(fx.ids.p1, key);
    await prisma.warehouse.update({ where: { warehouse_id: w.MAT.warehouseId }, data: { warehouse_type_code: 'MATERIAL' } });
    await fx.department('D', [w.PROD.warehouseId, w.PROD2.warehouseId]);
    await fx.stock(w.MAT, 'X', 100);
    for (const production of [w.PROD, w.PROD2]) await fx.manage(production.warehouseId, 'X', w.MAT.warehouseId);
    workerId = (await prisma.worker.create({
      data: { worker_no: WORKER_NO, worker_name: WORKER_NAME, business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' },
    })).worker_id;
    pda = await terminalToken('T1', w.PROD.warehouseId);
    materialPda = await terminalToken('T2', w.MAT.warehouseId);
    pdaWithoutWarehouse = await terminalToken('T3', null);
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  it('생산 창고 PDA 가 요청하면 바로 배포되고(피킹 지시 · 인계 알림) 요청한 작업자가 남는다', async () => {
    const response = await create(pda, w.PROD.warehouseId, [{ item: 'X', qty: 10 }]).expect(201);

    const [made] = response.body.requests;
    expect(made).toMatchObject({
      requestTypeCode: 'REPLENISHMENT', replenishmentOriginCode: 'DIRECT', replenishmentStatus: 'DISPATCHED',
      sourceWarehouseId: Number(w.MAT.warehouseId), destinationWarehouseId: Number(w.PROD.warehouseId),
      requestedBy: null, requestedWorkerNo: WORKER_NO, requestedWorkerName: WORKER_NAME,
    });
    const validate = contractOf('/logistics/replenishment-requests', 'post', 201);
    expect(validate(response.body) ? [] : validate.errors).toEqual([]);
    expect(await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: made.materialIssueRequestId } }))
      .toMatchObject({ requested_worker_id: workerId, requested_by: null });
    const [picking] = await fx.pickings(BigInt(made.materialIssueRequestId));
    expect(picking).toMatchObject({ warehouse_id: w.MAT.warehouseId, status_code: 'REGISTERED' });
    expect(await prisma.notification_event.count({
      where: { event_type_code: 'MATERIAL_PICKING_REQUESTED', aggregate_type_code: 'PICKING_ORDER', aggregate_id: picking.picking_order_id },
    })).toBe(1);
  });

  it('요청 이력의 「만듦」·「배포」가 요청한 작업자 이름을 낸다', async () => {
    const made = (await create(pda, w.PROD.warehouseId, [{ item: 'X', qty: 5 }]).expect(201)).body.requests[0];

    const history = await request(app.getHttpServer())
      .get(`/api/logistics/material-issue-requests/${made.materialIssueRequestId}/history`).set('Cookie', fx.replenishmentCookie).expect(200);

    expect(history.body.items.map((item: { eventCode: string; actorName: string | null }) => [item.eventCode, item.actorName]).sort())
      .toEqual([['CREATED', WORKER_NAME], ['RELEASED', WORKER_NAME]]);
  });

  it('관리웹 요청은 지금처럼 계정이 요청자이고 작업자 칸은 비어 있다', async () => {
    const response = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'X', qty: 5 }] }).expect(201);

    expect(response.body.requests[0]).toMatchObject({
      requestedBy: Number(fx.ids.replenishmentUser), requestedWorkerNo: null, requestedWorkerName: null,
    });
  });

  it('자재 창고 PDA 와 창고가 지정되지 않은 PDA 는 401 이다', async () => {
    for (const token of [materialPda, pdaWithoutWarehouse]) {
      const refused = await create(token, w.PROD.warehouseId, [{ item: 'X', qty: 1 }]).expect(401);
      expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED', message: '생산 창고가 지정된 기기에서만 자재를 요청할 수 있습니다.' })]);
    }
  });

  it('다른 생산 창고로 받을 요청은 401 이다', async () => {
    const refused = await create(pda, w.PROD2.warehouseId, [{ item: 'X', qty: 1 }]).expect(401);
    expect(refused.body.errors).toEqual([expect.objectContaining({ message: '이 기기에 지정된 창고로 받을 자재만 요청할 수 있습니다.' })]);
  });

  it('PDA 가 보내는 자재 창고를 고르면 401 이다', async () => {
    const before = await prisma.material_issue_request.count({ where: { source_warehouse_id: w.MAT.warehouseId } });

    await create(pda, w.PROD.warehouseId, [{ item: 'X', qty: 1, source: w.MAT.warehouseId }]).expect(401);

    expect(await prisma.material_issue_request.count({ where: { source_warehouse_id: w.MAT.warehouseId } })).toBe(before);
  });

  function create(token: string, productionWarehouseId: bigint, lines: { item: ItemKey; qty: number; source?: bigint }[]): request.Test {
    return request(app.getHttpServer())
      .post('/api/logistics/replenishment-requests')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Worker-No', WORKER_NO)
      .set('Idempotency-Key', randomUUID())
      .send({
        productionWarehouseId: Number(productionWarehouseId),
        businessDate: '2026-11-05',
        lines: lines.map((line) => ({
          itemId: Number(fx.items[line.item]), requestedQty: line.qty,
          ...(line.source === undefined ? {} : { sourceWarehouseId: Number(line.source) }),
        })),
      });
  }

  function contractOf(path: string, method: string, status: number) {
    const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
    const pointer = `/paths/${path.replace(/\//g, '~1')}/${method}/responses/${status}/content/application~1json/schema`;
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    for (const format of ['int64', 'int32', 'double', 'float']) ajv.addFormat(format, true);
    ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
    return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
  }

  async function terminalToken(code: string, warehouseId: bigint | null): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1),
    });
  }
});
