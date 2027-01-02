/** 생산창고 입고 스캔 조회(M-01-09 · 사용자 승인 2027-01-02) — 번호 하나로 입고할 출고 후보를 한 번에 준다. */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `SRL${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;

interface Lookup {
  lot: { lotId: number; lotNo: string } | null;
  candidates: {
    goodsIssue: { goodsIssueId: number; goodsIssueNo: string; statusCode: string; destinationWarehouse: { warehouseId: number } };
    lines: { goodsIssueLineId: number; lotId: number; receivedQty: number; remainingQty: number }[];
    materialIssueRequest: Record<string, unknown> | null;
  }[];
}

describe('생산창고 입고 스캔 조회 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let PROD: Place;
  let MAT: Place;
  const token: Record<string, string> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1');
    fx.ids.p2 = await fx.plant('P2');
    PROD = await fx.warehouse(fx.ids.p1, 'PROD');
    MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    const other = await fx.warehouse(fx.ids.p2, 'FAR');
    await fx.department('D', [PROD.warehouseId]);
    for (const item of ['X', 'Y'] as const) await fx.stock(MAT, item, 1000);
    await fx.manage(PROD.warehouseId, 'X', MAT.warehouseId);
    await prisma.worker.create({ data: { worker_no: WORKER_NO, worker_name: '받는 사람', business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' } });
    token.PROD = await terminal('T1', fx.ids.p1, PROD.warehouseId);
    token.MAT = await terminal('T2', fx.ids.p1, MAT.warehouseId);
    token.OTHER_PLANT = await terminal('T3', fx.ids.p2, other.warehouseId);
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  it('⭐ LOT 하나가 출고 여러 건에 걸리면 받을 것이 남은 출고를 모두 준다 — 다 받았거나 취소한 출고는 LOT 으로는 안 나오고 출고번호 · 출고 줄 번호로는 나온다', async () => {
    const [full, partial, waiting, cancelled] = [await ship(5), await ship(10), await ship(7), await ship(3)];
    await receive(full, 5);
    await receive(partial, 4);
    await prisma.goods_issue.update({ where: { goods_issue_id: cancelled.id }, data: { status_code: 'CANCELLED' } });
    // 일부 출고는 LOT 을 나누므로, 돌아왔다 다시 나간 LOT 처럼 한 LOT 을 가리키게 맞춘다.
    await prisma.goods_issue_line.updateMany({
      where: { goods_issue_id: { in: [full.id, partial.id, waiting.id, cancelled.id] } }, data: { lot_id: partial.lotId },
    });

    const lotNo = partial.lotNo;
    const body = await lookup({ code: lotNo });
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/shopfloor-receipts:lookup');
    expect([validate(body), validate.errors ?? []]).toEqual([true, []]);
    expect(body.lot?.lotNo).toBe(lotNo);
    expect(body.candidates.map((c) => [c.goodsIssue.goodsIssueId, c.lines.map((line) => [line.receivedQty, line.remainingQty])]))
      .toEqual([[Number(partial.id), [[4, 6]]], [Number(waiting.id), [[0, 7]]]]);
    const made = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: partial.requestId } });
    expect(body.candidates[0].materialIssueRequest).toEqual({
      issueRequestNo: made.issue_request_no, requestTypeCode: 'REPLENISHMENT', workOrderId: null, workOrderNo: null,
      destinationLocationId: Number(made.destination_location_id),
    });

    for (const issue of [full, cancelled]) {
      for (const query of [{ code: issue.no }, { goodsIssueLineId: issue.lineId }, { goodsIssueLineId: 1, code: issue.no }]) {
        const found = await lookup(query);
        expect([found.lot, found.candidates.map((c) => c.goodsIssue.goodsIssueNo)]).toEqual([null, [issue.no]]);
      }
    }
    // 다른 창고로 간 출고도 준다 — PDA 가 「다른 창고 출고」라고 안내한다.
    expect((await lookup({ code: waiting.no }, 'MAT')).candidates[0].goodsIssue.destinationWarehouse.warehouseId).toBe(Number(PROD.warehouseId));
  });

  it('⭐ 없는 번호는 lot 이 null 이고, 받을 출고가 없는 LOT 은 lot 만 있다', async () => {
    expect(await lookup({ code: `${PREFIX}-NONE` })).toEqual({ lot: null, candidates: [] });
    const idle = (await prisma.lot.findFirstOrThrow({ where: { item_id: fx.items.Y, plant_id: fx.ids.p1 } })).lot_no;
    expect(await lookup({ code: idle })).toEqual({ lot: { lotId: expect.any(Number), lotNo: idle }, candidates: [] });
  });

  it('⭐ 다른 공장 단말에는 LOT 도 출고도 없는 번호다', async () => {
    const issue = await ship(2);
    for (const query of [{ code: issue.lotNo }, { code: issue.no }, { goodsIssueLineId: issue.lineId }]) {
      expect(await lookup(query, 'OTHER_PLANT')).toEqual({ lot: null, candidates: [] });
    }
  });

  it('번호를 하나도 안 보내면 400 이다', async () => {
    const response = await get({}, 'PROD').expect(400);
    expect(response.body.errors).toEqual([expect.objectContaining({ field: 'code', code: 'REQUIRED' })]);
  });

  const get = (query: object, who: string) =>
    request(app.getHttpServer()).get('/api/logistics/shopfloor-receipts:lookup').query(query).set('Authorization', `Bearer ${token[who]}`);
  const lookup = async (query: object, who = 'PROD') => (await get(query, who).expect(200)).body as Lookup;

  async function ship(qty: number) {
    const made = await fx.create({ productionWarehouseId: PROD.warehouseId, lines: [{ item: 'X', qty, source: MAT.warehouseId }] }).expect(201);
    const requestId = BigInt(made.body.requests[0].materialIssueRequestId);
    await fx.pick(requestId, qty);
    const id = BigInt((await fx.issue(requestId, qty)).body.goodsIssue.goodsIssueId as number);
    const row = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id }, include: { goods_issue_line: { include: { lot: true } } } });
    const [line] = row.goods_issue_line;
    return { id, requestId, no: row.goods_issue_no, lineId: Number(line.goods_issue_line_id), lotId: line.lot_id, lotNo: line.lot.lot_no };
  }

  async function receive(issue: { id: bigint }, qty: number): Promise<void> {
    const row = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issue.id }, include: { goods_issue_line: true } });
    const now = new Date().toISOString();
    await request(app.getHttpServer()).post('/api/logistics/shopfloor-receipts')
      .set('Authorization', `Bearer ${token.PROD}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID())
      .send({
        goodsIssueId: Number(issue.id), destinationLocationId: Number(row.destination_id), businessDate: '2026-11-06', receivedAt: now, occurredAt: now,
        lines: row.goods_issue_line.map((line) => ({
          goodsIssueLineId: Number(line.goods_issue_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), uomId: Number(line.uom_id),
          issuedQty: Number(line.issue_qty), receivedQty: qty, ...(qty === Number(line.issue_qty) ? {} : { varianceReasonCode: 'MISPLACED' }),
        })),
      }).expect(201);
  }

  async function terminal(code: string, plantId: bigint, warehouseId: bigint): Promise<string> {
    const row = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: plantId, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return app.get(JwtService).sign({ sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(plantId) });
  }
});
