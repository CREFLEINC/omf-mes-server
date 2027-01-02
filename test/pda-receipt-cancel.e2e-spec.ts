/**
 * 생산 창고 PDA 의 수령 취소(사용자 결정 2026-12-25) — 수량을 잘못 넣고 받은 수령을 받은 창고의 PDA 가 결재 없이 되돌린다.
 * 받은 양이 이동 중으로 돌아가는 규칙 자체는 `replenishment-in-transit.e2e-spec.ts` 가, 투입한 LOT 을 막는 것은
 * `logistics-picking-issue.e2e-spec.ts` 가 본다.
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
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const PREFIX = `PRC${randomUUID().slice(0, 6)}`;
const WORKER_NO = `${PREFIX}-WK`;
const COWORKER_NO = `${PREFIX}-WK2`;
const COWORKER_NAME = '다음 교대 작업자';
const NOT_MINE = '지금 작업 창고로 받은 수령만 취소할 수 있습니다.';

type Receipt = { shopfloorReceiptId: number; versionNo: number };

describe('생산 창고 PDA 의 수령 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const pda: Record<string, { token: string; terminalId: bigint }> = {};
  let coworkerId: bigint;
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
    const worker = (worker_no: string, worker_name: string) => prisma.worker.create({
      data: { worker_no, worker_name, business_unit_id: fx.ids.unit, plant_id: fx.ids.p1, status_code: 'EMPLOYED' },
    });
    await worker(WORKER_NO, '받은 작업자');
    coworkerId = (await worker(COWORKER_NO, COWORKER_NAME)).worker_id;
    pda.PROD = await terminal('T1', w.PROD.warehouseId);
    pda.PROD2 = await terminal('T2', w.PROD2.warehouseId);
    pda.MAT = await terminal('T3', w.MAT.warehouseId);
    pda.NONE = await terminal('T4', null);
  });

  afterAll(async () => {
    await prisma.audit_event.deleteMany({ where: { target_type_code: 'SHOPFLOOR_RECEIPT', terminal_id: { in: Object.values(pda).map((p) => p.terminalId) } } });
    await fx.cleanup();
    await app.close();
  });

  it('받은 사람이 아니어도 같은 창고 작업자가 수령을 취소하면 받은 양이 이동 중으로 돌아가고 취소한 작업자와 단말이 남는다', async () => {
    const issueId = await ship(10, w.PROD);
    const received = await receive('PROD', issueId);
    expect(await arrived(issueId)).toEqual({ AVAILABLE: 10 });

    const response = await expectOnceAfterFailure(prisma, sameKey(() => cancel('PROD', received)), 200);

    const issue = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId } });
    expect(response.body.shopfloorReceipt).toMatchObject({
      statusCode: 'CANCELLED', receivedByName: '받은 작업자', cancelledByName: COWORKER_NAME, cancelReason: '수량을 잘못 넣음', goodsIssueNo: issue.goods_issue_no,
    });
    expect(contractOf('/logistics/shopfloor-receipts/{shopfloorReceiptId}:cancel', 'post', 200)(response.body)).toBe(true);
    expect(await arrived(issueId)).toEqual({ IN_TRANSIT: 10 });
    const row = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: received.shopfloorReceiptId } });
    expect([row.cancelled_by, row.cancelled_worker_id]).toEqual([null, coworkerId]);
    const audit = await prisma.audit_event.findFirstOrThrow({
      where: { target_type_code: 'SHOPFLOOR_RECEIPT', target_id: row.shopfloor_receipt_id, event_type_code: 'CANCEL' },
    });
    expect([audit.terminal_id, (audit.after_value as { workerNo: string }).workerNo]).toEqual([pda.PROD.terminalId, COWORKER_NO]);
  });

  it('다른 창고의 PDA 와 창고가 지정되지 않은 PDA 는 401 이고 수령은 그대로다', async () => {
    const issueId = await ship(10, w.PROD);
    const received = await receive('PROD', issueId);

    for (const who of ['PROD2', 'MAT', 'NONE']) {
      const refused = await cancel(who, received).expect(401);
      expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'PERMISSION_DENIED', message: NOT_MINE })]);
    }

    const row = await prisma.shopfloor_receipt.findUniqueOrThrow({ where: { shopfloor_receipt_id: received.shopfloorReceiptId } });
    expect(row.status_code).toBe('REGISTERED');
    expect(await arrived(issueId)).toEqual({ AVAILABLE: 10 });
  });

  it('도착 창고로 거르면 자기 창고로 받은 수령만 출고번호와 함께 나오고, 다른 창고를 물으면 401 이다', async () => {
    const mine = await receive('PROD', await ship(10, w.PROD));
    const otherIssueId = await ship(10, w.PROD2);
    const other = await receive('PROD2', otherIssueId);
    const list = (who: string, query: Record<string, unknown>) => request(app.getHttpServer())
      .get('/api/logistics/shopfloor-receipts').query({ size: 100, ...query }).set('Authorization', `Bearer ${pda[who].token}`);

    const listed = await list('PROD', { destinationWarehouseId: Number(w.PROD.warehouseId) }).expect(200);

    const items = listed.body.items as { shopfloorReceiptId: number; goodsIssueId: number; goodsIssueNo: string; destinationLocationId: number }[];
    expect(contractOf('/logistics/shopfloor-receipts', 'get', 200)(listed.body)).toBe(true);
    expect(items.find((item) => item.shopfloorReceiptId === mine.shopfloorReceiptId)).toMatchObject({ receivedByName: '받은 작업자' });
    expect(items.map((item) => item.shopfloorReceiptId)).not.toContain(other.shopfloorReceiptId);
    const destinations = await prisma.location.findMany({ where: { location_id: { in: items.map((item) => BigInt(item.destinationLocationId)) } } });
    expect(new Set(destinations.map((location) => location.warehouse_id))).toEqual(new Set([w.PROD.warehouseId]));
    const numbers = await prisma.goods_issue.findMany({ where: { goods_issue_id: { in: items.map((item) => BigInt(item.goodsIssueId)) } } });
    expect(Object.fromEntries(items.map((item) => [item.goodsIssueId, item.goodsIssueNo])))
      .toEqual(Object.fromEntries(numbers.map((issue) => [Number(issue.goods_issue_id), issue.goods_issue_no])));

    for (const who of ['PROD', 'NONE']) {
      const refused = await list(who, { destinationWarehouseId: Number(w.PROD2.warehouseId) }).expect(401);
      expect(refused.body.errors).toEqual([expect.objectContaining({ message: '지금 작업 창고로 받은 수령만 볼 수 있습니다.' })]);
    }
    // 조건을 안 보내는 옛 조회(출고로 찾기)는 그대로 단말 공장 범위다 — 자재 창고 PDA 가 자기가 보낸 출고의 수령을 본다.
    const byIssue = await list('MAT', { goodsIssueId: Number(otherIssueId) }).expect(200);
    expect((byIssue.body.items as { shopfloorReceiptId: number }[]).map((item) => item.shopfloorReceiptId)).toEqual([other.shopfloorReceiptId]);
  });

  /** 보충 요청 → 피킹 → 출고 확정(이동 중). 출고 id 를 낸다. */
  async function ship(qty: number, production: Place): Promise<bigint> {
    const made = await fx.create({ productionWarehouseId: production.warehouseId, lines: [{ item: 'X', qty, source: w.MAT.warehouseId }] }).expect(201);
    const id = BigInt(made.body.requests[0].materialIssueRequestId);
    await fx.pick(id, qty);
    return BigInt((await fx.issue(id, qty)).body.goodsIssue.goodsIssueId as number);
  }

  /** PDA(M-01-09)가 출고 수량 그대로 받는다 — 받는 작업자는 `WORKER_NO`. */
  async function receive(who: string, goodsIssueId: bigint): Promise<Receipt> {
    const issue = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: goodsIssueId }, include: { goods_issue_line: true } });
    const now = new Date().toISOString();
    const response = await request(app.getHttpServer())
      .post('/api/logistics/shopfloor-receipts')
      .set('Authorization', `Bearer ${pda[who].token}`).set('X-Worker-No', WORKER_NO).set('Idempotency-Key', randomUUID())
      .send({
        goodsIssueId: Number(goodsIssueId), destinationLocationId: Number(issue.destination_id), businessDate: '2026-11-06', receivedAt: now, occurredAt: now,
        lines: issue.goods_issue_line.map((line) => ({
          goodsIssueLineId: Number(line.goods_issue_line_id), itemId: Number(line.item_id), lotId: Number(line.lot_id), uomId: Number(line.uom_id),
          issuedQty: line.issue_qty.toNumber(), receivedQty: line.issue_qty.toNumber(),
        })),
      })
      .expect(201);
    return response.body.shopfloorReceipt as Receipt;
  }

  /** 취소는 받은 사람이 아닌 다음 교대 작업자가 한다. */
  function cancel(who: string, receipt: Receipt): request.Test {
    return request(app.getHttpServer())
      .post(`/api/logistics/shopfloor-receipts/${receipt.shopfloorReceiptId}:cancel`)
      .set('Authorization', `Bearer ${pda[who].token}`).set('X-Worker-No', COWORKER_NO).set('Idempotency-Key', randomUUID())
      .send({ versionNo: receipt.versionNo, cancelReason: '수량을 잘못 넣음' });
  }

  /** 그 출고의 LOT 이 생산 창고에 어떤 재고 상태로 얼마 있는지. */
  async function arrived(goodsIssueId: bigint): Promise<Record<string, number>> {
    const lines = await prisma.goods_issue_line.findMany({ where: { goods_issue_id: goodsIssueId }, select: { lot_id: true } });
    const rows = await prisma.inventory_balance.findMany({
      where: { lot_id: { in: lines.map((line) => line.lot_id) }, warehouse: { warehouse_type_code: 'PRODUCTION' }, on_hand_qty: { gt: 0 } },
    });
    return Object.fromEntries(rows.map((row) => [row.inventory_status_code, row.on_hand_qty.toNumber()]));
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

  async function terminal(code: string, warehouseId: bigint | null): Promise<{ token: string; terminalId: bigint }> {
    const row = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    const token = app.get(JwtService).sign({
      sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(fx.ids.p1),
    });
    return { token, terminalId: row.terminal_id };
  }
});
