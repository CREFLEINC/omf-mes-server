/**
 * 피처 014 S3 — 자재 관리 LOT 을 P/O 몫만큼 조회 때 만든다(omf-all-around#349 · T009·T010·T020·T029·T043).
 * POP(P-01-01)은 단말 토큰(작업자 없음 — 조회다), 웹(W-01-14)은 세션 계정으로 부른다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { PERMISSIONS } from '../src/common/permissions/permissions';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  closeInboundLotFixture, idempotencyKey, issueMaterialLots, receiveBody, receiveScan, terminalAuth, type InboundLotFixture,
} from './support/inbound-lot-fixture';

const PREFIX = 'E14PC';
const TZ = 'Asia/Ho_Chi_Minh';
const WORKER_NO = `${PREFIX}-W1`;
const LOTS = '/api/logistics/material-lots';
const PAIRS = '/api/logistics/material-lot-pairs';
const SUPPLIERS = '/api/logistics/material-lot-suppliers';
const LOOKUP = '/api/logistics/material-lots/lookup';
const LINES = '/api/logistics/material-lot-purchase-order-lines';
const BATCHES = '/api/logistics/material-lot-batches';
const ISSUES = '/api/app/document-issues';
const VOID = '/api/trace/lots:void';
const INBOUND_LOTS = '/api/logistics/inbound-lots';
const RECEIVE = '/api/logistics/inbound-lots:receive';
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const YYMMDD = TODAY.replace(/-/g, '').slice(2);

const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(contract, 'contract');
const schemaOf = (path: string): ValidateFunction => ajv.compile({
  $ref: `contract#/paths/${path.replace(/\//g, '~1')}/get/responses/200/content/application~1json/schema`,
});
function expectShape(path: string, body: unknown): void {
  const validate = schemaOf(path);
  validate(body);
  expect(validate.errors ?? []).toEqual([]);
}

interface Row {
  lotId: number;
  lotNo: string;
  seq: number;
  lotQty: number;
  uomCode: string;
  package: { uomId: number; uomCode: string; count: number; qtyPerPackage: number } | null;
  creationModeCode: 'AUTO' | 'MANUAL';
  purchaseOrderLine: { purchaseOrderLineId: number; purchaseOrderNo: string; lineNo: number } | null;
  lifecycleStatusCode: string;
  lastLabelIssue: { issueSeq: number; issuedAt: string; printOutcome: string } | null;
  receivedAt: string | null;
  voidedAt: string | null;
}

interface LotsBody {
  items: Row[];
  page: { page: number; size: number; total: number };
  generation: { status: string; createdNow: number; creatableRemaining: number } | null;
}

describe('피처 014 S3 — 자재 관리 LOT P/O 미리 생성 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let cookie: string;
  let narrowCookie: string;
  let popToken: string;
  let foreignPopToken: string;
  let mobileToken: string;
  let fx: InboundLotFixture;
  const ids: Record<string, bigint> = {};
  const keys = new Set<string>();
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    await cleanup();
    await makeMasters();
    cookie = await makeUser('ALL', PERMISSIONS.map((permission) => permission.code));
    narrowCookie = await makeUser('NARROW', ['W-01-01']);
    popToken = await terminalToken(ids.plant, 'POP');
    foreignPopToken = await terminalToken(ids.foreignPlant, 'POP');
    mobileToken = await terminalToken(ids.plant, 'MOBILE');
    fx = { app, issuer: terminalAuth(popToken, WORKER_NO), receiver: terminalAuth(mobileToken, WORKER_NO), businessDate: TODAY, keys };
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  const lotNo = (item: string, qty: number, serial: number): string =>
    `${PREFIX}-${item}|${String(qty)}|${YYMMDD}|${PREFIX}-S|${String(serial).padStart(4, '0')}`;

  it('Q1 US1-1·3·6 고르면 라인마다 100·100·50(패키징 5×10) / 100 이 미출력에 선다 — AUTO 묶음·몫 기록·번호·패키징 복사', async () => {
    const first = await makeOrder(ids.itemA, '2026-11-01', [250]);
    const second = await makeOrder(ids.itemA, '2026-11-05', [100]);
    const response = await lotsOf(ids.itemA, 'UNPRINTED', 1, 20).expect(200);
    expectShape('/logistics/material-lots', response.body);
    const body = response.body as LotsBody;

    expect(body.generation).toEqual({ status: 'OK', createdNow: 4, creatableRemaining: 0 });
    expect(body.page).toEqual({ page: 1, size: 20, total: 4 });
    expect(body.items.map((row) => [row.seq, row.lotQty, row.package?.count, row.package?.qtyPerPackage, row.package?.uomCode])).toEqual([
      [1, 100, 10, 10, 'BOX'], [2, 100, 10, 10, 'BOX'], [3, 50, 5, 10, 'BOX'], [4, 100, 10, 10, 'BOX'],
    ]);
    expect(body.items.map((row) => row.lotNo)).toEqual([lotNo('A', 100, 1), lotNo('A', 100, 2), lotNo('A', 50, 1), lotNo('A', 100, 3)]);
    expect(body.items.map((row) => row.purchaseOrderLine?.purchaseOrderLineId)).toEqual([
      first.lineIds[0], first.lineIds[0], first.lineIds[0], second.lineIds[0],
    ].map(Number));
    expect(body.items.every((row) => row.creationModeCode === 'AUTO' && row.uomCode === 'EA' && row.lastLabelIssue === null)).toBe(true);

    const batches = await prisma.material_lot_batch.findMany({ where: { item_id: ids.itemA }, orderBy: { material_lot_batch_id: 'asc' } });
    expect(batches.map((batch) => [batch.creation_mode_code, Number(batch.lot_qty), batch.lot_count, batch.created_channel_code, batch.created_worker_id]))
      .toEqual([['AUTO', 100, 2, 'POP', null], ['AUTO', 50, 1, 'POP', null], ['AUTO', 100, 1, 'POP', null]]);
    const plans = await prisma.material_lot_po_plan.findMany({ where: { lot_id: { in: body.items.map((row) => BigInt(row.lotId)) } } });
    expect(plans).toHaveLength(4);
  });

  it('Q1 US1-6 라인 245 → 나머지 45 는 올리지 않는다(패키징 없는 LOT) — 다음 라인 몫 100 도 그대로(사용자 2026-12-02)', async () => {
    await makeOrder(ids.itemA2, '2026-11-01', [245]);
    await makeOrder(ids.itemA2, '2026-11-05', [100]);
    const body = (await lotsOf(ids.itemA2, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(body.items.map((row) => [row.lotQty, row.package?.count ?? null])).toEqual([[100, 10], [100, 10], [45, null], [100, 10]]);
  });

  it('Q1 US5-3 T047 봉지당 양 소수 — 기본크기 2.5·패키징 5 에 남은 6.3 → 2.5(0.5×5)·2.5·1.3(올리지 않음 · 패키징 없음)', async () => {
    await makeOrder(ids.itemQ, '2026-11-01', [6.3]);
    const body = (await lotsOf(ids.itemQ, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(body.generation).toMatchObject({ status: 'OK', createdNow: 3 });
    expect(body.items.map((row) => [row.lotQty, row.package?.count ?? null, row.package?.qtyPerPackage ?? null]))
      .toEqual([[2.5, 5, 0.5], [2.5, 5, 0.5], [1.3, null, null]]);
    expect(body.items.map((row) => row.lotNo)).toEqual([lotNo('Q', 2.5, 1), lotNo('Q', 2.5, 2), lotNo('Q', 1.3, 1)]);
    const lots = await prisma.lot.findMany({ where: { item_id: ids.itemQ }, orderBy: { lot_id: 'asc' } });
    expect(lots.map((lot) => [Number(lot.initial_qty), lot.package_count, lot.qty_per_package?.toNumber() ?? null]))
      .toEqual([[2.5, 5, 0.5], [2.5, 5, 0.5], [1.3, null, null]]);
  });

  it('Q2 US1-2 다시 골라도 새로 만들지 않는다 — 같은 LOT·같은 차례', async () => {
    const before = (await lotsOf(ids.itemA, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    const again = (await webLots(ids.itemA, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(again.generation).toEqual({ status: 'OK', createdNow: 0, creatableRemaining: 0 });
    expect(again.items.map((row) => row.lotId)).toEqual(before.items.map((row) => row.lotId));
  });

  it('Q2 US2-4 SC-002 같은 조합을 동시에 5번 골라도 몫(1,000)보다 많이 만들지 않는다', async () => {
    await makeOrder(ids.itemP, '2026-11-01', [1000]);
    const responses = await Promise.all(Array.from({ length: 5 }, () => lotsOf(ids.itemP, 'UNPRINTED', 1, 20)));
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
    const lots = await prisma.lot.findMany({ where: { item_id: ids.itemP, lifecycle_status_code: 'WAITING' } });
    expect(lots).toHaveLength(10);
    expect(lots.reduce((sum, lot) => sum + Number(lot.initial_qty), 0)).toBe(1000);
    expect(new Set(lots.map((lot) => lot.lot_no)).size).toBe(10);
  });

  it('Q4 US1-4 기본값 없는 품목 → 상태는 NO_DEFAULT, 미출력에 줄마다 남은 양 전체가 LOT 하나(AUTO · 패키징 없음) — [만들기]로 만든 LOT 도 함께 보인다(사용자 2026-12-02)', async () => {
    const order = await makeOrder(ids.itemB, '2026-11-01', [300, 120]);
    const response = await lotsOf(ids.itemB, 'UNPRINTED', 1, 20).expect(200);
    expectShape('/logistics/material-lots', response.body);
    const auto = response.body as LotsBody;
    expect(auto.generation).toEqual({ status: 'NO_DEFAULT', createdNow: 2, creatableRemaining: 0 });
    expect(auto.items.map((row) => [row.seq, row.lotQty, row.package, row.creationModeCode, row.purchaseOrderLine?.purchaseOrderLineId])).toEqual([
      [1, 300, null, 'AUTO', Number(order.lineIds[0])], [2, 120, null, 'AUTO', Number(order.lineIds[1])],
    ]);
    expect(auto.items.map((row) => row.lotNo)).toEqual([lotNo('B', 300, 1), lotNo('B', 120, 1)]);
    // 다시 골라도 더 만들지 않는다 — 줄의 남은 양을 그 줄 LOT 이 덮었다.
    const again = (await lotsOf(ids.itemB, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(again.generation).toEqual({ status: 'NO_DEFAULT', createdNow: 0, creatableRemaining: 0 });
    expect(again.items.map((row) => row.lotId)).toEqual(auto.items.map((row) => row.lotId));

    await request(app.getHttpServer()).post(BATCHES).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send({
      plantId: Number(ids.plant), supplierId: Number(ids.supplier), itemId: Number(ids.itemB), lotQty: 30, package: null, lotCount: 2,
      businessDate: TODAY, occurredAt: new Date().toISOString(),
    }).expect(201);
    const manual = (await lotsOf(ids.itemB, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(manual.generation).toEqual({ status: 'NO_DEFAULT', createdNow: 0, creatableRemaining: 0 });
    expect(manual.items.map((row) => [row.seq, row.lotQty, row.creationModeCode, row.purchaseOrderLine === null])).toEqual([
      [1, 300, 'AUTO', false], [2, 120, 'AUTO', false], [3, 30, 'MANUAL', true], [4, 30, 'MANUAL', true],
    ]);
    expect(manual.page.total).toBe(4);
  });

  it('Q5 US1-5 기본값은 있는데 P/O 가 없으면 NO_OPEN_PO, 환산이 없으면 상태는 NO_CONVERSION 이고 줄의 남은 양 전체가 LOT 하나(사용자 2026-12-02)', async () => {
    const none = (await lotsOf(ids.itemN, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(none).toMatchObject({ items: [], generation: { status: 'NO_OPEN_PO', createdNow: 0, creatableRemaining: 0 } });
    await makeOrder(ids.itemC, '2026-11-01', [100]);
    const conversion = (await lotsOf(ids.itemC, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(conversion.generation).toEqual({ status: 'NO_CONVERSION', createdNow: 1, creatableRemaining: 0 });
    expect(conversion.items.map((row) => [row.lotQty, row.uomCode, row.package, row.creationModeCode])).toEqual([[100, 'EA', null, 'AUTO']]);
  });

  it('Q14 US1-7 SC-004 품목 기본값을 바꿔도 만든 LOT 은 그대로, 새 몫부터 새 값', async () => {
    await makeOrder(ids.itemH, '2026-11-01', [300]);
    const first = (await lotsOf(ids.itemH, 'UNPRINTED', 1, 1).expect(200)).body as LotsBody;
    expect(first).toMatchObject({ page: { total: 3 }, generation: { createdNow: 1, creatableRemaining: 2 } });
    await prisma.item.update({ where: { item_id: ids.itemH }, data: { default_production_lot_size: 50, default_package_count: 5 } });

    const rest = (await lotsOf(ids.itemH, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(rest.items.map((row) => [row.lotQty, row.package?.count, row.package?.qtyPerPackage])).toEqual([
      [100, 10, 10], [50, 5, 10], [50, 5, 10], [50, 5, 10], [50, 5, 10],
    ]);
    expect(rest.items[0].lotId).toBe(first.items[0].lotId);
  });

  it('Q10 FR-009 출력 2·미출력 3 뒤 P/O 감량 → 아무것도 폐기하지 않고 더 만들지 않는다, 알림 칸도 없다', async () => {
    const order = await makeOrder(ids.itemE, '2026-11-01', [500]);
    const made = (await lotsOf(ids.itemE, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    for (const row of made.items.slice(0, 2)) await print(row.lotId);
    await prisma.purchase_order_line.update({ where: { purchase_order_line_id: order.lineIds[0] }, data: { ordered_qty: 200 } });

    const after = (await lotsOf(ids.itemE, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(after.generation).toEqual({ status: 'OK', createdNow: 0, creatableRemaining: 0 });
    expect(after.items).toHaveLength(3);
    const lots = await prisma.lot.findMany({ where: { item_id: ids.itemE } });
    expect(lots.map((lot) => lot.lifecycle_status_code)).toEqual(['WAITING', 'WAITING', 'WAITING', 'WAITING', 'WAITING']);
  });

  describe('받기·마감·폐기', () => {
    let lines: bigint[];
    let made: Row[];

    beforeAll(async () => {
      lines = [(await makeOrder(ids.itemF, '2026-11-01', [200])).lineIds[0], (await makeOrder(ids.itemF, '2026-11-05', [100])).lineIds[0]];
      made = ((await lotsOf(ids.itemF, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items;
    });

    it('Q11 자동 LOT 을 받은 뒤(마감 전) 다시 골라도 그 몫을 다시 만들지 않는다', async () => {
      expect(made.map((row) => row.lotQty)).toEqual([100, 100, 100]);
      // 뒤 라인 몫 LOT 부터 받는다 — 받은 LOT 은 마감 전에도 자기 라인 몫이다.
      await print(made[2].lotId);
      await print(made[1].lotId);
      await receiveScan(fx, { lotId: made[2].lotId });
      await receiveScan(fx, { lotId: made[1].lotId });

      const after = (await lotsOf(ids.itemF, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
      expect(after.generation).toEqual({ status: 'OK', createdNow: 0, creatableRemaining: 0 });
      expect(after.items.map((row) => row.lotId)).toEqual([made[0].lotId]);
    });

    it('Q9b 입하된 LOT 탭은 입하 마감 전까지만 — 받은 뒤(마감 전)에는 보인다', async () => {
      const received = (await lotsOf(ids.itemF, 'RECEIVED', 1, 20).expect(200)).body as LotsBody;
      expect(received.items.map((row) => row.lotId).sort()).toEqual([made[1].lotId, made[2].lotId].sort());
      expect(received.page.total).toBe(2);
      expect(received.items.every((row) => row.receivedAt !== null && row.lifecycleStatusCode === 'ACTIVE')).toBe(true);
    });

    it('Q12 FR-020 입하 마감 → 받은 양은 LOT 의 P/O 라인으로 배정된다(사용자 2026-12-01), 다시 골라도 몫 합이 맞다(중복·누락 없음)', async () => {
      const inbound = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(made[1].lotId) } });
      const closed = await closeInboundLotFixture(fx, Number(inbound.inbound_lot_id));
      // 받은 둘은 11-01 라인 몫 100 과 11-05 라인 몫 100 — 발주일 순이면 11-01 라인에 200 이 다 간다.
      expect(closed.poAllocations.map((allocation) => [allocation.purchaseOrderLineId, allocation.qty])).toEqual([[Number(lines[0]), 100], [Number(lines[1]), 100]]);
      const received = await prisma.purchase_order_line.findMany({ where: { purchase_order_line_id: { in: lines } }, orderBy: { purchase_order_line_id: 'asc' } });
      expect(received.map((line) => Number(line.received_qty))).toEqual([100, 100]);

      const after = (await lotsOf(ids.itemF, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
      expect(after.generation).toMatchObject({ createdNow: 0, creatableRemaining: 0 });
      const waiting = await prisma.lot.findMany({ where: { item_id: ids.itemF, lifecycle_status_code: 'WAITING' } });
      expect(waiting.reduce((sum, lot) => sum + Number(lot.initial_qty), 0) + 200).toBe(300);

      // 입하 마감하면 입하된 LOT 탭에서 빠진다(사용자 2026-11-24). 번호 스캔 찾기는 그대로 찾는다(Q19).
      const receivedAfterClose = (await lotsOf(ids.itemF, 'RECEIVED', 1, 20).expect(200)).body as LotsBody;
      expect(receivedAfterClose.items).toEqual([]);
      expect(receivedAfterClose.page.total).toBe(0);
    });

    it('Q13 자동 LOT 을 폐기하면 다시 고를 때 새 번호로 그 몫이 생긴다', async () => {
      await request(app.getHttpServer()).post(VOID).set('Cookie', cookie).set('Idempotency-Key', randomUUID())
        .send({ lotIds: [made[0].lotId] }).expect(200);
      const after = (await lotsOf(ids.itemF, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
      expect(after.generation).toMatchObject({ createdNow: 1, creatableRemaining: 0 });
      expect(after.items).toHaveLength(1);
      expect(after.items[0].lotNo).not.toBe(made[0].lotNo);
      expect(after.items[0].lotNo).toBe(lotNo('F', 100, 4));
    });

    it('Q9 US4-2·3·4 탭 넷 — 출력됨(입하 전)·입하된·폐기, 다른 탭 요청은 만들지 않는다', async () => {
      // 입하된 LOT 탭 내용은 Q9b(마감 전)·Q12(마감 뒤 빠짐)에서 본다 — 여기는 모양과 만들지 않음만.
      const received = (await lotsOf(ids.itemF, 'RECEIVED', 1, 20).expect(200)).body as LotsBody;
      expectShape('/logistics/material-lots', received);
      expect(received.generation).toBeNull();

      const voided = (await lotsOf(ids.itemF, 'VOIDED', 1, 20).expect(200)).body as LotsBody;
      expect(voided.items.map((row) => [row.lotId, row.voidedAt !== null])).toEqual([[made[0].lotId, true]]);

      const printedE = (await lotsOf(ids.itemE, 'PRINTED', 1, 20).expect(200)).body as LotsBody;
      expect(printedE.items).toHaveLength(2);
      expect(printedE.page.total).toBe(2);
      // 마지막 발행 최근 순 — 나중에 찍은 것이 먼저.
      const issued = printedE.items.map((row) => row.lastLabelIssue?.issuedAt as string);
      expect([...issued].sort().reverse()).toEqual(issued);
      const unprintedE = (await lotsOf(ids.itemE, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
      expect(unprintedE.items.map((row) => row.seq)).toEqual([1, 2, 3]);

      await makeOrder(ids.itemI, '2026-11-01', [300]);
      for (const tab of ['PRINTED', 'RECEIVED', 'VOIDED']) await lotsOf(ids.itemI, tab, 1, 20).expect(200);
      expect(await prisma.lot.count({ where: { item_id: ids.itemI } })).toBe(0);
    });

    it('Q19 US4-5 번호 스캔 찾기 — 맞는 조합·탭, 다른 공장·없는 번호는 404', async () => {
      const printedE = (await lotsOf(ids.itemE, 'PRINTED', 1, 20).expect(200)).body as LotsBody;
      const unprintedA = (await lotsOf(ids.itemA, 'UNPRINTED', 1, 1).expect(200)).body as LotsBody;
      for (const [no, tab, item] of [
        [unprintedA.items[0].lotNo, 'UNPRINTED', ids.itemA], [printedE.items[0].lotNo, 'PRINTED', ids.itemE],
        [made[1].lotNo, 'RECEIVED', ids.itemF], [made[0].lotNo, 'VOIDED', ids.itemF],
      ] as const) {
        const response = await popGet(LOOKUP).query({ plantId: Number(ids.plant), lotNo: no }).expect(200);
        expectShape('/logistics/material-lots/lookup', response.body);
        expect(response.body).toMatchObject({ tab, lot: { lotNo: no }, supplier: { supplierId: Number(ids.supplier) }, item: { itemId: Number(item) } });
      }
      const missing = await popGet(LOOKUP).query({ plantId: Number(ids.plant), lotNo: `${PREFIX}-없는번호` }).expect(404);
      expect(missing.body.errors[0].message).toBe('이 공장에 없는 자재 관리 LOT 번호입니다');
      await request(app.getHttpServer()).get(LOOKUP).set('Cookie', cookie)
        .query({ plantId: Number(ids.foreignPlant), lotNo: made[1].lotNo }).expect(404);
    });
  });

  it('라벨보다 적게 받으면 남은 양이 다음 라벨 조회에 새 LOT 으로 나오고, 더 받으면 나오지 않는다', async () => {
    await makeOrder(ids.itemY, '2026-11-01', [200]);
    const [first, second] = ((await lotsOf(ids.itemY, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items;
    await receiveScan(fx, { lotId: first.lotId, receivedQty: 60 });
    const after = (await lotsOf(ids.itemY, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(after.items.map((row) => row.lotQty)).toEqual([100, 40]);
    await receiveScan(fx, { lotId: second.lotId, receivedQty: 130 });
    const more = (await lotsOf(ids.itemY, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(more).toMatchObject({ items: [{ lotQty: 40 }], generation: { createdNow: 0 } });
  });

  it('PDA 는 등록하기 전에 라벨을 조회해 수량과 등록할 수 없는 이유를 본다 — 다른 공장 단말은 못 본다', async () => {
    await makeOrder(ids.itemY, '2026-11-02', [100]);
    const waiting = ((await lotsOf(ids.itemY, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items[0];
    const received = ((await lotsOf(ids.itemY, 'RECEIVED', 1, 20).expect(200)).body as LotsBody).items[0];
    const lookup = (no: string, token = mobileToken): request.Test => request(app.getHttpServer()).get(LOOKUP)
      .set('Authorization', `Bearer ${token}`).query({ plantId: Number(ids.plant), lotNo: no });
    const open = await lookup(waiting.lotNo).expect(200);
    expectShape('/logistics/material-lots/lookup', open.body);
    expect(open.body).toMatchObject({ lot: { lotQty: waiting.lotQty, boxCount: null }, receivable: { eligible: true, reasonCode: null } });
    expect((await lookup(received.lotNo).expect(200)).body.receivable).toEqual({ eligible: false, reasonCode: 'ALREADY_RECEIVED' });
    await prisma.purchase_order_line.updateMany({ where: { purchase_order_line_id: BigInt(waiting.purchaseOrderLine?.purchaseOrderLineId as number) }, data: { cancelled_at: new Date() } });
    expect((await lookup(waiting.lotNo).expect(200)).body.receivable).toEqual({ eligible: false, reasonCode: 'PURCHASE_ORDER_FULLY_RECEIVED' });
    await lookup(waiting.lotNo, await terminalToken(ids.foreignPlant, 'MOBILE')).expect(401);
  });

  it('Q3 US2-1·2 SC-003 몫 10,000 · 쪽 20 → 첫 요청 20개만(전체 100), 다음 쪽 20 더, 앞 쪽 다시는 안 만든다, size 201 은 400', async () => {
    await makeOrder(ids.itemD, '2026-11-01', [10000]);
    const started = Date.now();
    const first = (await lotsOf(ids.itemD, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    const elapsed = Date.now() - started;
    // eslint-disable-next-line no-console -- 응답 시간 기록(verification SC-003)
    console.log(`SC-003 미출력 첫 쪽(20개 생성) 응답 ${String(elapsed)}ms`);
    expect(elapsed).toBeLessThan(3000);
    expect(first).toMatchObject({ page: { total: 100 }, generation: { createdNow: 20, creatableRemaining: 80 } });
    expect(await prisma.lot.count({ where: { item_id: ids.itemD } })).toBe(20);

    const second = (await lotsOf(ids.itemD, 'UNPRINTED', 2, 20).expect(200)).body as LotsBody;
    expect(second).toMatchObject({ page: { total: 100 }, generation: { createdNow: 20, creatableRemaining: 60 } });
    expect(second.items.map((row) => row.seq)).toEqual(Array.from({ length: 20 }, (_, index) => 21 + index));
    expect(await prisma.lot.count({ where: { item_id: ids.itemD } })).toBe(40);

    const back = (await lotsOf(ids.itemD, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(back.generation).toMatchObject({ createdNow: 0, creatableRemaining: 60 });
    expect(back.items.map((row) => row.lotId)).toEqual(first.items.map((row) => row.lotId));
    await lotsOf(ids.itemD, 'UNPRINTED', 1, 201).expect(400);
  });

  it('Q16 FR-010·011 왼쪽 목록 — 발행 이력 없는 조합도, 찾기·쪽, 미출력·만들 수 있는 수(만들지 않음)·기본값 상태', async () => {
    await makeOrder(ids.itemJ, '2026-11-01', [250]);
    // 기본값 없는 품목의 P/O — 미출력 탭을 아직 열지 않았다.
    await makeOrder(ids.itemB2, '2026-11-01', [70, 40]);
    // 발행 묶음만 남은 조합 — 할 일이 없어 맨 뒤에 선다.
    await makeIdleBatch(ids.supplier, ids.itemN);
    const lotsBefore = await prisma.lot.count({ where: { plant_id: ids.plant } });
    const all = await popGet(PAIRS).query({ plantId: Number(ids.plant), size: 200 }).expect(200);
    expectShape('/logistics/material-lot-pairs', all.body);
    expect(await prisma.lot.count({ where: { plant_id: ids.plant } })).toBe(lotsBefore);

    type Pair = { item: { itemId: number; code: string }; unprintedCount: number; creatableCount: number; defaultsStatus: string;
      lotDefaults: { lotQty: number; packageUomCode: string | null; packageCount: number | null } | null };
    const rows = all.body.items as Pair[];
    const row = (item: bigint) => rows.find((pair) => pair.item.itemId === Number(item));
    expect(row(ids.itemJ)).toMatchObject({ unprintedCount: 0, creatableCount: 3, defaultsStatus: 'OK',
      lotDefaults: { lotQty: 100, packageUomCode: 'BOX', packageCount: 10 } });
    expect(row(ids.itemA)).toMatchObject({ unprintedCount: 4, creatableCount: 0 });
    // 기본값·환산이 없어도 만들 수 있는 수를 센다 — 라인마다 하나(사용자 2026-12-02). 이미 만든 B·C 는 미출력으로, 아직 안 연 B2 는 만들 수 있는 수로.
    expect(row(ids.itemB)).toMatchObject({ defaultsStatus: 'NO_DEFAULT', unprintedCount: 4, creatableCount: 0, lotDefaults: null });
    expect(row(ids.itemB2)).toMatchObject({ defaultsStatus: 'NO_DEFAULT', unprintedCount: 0, creatableCount: 2, lotDefaults: null });
    expect(row(ids.itemC)).toMatchObject({ defaultsStatus: 'NO_CONVERSION', unprintedCount: 1, creatableCount: 0 });
    // 할 일(미출력 · 만들 수 있는 수)이 있는 조합이 먼저 선다.
    expect(row(ids.itemN)).toMatchObject({ unprintedCount: 0, creatableCount: 0, defaultsStatus: 'OK' });
    expect(rows[rows.length - 1].item.itemId).toBe(Number(ids.itemN));
    expect(rows.slice(0, -1).every((pair) => pair.unprintedCount + pair.creatableCount > 0)).toBe(true);
    const unprinted = await prisma.lot.count({ where: { plant_id: ids.plant, lifecycle_status_code: 'WAITING', document_issue_log: { none: {} } } });
    expect(all.body.summary).toEqual({ unprintedCount: unprinted });

    const found = await request(app.getHttpServer()).get(PAIRS).set('Cookie', cookie).query({ plantId: Number(ids.plant), q: `${PREFIX}-J` }).expect(200);
    expect((found.body.items as Pair[]).map((pair) => pair.item.code)).toEqual([`${PREFIX}-J`]);
    const paged = await popGet(PAIRS).query({ plantId: Number(ids.plant), page: 2, size: 2 }).expect(200);
    expect(paged.body.page).toEqual({ page: 2, size: 2, total: rows.length });
    expect(paged.body.items).toHaveLength(2);
  });

  it('Q16b FR-010 세 칸 — 공급사 목록(조합 셋을 공급사로 묶음·발행 이력 없는 공급사도·찾기·할 일 먼저·쪽, 합 = pairs 합, 만들지 않음)·pairs 공급사 거르기·출력됨·IQC·최근 발행', async () => {
    // 공급사 S0 — P/O 만 있음(할 일 있음, 발행 이력 없음). 공급사 R — 발행 묶음만(할 일 없음, 코드가 S 보다 앞).
    ids.supplier0 = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-S0`, partner_name: `${PREFIX} 둘째공급사` } })).partner_id;
    ids.supplierR = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-R`, partner_name: `${PREFIX} 한가한공급사` } })).partner_id;
    await makeOrder(ids.itemJ, '2026-11-02', [120], ids.supplier0);
    await makeIdleBatch(ids.supplierR, ids.itemN);
    await prisma.item.update({ where: { item_id: ids.itemJ }, data: { inspection_required: true } });
    const lotsBefore = await prisma.lot.count({ where: { plant_id: ids.plant } });

    type Supplier = { supplier: { supplierId: number; code: string; name: string }; pairCount: number; unprintedCount: number; creatableCount: number };
    type Pair = { supplier: { supplierId: number }; item: { itemId: number }; unprintedCount: number; creatableCount: number;
      printedCount: number; inspectionRequired: boolean; lastIssuedAt: string | null };
    const all = await popGet(SUPPLIERS).query({ plantId: Number(ids.plant) }).expect(200);
    expectShape('/logistics/material-lot-suppliers', all.body);
    const suppliers = all.body.items as Supplier[];
    // 할 일 있는 공급사 먼저(코드 순 S · S0), 그다음 할 일 없는 R — 코드가 앞이어도 뒤에 선다.
    expect(suppliers.map((row) => row.supplier.code)).toEqual([`${PREFIX}-S`, `${PREFIX}-S0`, `${PREFIX}-R`]);
    expect(all.body.page).toEqual({ page: 1, size: 50, total: 3 });
    for (const row of suppliers) {
      const pairs = await popGet(PAIRS).query({ plantId: Number(ids.plant), supplierId: row.supplier.supplierId, size: 200 }).expect(200);
      expectShape('/logistics/material-lot-pairs', pairs.body);
      const items = pairs.body.items as Pair[];
      expect(items.every((pair) => pair.supplier.supplierId === row.supplier.supplierId)).toBe(true);
      expect(row.pairCount).toBe(items.length);
      expect(row.unprintedCount).toBe(items.reduce((sum, pair) => sum + pair.unprintedCount, 0));
      expect(row.creatableCount).toBe(items.reduce((sum, pair) => sum + pair.creatableCount, 0));
    }
    expect(suppliers[1]).toMatchObject({ pairCount: 1, unprintedCount: 0, creatableCount: 2 });
    expect(suppliers[2]).toMatchObject({ pairCount: 1, unprintedCount: 0, creatableCount: 0 });
    expect(suppliers[0].unprintedCount + suppliers[0].creatableCount).toBeGreaterThan(0);
    expect(await prisma.lot.count({ where: { plant_id: ids.plant } })).toBe(lotsBefore);

    // 찾기 — 품목 이름이면 그 품목을 가진 공급사, 공급사 이름·코드면 그 공급사. 찾기는 합도 그 조합만으로 낸다.
    const codesOf = async (q: string) => ((await popGet(SUPPLIERS).query({ plantId: Number(ids.plant), q }).expect(200)).body.items as Supplier[])
      .map((row) => row.supplier.code);
    expect(await codesOf('P/O미리생성자재J')).toEqual([`${PREFIX}-S`, `${PREFIX}-S0`]);
    // N 은 두 공급사 모두 할 일이 없다 — 공급사 코드 순.
    expect(await codesOf('P/O미리생성자재N')).toEqual([`${PREFIX}-R`, `${PREFIX}-S`]);
    expect(await codesOf('한가한')).toEqual([`${PREFIX}-R`]);
    expect(await codesOf(`${PREFIX}-S0`)).toEqual([`${PREFIX}-S0`]);
    const foundJ = (await request(app.getHttpServer()).get(SUPPLIERS).set('Cookie', cookie)
      .query({ plantId: Number(ids.plant), q: 'P/O미리생성자재J' }).expect(200)).body.items as Supplier[];
    expect(foundJ[0]).toMatchObject({ pairCount: 1, unprintedCount: 0, creatableCount: 3 });
    const paged = await popGet(SUPPLIERS).query({ plantId: Number(ids.plant), page: 2, size: 1 }).expect(200);
    expect(paged.body.page).toEqual({ page: 2, size: 1, total: 3 });
    expect((paged.body.items as Supplier[]).map((row) => row.supplier.code)).toEqual([`${PREFIX}-S0`]);
    await popGet(SUPPLIERS).query({ plantId: Number(ids.plant), size: 201 }).expect(400);

    // pairs 새 칸 — 출력됨(대기·라벨 있음), IQC, 최근 발행(그 조합 LOT 마지막 라벨 발행, 없으면 null).
    const rowsOf = async (supplierId: bigint) => (await popGet(PAIRS).query({ plantId: Number(ids.plant), supplierId: Number(supplierId), size: 200 })
      .expect(200)).body.items as Pair[];
    const ofS = await rowsOf(ids.supplier);
    const pairOf = (rows: Pair[], item: bigint) => rows.find((pair) => pair.item.itemId === Number(item));
    const lastE = await prisma.document_issue_log.aggregate({ _max: { issued_at: true },
      where: { document_type_code: 'MATERIAL_LOT_LABEL', lot: { item_id: ids.itemE } } });
    expect(pairOf(ofS, ids.itemE)).toMatchObject({ printedCount: 2, inspectionRequired: false, lastIssuedAt: lastE._max.issued_at?.toISOString() });
    // F 는 출력한 LOT 이 모두 입하·폐기됐다 — 출력됨 0, 최근 발행은 남는다.
    expect(pairOf(ofS, ids.itemF)).toMatchObject({ printedCount: 0 });
    expect(pairOf(ofS, ids.itemF)?.lastIssuedAt).not.toBeNull();
    expect(pairOf(ofS, ids.itemJ)).toMatchObject({ printedCount: 0, inspectionRequired: true, lastIssuedAt: null });
    // 공급사로 거른 품목 표는 최근 발행이 오래된 품목부터, 발행 이력 없는 품목은 맨 뒤(사용자 2026-11-24 · 시안 6판).
    const issuedOrder = ofS.map((pair) => pair.lastIssuedAt);
    const firstNull = issuedOrder.indexOf(null);
    const issued = (firstNull < 0 ? issuedOrder : issuedOrder.slice(0, firstNull)) as string[];
    expect(issued.length).toBeGreaterThan(1);
    expect(issued).toEqual([...issued].sort());
    if (firstNull >= 0) expect(issuedOrder.slice(firstNull).every((at) => at === null)).toBe(true);
    // 쪽을 나눠도 전체 순서 그대로 — 1쪽 끝과 2쪽 처음이 이어진다.
    const page1 = (await popGet(PAIRS).query({ plantId: Number(ids.plant), supplierId: Number(ids.supplier), page: 1, size: 2 }).expect(200)).body.items as Pair[];
    const page2 = (await popGet(PAIRS).query({ plantId: Number(ids.plant), supplierId: Number(ids.supplier), page: 2, size: 2 }).expect(200)).body.items as Pair[];
    expect([...page1, ...page2].map((pair) => pair.item.itemId)).toEqual(ofS.slice(0, 4).map((pair) => pair.item.itemId));
    expect((await rowsOf(ids.supplier0)).map((pair) => [pair.item.itemId, pair.inspectionRequired, pair.lastIssuedAt]))
      .toEqual([[Number(ids.itemJ), true, null]]);
    expect(await prisma.lot.count({ where: { plant_id: ids.plant } })).toBe(lotsBefore);
  });

  it('FR-001 FR-020 번호 충돌 없이 이어 매긴다 — 같은 접두사 번호가 이미 있으면 다음 일련', async () => {
    await makeOrder(ids.itemK, '2026-11-01', [100]);
    await request(app.getHttpServer()).post(BATCHES).set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send({
      plantId: Number(ids.plant), supplierId: Number(ids.supplier), itemId: Number(ids.itemK), lotQty: 100, package: null, lotCount: 1,
      businessDate: TODAY, occurredAt: new Date().toISOString(),
    }).expect(201);
    const body = (await lotsOf(ids.itemK, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(body.items.map((row) => [row.lotNo, row.creationModeCode])).toEqual([[lotNo('K', 100, 1), 'MANUAL'], [lotNo('K', 100, 2), 'AUTO']]);
  });

  it('⭐ 뒤 P/O 라벨을 먼저 받아 마감하면 그 P/O 라인에 입고된다 — 라인 목록·라인 거르기가 받은 것과 맞는다(사용자 2026-12-01)', async () => {
    const early = await makeOrder(ids.itemL, '2026-11-01', [100]);
    const late = await makeOrder(ids.itemL, '2026-11-05', [100]);
    const lineLots = async (line: bigint): Promise<LotsBody> => (await lotsOf(ids.itemL, 'UNPRINTED', 1, 20).query({ purchaseOrderLineId: Number(line) }).expect(200)).body as LotsBody;
    const linesOf = async (orderId: bigint) => ((await popGet(LINES).query({ plantId: Number(ids.plant), purchaseOrderId: Number(orderId) }).expect(200))
      .body as { items: { remainingQty: number; unprintedCount: number; creatableCount: number }[] }).items;

    const [label] = (await lineLots(late.lineIds[0])).items;
    await print(label.lotId);
    const inbound = await receiveScan(fx, { lotId: label.lotId });
    const closed = await closeInboundLotFixture(fx, inbound.inboundLotId);
    // 발주일 순으로만 배정하면 11-01 라인에 가고, 11-05 라인이 「남음 100 · 라벨 0 · 만들 수 0」으로 남는다.
    expect(closed.poAllocations.map((allocation) => [allocation.purchaseOrderLineId, allocation.qty])).toEqual([[Number(late.lineIds[0]), 100]]);
    expect(closed.unallocatedQty).toBe(0);

    expect(await linesOf(late.orderId)).toEqual([]);
    expect((await linesOf(early.orderId)).map((row) => [row.remainingQty, row.unprintedCount, row.creatableCount])).toEqual([[100, 0, 1]]);
    expect((await lineLots(early.lineIds[0])).generation).toEqual({ status: 'OK', createdNow: 1, creatableRemaining: 0 });
  });

  it('⭐ 남은 양이 있는 줄은 언제나 만들 라벨이 있다 — 앞 P/O 라벨이 남아도 뒤 P/O 만들 양은 줄지 않고, 라벨 합이 줄의 남은 양과 같다(사용자 2026-12-02)', async () => {
    const early = await makeOrder(ids.itemZ, '2026-11-01', [245]);
    const late = await makeOrder(ids.itemZ, '2026-11-05', [105]);
    const lineLots = async (line: bigint): Promise<LotsBody> => (await lotsOf(ids.itemZ, 'UNPRINTED', 1, 20).query({ purchaseOrderLineId: Number(line) }).expect(200)).body as LotsBody;
    const lineOf = async (orderId: bigint) => ((await popGet(LINES).query({ plantId: Number(ids.plant), purchaseOrderId: Number(orderId) }).expect(200))
      .body as { items: { remainingQty: number; unprintedCount: number; printedCount: number; creatableCount: number }[] }).items[0];

    const made = (await lineLots(early.lineIds[0])).items;
    expect(made.map((row) => [row.lotQty, row.package?.count ?? null])).toEqual([[100, 10], [100, 10], [45, null]]);
    for (const row of made) await print(row.lotId);
    // 앞 P/O 를 100 으로 줄였다 — 그 P/O 라벨 245 가 남은 양을 145 넘는다. 예전에는 이 145 가 뒤 P/O 를 덮어 「남음 105 · 라벨 0 · 만들 수 0」이 됐다.
    await prisma.purchase_order_line.update({ where: { purchase_order_line_id: early.lineIds[0] }, data: { ordered_qty: 100 } });
    expect(await lineOf(early.orderId)).toMatchObject({ remainingQty: 100, unprintedCount: 0, printedCount: 3, creatableCount: 0 });
    expect(await lineOf(late.orderId)).toMatchObject({ remainingQty: 105, unprintedCount: 0, creatableCount: 2 });

    // W-01-14 조합 목록 — 미출력은 없지만 뒤 P/O 가 모자라 할 일 있는 조합이다(할 일 없는 N 보다 앞, 품목 코드는 Z 가 뒤).
    const pairs = ((await popGet(PAIRS).query({ plantId: Number(ids.plant), size: 200 }).expect(200))
      .body as { items: { supplier: { supplierId: number }; item: { itemId: number }; unprintedCount: number; creatableCount: number }[] }).items
      .filter((pair) => pair.supplier.supplierId === Number(ids.supplier));
    const indexOf = (item: bigint) => pairs.findIndex((pair) => pair.item.itemId === Number(item));
    expect(pairs[indexOf(ids.itemZ)]).toMatchObject({ unprintedCount: 0, creatableCount: 2 });
    expect(indexOf(ids.itemZ)).toBeLessThan(indexOf(ids.itemN));

    const lots = await lineLots(late.lineIds[0]);
    expect(lots.generation).toEqual({ status: 'OK', createdNow: 2, creatableRemaining: 0 });
    // 나머지 5 는 봉지 하나(1 × 5) — 라벨 합 105 = 줄의 남은 양.
    expect(lots.items.map((row) => [row.lotQty, row.package?.count ?? null, row.package?.qtyPerPackage ?? null])).toEqual([[100, 10, 10], [5, 1, 5]]);
  });

  describe('배정이 늘어난 P/O 라인의 넘는 미출력 LOT 폐기(omf-all-around#494 S-1)', () => {
    /** 앞 P/O 100 을 그 라벨과 P/O 없는 수동 라벨 100 으로 받아 마감한다 — 미배정 100 이 남은 입하 LOT. */
    async function excessInbound(item: bigint): Promise<{ inboundLotId: number; firstLine: bigint }> {
      const first = await makeOrder(item, '2026-11-01', [100]);
      const [label] = ((await lotsOf(item, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items;
      const { lots: [manual] } = await issueMaterialLots(fx, {
        plantId: Number(ids.plant), supplierId: Number(ids.supplier), itemId: Number(item), lotQty: 100, lotCount: 1,
      });
      await print(label.lotId);
      const inbound = await receiveScan(fx, { lotId: label.lotId });
      await receiveScan(fx, { lotId: manual.lotId });
      const closed = await closeInboundLotFixture(fx, inbound.inboundLotId);
      expect(closed.unallocatedQty).toBe(100);
      return { inboundLotId: inbound.inboundLotId, firstLine: first.lineIds[0] };
    }

    async function allocate(inboundLotId: number, allocations: { purchaseOrderLineId: number; qty: number }[]): Promise<void> {
      const current = await request(app.getHttpServer()).get(`${INBOUND_LOTS}/${String(inboundLotId)}`).set('Cookie', cookie).expect(200);
      await request(app.getHttpServer()).put(`${INBOUND_LOTS}/${String(inboundLotId)}/po-allocations`).set('Cookie', cookie)
        .send({ versionNo: (current.body as { versionNo: number }).versionNo, allocations }).expect(200);
    }

    const lifecycleOf = async (lotIds: number[]): Promise<string[]> => (await prisma.lot.findMany({
      where: { lot_id: { in: lotIds.map(BigInt) } }, orderBy: { lot_id: 'asc' },
    })).map((lot) => lot.lifecycle_status_code ?? '');

    let excess: { inboundLotId: number; firstLine: bigint };
    let added: { lineId: bigint; lots: Row[] };

    beforeAll(async () => {
      excess = await excessInbound(ids.itemS);
      // 초과분용 추가 발주 200 — 미출력 조회가 100·100 을 만든다. 뒤 것을 출력한다.
      const order = await makeOrder(ids.itemS, '2026-11-05', [200]);
      added = { lineId: order.lineIds[0], lots: ((await lotsOf(ids.itemS, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items };
      expect(added.lots.map((row) => row.lotQty)).toEqual([100, 100]);
      await print(added.lots[1].lotId);
    });

    it('⭐ 배정 저장으로 라인 남은 양이 0 이 되면 그 라인 몫 미출력 LOT 을 폐기한다', async () => {
      await allocate(excess.inboundLotId, [
        { purchaseOrderLineId: Number(excess.firstLine), qty: 100 }, { purchaseOrderLineId: Number(added.lineId), qty: 100 },
      ]);
      // 남은 양 100 · 몫 200(미출력 100 + 출력됨 100) → 넘는 100 만큼 미출력을 폐기한다.
      expect(await lifecycleOf([added.lots[0].lotId])).toEqual(['VOIDED']);
      const after = (await lotsOf(ids.itemS, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
      expect(after.items).toEqual([]);
      expect(after.generation).toMatchObject({ createdNow: 0, creatableRemaining: 0 });
      const event = await prisma.inbound_lot_event.findFirstOrThrow({
        where: { inbound_lot_id: BigInt(excess.inboundLotId), event_type_code: 'ALLOCATION_EDITED' },
      });
      expect(event.summary).toMatchObject({ voidedLotIds: [String(added.lots[0].lotId)] });
    });

    it('출력된 라벨은 남은 양을 넘어도 그대로 둔다', async () => {
      // 미출력이 없으니 남은 양 100 을 넘는 출력됨 100 은 그대로 — 받기가 거절한다(S-2).
      await allocate(excess.inboundLotId, [{ purchaseOrderLineId: Number(added.lineId), qty: 200 }]);
      expect(await lifecycleOf([added.lots[1].lotId])).toEqual(['WAITING']);
    });

    it('넘는 양이 LOT 하나보다 작으면 그 LOT 을 폐기하고, 다음 미출력 조회가 모자란 양만 다시 만든다', async () => {
      const { inboundLotId, firstLine } = await excessInbound(ids.itemU);
      const order = await makeOrder(ids.itemU, '2026-11-05', [150]);
      const made = ((await lotsOf(ids.itemU, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items;
      expect(made.map((row) => row.lotQty)).toEqual([100, 50]);

      await allocate(inboundLotId, [{ purchaseOrderLineId: Number(firstLine), qty: 100 }, { purchaseOrderLineId: Number(order.lineIds[0]), qty: 100 }]);
      // 남은 50 · 몫 150 → 최근 것(50)부터: 50 을 폐기해도 50 이 넘어 100 도 폐기한다.
      expect(await lifecycleOf(made.map((row) => row.lotId))).toEqual(['VOIDED', 'VOIDED']);
      const after = (await lotsOf(ids.itemU, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
      expect(after.generation).toMatchObject({ createdNow: 1, creatableRemaining: 0 });
      expect(after.items.map((row) => [row.lotQty, row.purchaseOrderLine?.purchaseOrderLineId])).toEqual([[50, Number(order.lineIds[0])]]);
    });

    it('⭐ 입하 마감 자동 배정이 다른 라인을 채워도 그 라인 몫 미출력 LOT 을 폐기한다', async () => {
      const early = await makeOrder(ids.itemT, '2026-11-01', [100]);
      const late = await makeOrder(ids.itemT, '2026-11-05', [100]);
      const [earlyLot, lateLot] = ((await lotsOf(ids.itemT, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items;
      const { lots: [manual] } = await issueMaterialLots(fx, {
        plantId: Number(ids.plant), supplierId: Number(ids.supplier), itemId: Number(ids.itemT), lotQty: 100, lotCount: 1,
      });
      await print(earlyLot.lotId);
      const inbound = await receiveScan(fx, { lotId: earlyLot.lotId });
      await receiveScan(fx, { lotId: manual.lotId });

      const closed = await closeInboundLotFixture(fx, inbound.inboundLotId);
      // P/O 없는 수동 라벨 100 이 발주일 순으로 뒤 P/O 에 간다 — 그 P/O 의 미출력 라벨은 유령이 된다.
      expect(closed.poAllocations.map((row) => [row.purchaseOrderLineId, row.qty])).toEqual([[Number(early.lineIds[0]), 100], [Number(late.lineIds[0]), 100]]);
      expect(await lifecycleOf([lateLot.lotId])).toEqual(['VOIDED']);
      const after = (await lotsOf(ids.itemT, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
      expect(after.items).toEqual([]);
      expect(after.generation).toMatchObject({ createdNow: 0, creatableRemaining: 0 });
    });
  });

  describe('다 입하된 P/O 라인 몫 라벨은 받기에서 거절(omf-all-around#494 S-2)', () => {
    interface Rejected { index: number; lotId: number; reasonCode: string; purchaseOrderNo: string | null }

    const manualLot = async (item: bigint): Promise<number> => (await issueMaterialLots(fx, {
      plantId: Number(ids.plant), supplierId: Number(ids.supplier), itemId: Number(item), lotQty: 100, lotCount: 1,
    })).lots[0].lotId;

    function receiveRaw(lotIds: number[]): request.Test {
      return fx.receiver(request(app.getHttpServer()).post(RECEIVE)).set('Idempotency-Key', idempotencyKey(fx))
        .send(receiveBody(fx, lotIds.map((lotId) => ({ lotId }))));
    }

    it('⭐ 다 입하된 P/O 라인 몫 라벨을 받으면 409 PURCHASE_ORDER_FULLY_RECEIVED 와 발주번호를 싣는다 — 같은 요청의 다른 LOT 도 등록되지 않는다', async () => {
      await makeOrder(ids.itemW, '2026-11-01', [100]);
      const [label] = ((await lotsOf(ids.itemW, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items;
      await print(label.lotId);
      // P/O 없는 라벨 100 을 받아 마감하면 자동 배정이 그 P/O 를 다 채운다 — 출력된 라벨은 남는다.
      const inbound = await receiveScan(fx, { lotId: await manualLot(ids.itemW) });
      await closeInboundLotFixture(fx, inbound.inboundLotId);
      const other = await manualLot(ids.itemW);

      const response = await receiveRaw([other, label.lotId]).expect(409);
      expect(response.body.rejectedLots as Rejected[]).toEqual([expect.objectContaining({
        index: 1, lotId: label.lotId, reasonCode: 'PURCHASE_ORDER_FULLY_RECEIVED', purchaseOrderNo: label.purchaseOrderLine?.purchaseOrderNo,
      })]);
      const lots = await prisma.lot.findMany({ where: { lot_id: { in: [BigInt(other), BigInt(label.lotId)] } } });
      expect(lots.map((lot) => lot.lifecycle_status_code)).toEqual(['WAITING', 'WAITING']);
    });

    it('취소된 라인과 닫힌 발주 몫 라벨도 같은 코드로 거절한다', async () => {
      const cancelled = await makeOrder(ids.itemX, '2026-11-01', [100]);
      const closed = await makeOrder(ids.itemX, '2026-11-05', [100]);
      const [cancelledLot, closedLot] = ((await lotsOf(ids.itemX, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items;
      await prisma.purchase_order_line.update({ where: { purchase_order_line_id: cancelled.lineIds[0] }, data: { cancelled_at: new Date() } });
      await prisma.purchase_order.update({ where: { purchase_order_id: closed.orderId }, data: { status_code: 'CLOSED' } });

      const response = await receiveRaw([cancelledLot.lotId, closedLot.lotId]).expect(409);
      expect((response.body.rejectedLots as Rejected[]).map((lot) => [lot.lotId, lot.reasonCode])).toEqual([
        [cancelledLot.lotId, 'PURCHASE_ORDER_FULLY_RECEIVED'], [closedLot.lotId, 'PURCHASE_ORDER_FULLY_RECEIVED'],
      ]);
    });

    it('P/O 없는 라벨은 그대로 받는다 — P/O 가 다 입하된 뒤에도', async () => {
      const received = await receiveScan(fx, { lotId: await manualLot(ids.itemW) });
      expect(received.lots).toHaveLength(1);
    });
  });

  describe('대기 LOT 나누기 — :divide(사용자 2026-12-02)', () => {
    let early: { orderId: bigint; lineIds: bigint[] };
    let late: { orderId: bigint; lineIds: bigint[] };
    let pieces: Row[];
    const dividePath = (lotId: number): string => `${LOTS}/${String(lotId)}:divide`;
    const popDivide = (lotId: number, lotQty: number, key: string = randomUUID(), terminal = { token: popToken, workerNo: WORKER_NO }): request.Test => {
      keys.add(key);
      return request(app.getHttpServer()).post(dividePath(lotId)).set('Authorization', `Bearer ${terminal.token}`).set('X-Worker-No', terminal.workerNo)
        .set('Idempotency-Key', key).send({ lotQty });
    };
    const lateLots = async (): Promise<LotsBody> =>
      (await lotsOf(ids.itemV, 'UNPRINTED', 1, 20).query({ purchaseOrderLineId: Number(late.lineIds[0]) }).expect(200)).body as LotsBody;
    const shapeOf = (row: Row) => [row.lotQty, row.package, row.creationModeCode, row.purchaseOrderLine?.purchaseOrderLineId];

    beforeAll(async () => {
      early = await makeOrder(ids.itemV, '2026-11-01', [400]);
      late = await makeOrder(ids.itemV, '2026-11-05', [1000]);
    });

    it('⭐ 기본값 없는 줄의 LOT 하나를 나누면 네 장이 그 줄 미출력에 서고 더 만들지 않는다 — 원래 LOT 이 첫 장, 같은 키로 다시 보내도 그대로', async () => {
      const whole = await lateLots();
      expect(whole.generation).toEqual({ status: 'NO_DEFAULT', createdNow: 1, creatableRemaining: 0 });
      expect(whole.items.map((row) => row.lotQty)).toEqual([1000]);
      const [source] = whole.items;

      const key = randomUUID();
      const response = await popDivide(source.lotId, 300, key).expect(200);
      const validate = ajv.compile({ $ref: 'contract#/paths/~1logistics~1material-lots~1{lotId}:divide/post/responses/200/content/application~1json/schema' });
      validate(response.body);
      expect(validate.errors ?? []).toEqual([]);
      pieces = (response.body as { items: Row[] }).items;
      const lateLine = Number(late.lineIds[0]);
      expect(pieces.map(shapeOf)).toEqual([[300, null, 'AUTO', lateLine], [300, null, 'AUTO', lateLine], [300, null, 'AUTO', lateLine], [100, null, 'AUTO', lateLine]]);
      expect(pieces.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
      expect(pieces[0].lotId).toBe(source.lotId);
      expect(pieces.map((row) => row.lotNo)).toEqual([lotNo('V', 300, 1), lotNo('V', 300, 2), lotNo('V', 300, 3), lotNo('V', 100, 1)]);

      // 조각 합 = 원래 수량 — 다시 조회해도 더 만들지 않고, 라인 표의 수도 따라간다.
      const after = await lateLots();
      expect(after.generation).toEqual({ status: 'NO_DEFAULT', createdNow: 0, creatableRemaining: 0 });
      expect(after.items.map((row) => row.lotId)).toEqual(pieces.map((row) => row.lotId));
      const [line] = ((await popGet(LINES).query({ plantId: Number(ids.plant), purchaseOrderId: Number(late.orderId) }).expect(200))
        .body as { items: { remainingQty: number; unprintedCount: number; creatableCount: number }[] }).items;
      expect(line).toMatchObject({ remainingQty: 1000, unprintedCount: 4, creatableCount: 0 });

      // 같은 멱등 키 재전송 — 또 나누지 않는다.
      const replay = await popDivide(source.lotId, 300, key).expect(200);
      expect((replay.body as { items: Row[] }).items.map((row) => row.lotId)).toEqual(pieces.map((row) => row.lotId));
      expect(await prisma.lot.count({ where: { item_id: ids.itemV } })).toBe(4);

      const audit = await prisma.audit_event.findFirst({ where: { target_type_code: 'LOT', target_id: BigInt(source.lotId), event_type_code: 'MATERIAL_LOT_DIVIDED', before_value: { not: Prisma.DbNull } } });
      expect(audit?.before_value).toEqual({ lotNo: source.lotNo, qty: 1000 });
      expect(audit?.after_value).toEqual({ lotQty: 300, lotNos: pieces.map((row) => row.lotNo), workerNo: WORKER_NO });
      expect(audit?.terminal_id).not.toBeNull();
    });

    it('포장 단위가 조각 수량 이상이면 400, 출력한 조각은 409 ALREADY_PRINTED, 다른 공장 단말은 401 — 웹 계정도 나눈다', async () => {
      const refused = await popDivide(pieces[3].lotId, 100).expect(400);
      expect(refused.body.errors[0]).toMatchObject({ field: 'lotQty', code: 'RANGE' });
      // 다른 공장 단말은 그 공장 작업자가 있어도 이 공장 LOT 을 나누지 못한다.
      await prisma.worker.create({
        data: { worker_no: `${PREFIX}-W2`, worker_name: 'P/O미리생성다른공장작업자', business_unit_id: ids.unit, plant_id: ids.foreignPlant, status_code: 'EMPLOYED' },
      });
      await popDivide(pieces[3].lotId, 50, randomUUID(), { token: foreignPopToken, workerNo: `${PREFIX}-W2` }).expect(401);

      await print(pieces[2].lotId);
      const printed = await popDivide(pieces[2].lotId, 100).expect(409);
      expect(printed.body.errors[0]).toMatchObject({ code: 'ALREADY_PRINTED' });

      const halves = await request(app.getHttpServer()).post(dividePath(pieces[3].lotId)).set('Cookie', cookie).set('Idempotency-Key', randomUUID())
        .send({ lotQty: 50 }).expect(200);
      expect((halves.body as { items: Row[] }).items.map(shapeOf)).toEqual([
        [50, null, 'AUTO', Number(late.lineIds[0])], [50, null, 'AUTO', Number(late.lineIds[0])],
      ]);
      const waiting = await prisma.lot.findMany({ where: { item_id: ids.itemV, lifecycle_status_code: 'WAITING' } });
      expect(waiting.reduce((sum, lot) => sum + Number(lot.initial_qty), 0)).toBe(1000);
      expect((await lateLots()).generation).toEqual({ status: 'NO_DEFAULT', createdNow: 0, creatableRemaining: 0 });
    });

    it('⭐ 나눈 LOT 을 받아 마감하면 그 P/O 줄에 입고된다 — 발주일이 앞선 P/O 가 열려 있어도', async () => {
      const lots = await prisma.lot.findMany({ where: { item_id: ids.itemV, lifecycle_status_code: 'WAITING' }, orderBy: { lot_id: 'asc' } });
      expect(lots).toHaveLength(5);
      let inboundLotId = 0;
      for (const lot of lots) {
        if (Number(lot.lot_id) !== pieces[2].lotId) await print(Number(lot.lot_id));
        inboundLotId = (await receiveScan(fx, { lotId: Number(lot.lot_id) })).inboundLotId;
      }
      const closed = await closeInboundLotFixture(fx, inboundLotId);
      // 발주일 순으로만 배정하면 11-01 P/O 에 400, 11-05 P/O 에 600 이 간다.
      expect(closed.poAllocations.map((allocation) => [allocation.purchaseOrderLineId, allocation.qty])).toEqual([[Number(late.lineIds[0]), 1000]]);
      expect(closed.unallocatedQty).toBe(0);
      const [earlyLine] = ((await popGet(LINES).query({ plantId: Number(ids.plant), purchaseOrderId: Number(early.orderId) }).expect(200))
        .body as { items: { remainingQty: number; creatableCount: number }[] }).items;
      expect(earlyLine).toMatchObject({ remainingQty: 400, creatableCount: 1 });
    });
  });

  it('Q16b P-01-01·W-01-14 가 없으면 403, 단말은 자기 공장 POP 만 — 쓰기 아닌 조회라 작업자 번호 없이 부른다', async () => {
    const narrow = (path: string) => request(app.getHttpServer()).get(path).set('Cookie', narrowCookie);
    const combo = { plantId: Number(ids.plant), supplierId: Number(ids.supplier), itemId: Number(ids.itemA), tab: 'UNPRINTED' };
    await narrow(LOTS).query(combo).expect(403);
    await narrow(PAIRS).query({ plantId: Number(ids.plant) }).expect(403);
    await narrow(SUPPLIERS).query({ plantId: Number(ids.plant) }).expect(403);
    await narrow(LOOKUP).query({ plantId: Number(ids.plant), lotNo: 'X' }).expect(403);
    for (const token of [foreignPopToken, mobileToken]) {
      await request(app.getHttpServer()).get(LOTS).set('Authorization', `Bearer ${token}`).query(combo).expect(401);
      await request(app.getHttpServer()).get(PAIRS).set('Authorization', `Bearer ${token}`).query({ plantId: Number(ids.plant) }).expect(401);
      await request(app.getHttpServer()).get(SUPPLIERS).set('Authorization', `Bearer ${token}`).query({ plantId: Number(ids.plant) }).expect(401);
    }
    await popGet(LOTS).query({ ...combo, tab: 'OTHER' }).expect(400);
  });

  it('⭐ 인쇄 실패로 보고된 라벨은 미출력에 남는다 — 탭·개수·번호 찾기가 같은 기준, 같은 발행을 다시 찍어 성공하면 출력됨(사용자 2026-12-15)', async () => {
    const order = await makeOrder(ids.itemR, '2026-11-01', [200]);
    const [failed, succeeded] = ((await lotsOf(ids.itemR, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items;
    const failedLog = await issueLabel(failed.lotId);
    await reportPrint(await issueLabel(succeeded.lotId), 'SUCCEEDED');
    const badgeOf = async () => ((await popGet(PAIRS).query({ plantId: Number(ids.plant) }).expect(200)).body as { summary: { unprintedCount: number } })
      .summary.unprintedCount;
    const badgeBefore = await badgeOf();
    await reportPrint(failedLog, 'FAILED');

    const unprinted = (await lotsOf(ids.itemR, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody;
    expectShape('/logistics/material-lots', unprinted);
    expect(unprinted.items.map((row) => [row.lotId, row.lastLabelIssue?.printOutcome])).toEqual([[failed.lotId, 'FAILED']]);
    const printed = (await lotsOf(ids.itemR, 'PRINTED', 1, 20).expect(200)).body as LotsBody;
    expect(printed.items.map((row) => [row.lotId, row.lastLabelIssue?.printOutcome])).toEqual([[succeeded.lotId, 'SUCCEEDED']]);

    expect(await badgeOf()).toBe(badgeBefore + 1);
    const pairs = (await popGet(PAIRS).query({ plantId: Number(ids.plant), supplierId: Number(ids.supplier), size: 200 }).expect(200))
      .body.items as { item: { itemId: number }; unprintedCount: number; printedCount: number }[];
    expect(pairs.find((pair) => pair.item.itemId === Number(ids.itemR))).toMatchObject({ unprintedCount: 1, printedCount: 1 });
    const [line] = ((await popGet(LINES).query({ plantId: Number(ids.plant), purchaseOrderId: Number(order.orderId) }).expect(200))
      .body as { items: { unprintedCount: number; printedCount: number; printableQty: number }[] }).items;
    expect(line).toMatchObject({ unprintedCount: 1, printedCount: 1, printableQty: 100 });
    const waiting = (await request(app.getHttpServer()).get('/api/logistics/waiting-material-lots').set('Cookie', cookie)
      .query({ plantId: Number(ids.plant), supplierId: Number(ids.supplier) }).expect(200)).body.items as { itemId: number; unprintedCount: number }[];
    expect(waiting.find((group) => group.itemId === Number(ids.itemR))).toMatchObject({ unprintedCount: 1 });
    const found = await popGet(LOOKUP).query({ plantId: Number(ids.plant), lotNo: failed.lotNo }).expect(200);
    expect(found.body).toMatchObject({ tab: 'UNPRINTED', lot: { lastLabelIssue: { printOutcome: 'FAILED' } } });

    await reportPrint(failedLog, 'SUCCEEDED');
    expect(((await lotsOf(ids.itemR, 'UNPRINTED', 1, 20).expect(200)).body as LotsBody).items).toEqual([]);
    expect((await popGet(LOOKUP).query({ plantId: Number(ids.plant), lotNo: failed.lotNo }).expect(200)).body).toMatchObject({ tab: 'PRINTED' });
  });

  async function issueLabel(lotId: number): Promise<number> {
    const response = await fx.issuer(request(app.getHttpServer()).post(ISSUES)).set('Idempotency-Key', randomUUID())
      .send({ documentTypeCode: 'MATERIAL_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: lotId }] }).expect(201);
    return (response.body as { items: { documentIssueLogId: number }[] }).items[0].documentIssueLogId;
  }

  async function reportPrint(documentIssueLogId: number, outcome: 'SUCCEEDED' | 'FAILED'): Promise<void> {
    await fx.issuer(request(app.getHttpServer()).post(`${ISSUES}/${String(documentIssueLogId)}:report-print`)).set('Idempotency-Key', randomUUID())
      .send(outcome === 'FAILED' ? { outcome, failureReason: '프린터 없음' } : { outcome }).expect(200);
  }

  function popGet(path: string): request.Test {
    return request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${popToken}`);
  }

  function lotsOf(item: bigint, tab: string, page: number, size: number): request.Test {
    return popGet(LOTS).query({ plantId: Number(ids.plant), supplierId: Number(ids.supplier), itemId: Number(item), tab, page, size });
  }

  function webLots(item: bigint, tab: string, page: number, size: number): request.Test {
    return request(app.getHttpServer()).get(LOTS).set('Cookie', cookie)
      .query({ plantId: Number(ids.plant), supplierId: Number(ids.supplier), itemId: Number(item), tab, page, size });
  }

  async function print(lotId: number): Promise<void> {
    await request(app.getHttpServer()).post(ISSUES).set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .send({ documentTypeCode: 'MATERIAL_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: lotId }] }).expect(201);
  }

  /** LOT 을 다 처리해 발행 묶음만 남은 조합 — 묶음은 지우는 코드가 없어 목록에 계속 선다. */
  async function makeIdleBatch(supplier: bigint, item: bigint): Promise<void> {
    await prisma.material_lot_batch.create({
      data: { plant_id: ids.plant, supplier_id: supplier, item_id: item, lot_qty: 100, lot_count: 1, created_channel_code: 'WEB' },
    });
  }

  async function makeOrder(item: bigint, orderDate: string, quantities: number[], supplier = ids.supplier): Promise<{ orderId: bigint; lineIds: bigint[] }> {
    seq += 1;
    const order = await prisma.purchase_order.create({
      data: {
        purchase_order_no: `${PREFIX}-PO-${String(seq).padStart(3, '0')}`, supplier_id: supplier, business_unit_id: ids.unit,
        plant_id: ids.plant, order_date: new Date(`${orderDate}T00:00:00.000Z`), status_code: 'CONFIRMED',
      },
    });
    const lineIds: bigint[] = [];
    for (const [index, ordered] of quantities.entries()) {
      lineIds.push((await prisma.purchase_order_line.create({
        data: { purchase_order_id: order.purchase_order_id, line_no: index + 1, item_id: item, uom_id: ids.ea, ordered_qty: ordered },
      })).purchase_order_line_id);
    }
    return { orderId: order.purchase_order_id, lineIds };
  }

  async function terminalToken(plant: bigint, type: 'POP' | 'MOBILE'): Promise<string> {
    seq += 1;
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-T${String(seq)}`, plant_id: plant, terminal_type_code: type, status_code: 'RUNNING' },
    });
    return jwt.sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plant) });
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: 'P/O미리생성법인', country_code: 'VN', timezone_code: TZ },
    });
    ids.unit = (await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: 'P/O미리생성사업부' },
    })).business_unit_id;
    for (const [name, code] of [['plant', 'P'], ['foreignPlant', 'PF']] as const) {
      ids[name] = (await prisma.plant.create({
        data: { legal_entity_id: entity.legal_entity_id, business_unit_id: ids.unit, plant_code: `${PREFIX}-${code}`,
          plant_name: `P/O미리생성공장 ${code}`, timezone_code: TZ },
      })).plant_id;
    }
    ids.ea = (await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    ids.box = (await prisma.uom.findFirstOrThrow({ where: { uom_code: 'BOX' } })).uom_id;
    const items: [string, string, Record<string, unknown>][] = [
      ['itemA', 'A', {}], ['itemA2', 'A2', {}], ['itemP', 'P', {}], ['itemN', 'N', {}], ['itemH', 'H', {}], ['itemE', 'E', {}],
      ['itemF', 'F', {}], ['itemI', 'I', {}], ['itemD', 'D', { default_package_uom_id: null, default_package_count: null }],
      ['itemJ', 'J', {}], ['itemK', 'K', { default_package_uom_id: null, default_package_count: null }],
      ['itemL', 'L', { default_package_uom_id: null, default_package_count: null }],
      ['itemZ', 'Z', {}], ['itemS', 'S', {}], ['itemT', 'T', {}], ['itemU', 'U', {}],
      ['itemV', 'V', { default_lot_storage_uom_id: null, default_production_lot_size: null, default_package_uom_id: null, default_package_count: null }],
      ['itemQ', 'Q', { default_production_lot_size: 2.5, default_package_count: 5 }],
      ['itemB', 'B', { default_lot_storage_uom_id: null, default_production_lot_size: null, default_package_uom_id: null, default_package_count: null }],
      ['itemB2', 'B2', { default_lot_storage_uom_id: null, default_production_lot_size: null, default_package_uom_id: null, default_package_count: null }],
      ['itemC', 'C', { default_lot_storage_uom_id: ids.box, default_production_lot_size: 1, default_package_uom_id: null, default_package_count: null }],
      ['itemW', 'W', {}], ['itemX', 'X', {}], ['itemR', 'R', {}], ['itemY', 'Y', {}],
    ];
    for (const [name, code, overrides] of items) {
      ids[name] = (await prisma.item.create({
        data: { item_code: `${PREFIX}-${code}`, item_name: `P/O미리생성자재${code}`, item_type_code: 'RAW_MATERIAL', base_uom_id: ids.ea,
          lot_controlled: true, inspection_required: false, default_lot_storage_uom_id: ids.ea, default_production_lot_size: 100,
          default_package_uom_id: ids.box, default_package_count: 10, ...overrides },
      })).item_id;
    }
    ids.supplier = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-S`, partner_name: `${PREFIX} 공급사` } })).partner_id;
    ids.worker = (await prisma.worker.create({
      data: { worker_no: WORKER_NO, worker_name: 'P/O미리생성작업자', business_unit_id: ids.unit, plant_id: ids.plant, status_code: 'EMPLOYED' },
    })).worker_id;
  }

  async function makeUser(suffix: string, permissions: string[]): Promise<string> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${suffix}`, user_name: `P/O미리생성 ${suffix}`, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_${suffix}`, role_name: `P/O미리생성 ${suffix}` } });
    await prisma.role_permission.createMany({ data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
  }

  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    const users = `SELECT app_user_id FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`;
    const roles = `SELECT role_id FROM app.role WHERE role_code LIKE '${PREFIX}%'`;
    const items = `SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`;
    const receipts = `SELECT inbound_receipt_id FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`;
    const inboundLots = `SELECT inbound_lot_id FROM trace.inbound_lot WHERE plant_id IN (${plants})`;
    const requests = `SELECT inspection_request_id FROM quality.inspection_request WHERE item_id IN (${items})`;
    const keyList = [...keys].map((key) => `'${key}'`).join(',');
    for (const sql of [
      `DELETE FROM app.document_issue_log WHERE lot_id IN (${lots})`,
      `DELETE FROM quality.inspection_request_event WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.inspection_request WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_plan_version WHERE inspection_plan_id IN (SELECT inspection_plan_id FROM quality.inspection_plan WHERE item_id IN (${items}))`,
      `DELETE FROM quality.inspection_plan WHERE item_id IN (${items})`,
      `DELETE FROM trace.inbound_lot_event WHERE inbound_lot_id IN (${inboundLots})`,
      `DELETE FROM trace.material_lot_po_plan WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_lifecycle_history WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_status_event WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_hold WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_external_identifier WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.inbound_lot WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.inbound_receipt_po_allocation WHERE inbound_receipt_line_id IN (SELECT inbound_receipt_line_id FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts}))`,
      `DELETE FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts})`,
      `DELETE FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.purchase_order_line WHERE purchase_order_id IN (SELECT purchase_order_id FROM logistics.purchase_order WHERE plant_id IN (${plants}))`,
      `DELETE FROM logistics.purchase_order WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.material_lot_batch WHERE plant_id IN (${plants})`,
      `DELETE FROM app.notification WHERE notification_event_id IN (SELECT notification_event_id FROM app.notification_event WHERE aggregate_type_code = 'INBOUND_RECEIPT' AND aggregate_id IN (${receipts}))`,
      `DELETE FROM app.notification_event WHERE aggregate_type_code = 'INBOUND_RECEIPT' AND aggregate_id IN (${receipts})`,
      `DELETE FROM audit.audit_event WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%')`,
      `DELETE FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`,
      ...(keyList === '' ? [] : [`DELETE FROM app.idempotency_record WHERE idempotency_key IN (${keyList})`]),
      `DELETE FROM app.idempotency_record WHERE app_user_id IN (${users})`,
      `DELETE FROM app.user_role WHERE app_user_id IN (${users})`,
      `DELETE FROM app.role_permission WHERE role_id IN (${roles})`,
      `DELETE FROM app.role WHERE role_code LIKE '${PREFIX}%'`,
      `DELETE FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
  }
});
