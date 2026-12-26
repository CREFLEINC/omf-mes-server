/**
 * 자재 요청은 관리웹에서만 한다(사용자 결정 2026-12-26) — 생산 창고 PDA 의 요청 · 취소 · 요청 전 조회를 모두 거절한다.
 * 2026-12-25 에 연 PDA 자재 요청을 거둔 것이라, 그때 만든 요청의 작업자 이름은 그대로 보인다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `PDR${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;
const WORKER_NAME = '생산 창고 작업자';

describe('자재 요청은 관리웹에서만 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let pda: string;
  let workerId: bigint;
  let made: { materialIssueRequestId: number; versionNo: number };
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
    w.PROD = await fx.warehouse(fx.ids.p1, 'PROD');
    w.MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    await fx.department('D', [w.PROD.warehouseId]);
    await fx.stock(w.MAT, 'X', 100);
    workerId = (await prisma.worker.create({
      data: { worker_no: WORKER_NO, worker_name: WORKER_NAME, business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' },
    })).worker_id;
    pda = await terminalToken('T1', w.PROD.warehouseId);
    made = (await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'X', qty: 10 }] }).expect(201)).body.requests[0];
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  const refusals: [string, () => request.Test][] = [
    ['요청', () => request(app.getHttpServer()).post('/api/logistics/replenishment-requests').send({
      productionWarehouseId: Number(w.PROD.warehouseId), businessDate: '2026-11-05', lines: [{ itemId: Number(fx.items.X), requestedQty: 1 }],
    })],
    ['취소', () => request(app.getHttpServer()).post(`/api/logistics/material-issue-requests/${made.materialIssueRequestId}:cancel`).send({ versionNo: made.versionNo, reason: '잘못 요청함' })],
    ['요청 목록', () => request(app.getHttpServer()).get('/api/logistics/material-issue-requests')
      .query({ requestTypeCode: 'REPLENISHMENT', destinationWarehouseId: Number(w.PROD.warehouseId) })],
    ['보낼 수 있는 양', () => request(app.getHttpServer()).get('/api/logistics/material-issue-requests/free-stock')
      .query({ warehouseIds: String(w.MAT.warehouseId), itemIds: String(fx.items.X) })],
  ];

  it.each(refusals)('PDA 의 %s 은(는) 관리웹에서 하라고 거절하고, 아무것도 바뀌지 않는다', async (_name, call) => {
    const send = (language: string) => call()
      .set('Authorization', `Bearer ${pda}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID()).set('Accept-Language', language).expect(401);

    expect((await send('ko')).body.errors).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED', message: '자재 요청은 관리웹에서 해 주세요.' })]);
    expect((await send('vi')).body.errors[0].message).toBe('Vui lòng yêu cầu vật tư trên Web quản trị.');

    const requests = await prisma.material_issue_request.findMany({ where: { source_warehouse_id: w.MAT.warehouseId } });
    expect(requests.map((row) => [Number(row.material_issue_request_id), row.status_code])).toEqual([[made.materialIssueRequestId, 'REGISTERED']]);
  });

  it('요청 상세는 PDA 도 본다 — 생산창고 입고가 쓴다', async () => {
    await request(app.getHttpServer()).get(`/api/logistics/material-issue-requests/${made.materialIssueRequestId}`).set('Authorization', `Bearer ${pda}`).expect(200);
  });

  it('PDA 에서 냈던 요청은 요청한 작업자가 그대로 보인다', async () => {
    await prisma.material_issue_request.update({ where: { material_issue_request_id: made.materialIssueRequestId }, data: { requested_by: null, requested_worker_id: workerId } });

    const { body } = await request(app.getHttpServer()).get(`/api/logistics/material-issue-requests/${made.materialIssueRequestId}`).set('Cookie', fx.replenishmentCookie).expect(200);

    expect(body.materialIssueRequest).toMatchObject({ requestedBy: null, requestedWorkerNo: WORKER_NO, requestedWorkerName: WORKER_NAME });
  });

  async function terminalToken(code: string, warehouseId: bigint | null): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1),
    });
  }
});
