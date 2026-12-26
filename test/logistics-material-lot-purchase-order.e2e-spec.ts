/**
 * POP P-01-01 「공급사 → P/O → 발주 품목 체크 → 출력」 — P/O 표·발주 품목 표(사용자 2026-11-30).
 * POP 는 단말 토큰(작업자 없음 — 조회다), 웹(W-01-14)은 세션 계정으로 부른다. 공장을 따로 만들어 공장 전체 정렬을 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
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

const PREFIX = 'E14PO';
const TZ = 'Asia/Ho_Chi_Minh';
const ORDERS = '/api/logistics/material-lot-purchase-orders';
const LINES = '/api/logistics/material-lot-purchase-order-lines';
const LOTS = '/api/logistics/material-lots';
const PAIRS = '/api/logistics/material-lot-pairs';
const SUPPLIERS = '/api/logistics/material-lot-suppliers';
const ISSUES = '/api/app/document-issues';
// SL_CD 칸이 7자라 창고 코드도 7자 안으로.
const WAREHOUSE = { a: 'E14PWA', b: 'E14PWB' } as const;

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

interface Counts {
  unprintedCount: number;
  creatableCount: number;
  printedCount: number;
}

interface OrderRow extends Counts {
  purchaseOrderId: number;
  purchaseOrderNo: string;
  supplier: { supplierId: number; code: string };
  lineCount: number;
}

interface TabBody {
  items: { lotId: number; purchaseOrderLine: { purchaseOrderLineId: number } | null }[];
  page: { total: number };
  generation: { status: string; createdNow: number; creatableRemaining: number } | null;
}

interface LineRow extends Counts {
  purchaseOrderLineId: number;
  lineNo: number;
  item: { code: string };
  orderedQty: number;
  receivedQty: number;
  remainingQty: number;
  printableQty: number;
  defaultsStatus: string;
  lotDefaults: { lotQty: number } | null;
  lastIssuedAt: string | null;
}

describe('POP P-01-01 P/O 표·발주 품목 표 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let cookie: string;
  let popToken: string;
  const ids: Record<string, bigint> = {};
  const po: Record<string, { orderId: bigint; lineIds: bigint[]; no: string }> = {};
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
    cookie = await makeUser();
    popToken = await terminalToken('T1');
    // S1·A 는 P/O 둘(발주일 11-01·11-05)에 걸친다 — 몫은 발주일 순으로 라인에 떨어진다.
    po.p1 = await makeOrder(ids.s1, '2026-11-01', '2026-12-10', [[ids.itemA, 200], [ids.itemB, 100], [ids.itemA, 50, 'cancelled'], [ids.itemB, 30, 'received']]);
    po.p2 = await makeOrder(ids.s1, '2026-11-05', '2026-12-05', [[ids.itemA, 100]]);
    po.p3 = await makeOrder(ids.s2, '2026-11-02', null, [[ids.itemA, 100]], { erp_purchase_order_no: `${PREFIX}-ERP-77` });
    po.p4 = await makeOrder(ids.s2, '2026-11-03', '2026-12-01', [[ids.itemN, 50]]);
    po.p8 = await makeOrder(ids.s2, '2026-11-04', '2026-12-05', [[ids.itemB, 100]]);
    po.closed = await makeOrder(ids.s1, '2026-11-01', '2026-12-01', [[ids.itemA, 100]], { status_code: 'CLOSED' });
    po.done = await makeOrder(ids.s1, '2026-11-01', '2026-12-01', [[ids.itemA, 100, 'received'], [ids.itemB, 100, 'cancelled']]);
    po.foreign = await makeOrder(ids.s1, '2026-11-01', '2026-12-01', [[ids.itemA, 100]], { plant_id: ids.foreignPlant });
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('공급사를 비우면 공장의 남은 P/O 전부 — 할 일 먼저 · 납기 순(없으면 뒤) · 공급사 코드 · 발주번호 순, 조회는 LOT 을 만들지 않는다', async () => {
    const body = (await popGet(ORDERS).query({ plantId: Number(ids.plant) }).expect(200)).body as { items: OrderRow[]; page: { total: number } };
    expectShape('/logistics/material-lot-purchase-orders', body);
    // p4 는 기본값 없는 품목뿐이어도 라인에 LOT 하나를 만들 수 있어 할 일이다(사용자 2026-12-02) — 납기가 가장 빨라 맨 앞.
    // p2·p8 은 납기 12-05 로 같아 공급사 코드(S1 < S2) 순.
    expect(body.items.map((row) => row.purchaseOrderNo)).toEqual([po.p4.no, po.p2.no, po.p8.no, po.p1.no, po.p3.no]);
    expect(body.page.total).toBe(5);
    expect(body.items.find((row) => row.purchaseOrderNo === po.p1.no)).toMatchObject({
      supplier: { supplierId: Number(ids.s1), code: `${PREFIX}-S1` }, lineCount: 2, unprintedCount: 0, creatableCount: 3, printedCount: 0,
    });
    expect(await prisma.lot.count({ where: { plant_id: ids.plant } })).toBe(0);

    const second = (await popGet(ORDERS).query({ plantId: Number(ids.plant), page: 2, size: 2 }).expect(200)).body as { items: OrderRow[] };
    expect(second.items.map((row) => row.purchaseOrderNo)).toEqual([po.p8.no, po.p1.no]);
  });

  it('납기 기간 — 양 끝을 포함하고 한쪽만 줘도 된다, 납기 없는 P/O 는 빠지고 건수도 같은 조건이다', async () => {
    const found = async (query: Record<string, string | number>) => {
      const body = (await popGet(ORDERS).query({ plantId: Number(ids.plant), ...query }).expect(200)).body as { items: OrderRow[]; page: { total: number } };
      return [body.items.map((row) => row.purchaseOrderNo), body.page.total];
    };
    expect(await found({ expectedReceiptDateFrom: '2026-12-05', expectedReceiptDateTo: '2026-12-05' })).toEqual([[po.p2.no, po.p8.no], 2]);
    expect(await found({ expectedReceiptDateTo: '2026-12-04' })).toEqual([[po.p4.no], 1]);
    expect(await found({ expectedReceiptDateFrom: '2026-12-05', size: 1 })).toEqual([[po.p2.no], 3]);
  });

  it('라인 목록 — 남은 라인만(취소·다 받은 라인 빼고) 라인 번호 순, 수는 라인 몫 · P/O 표의 수는 라인 값의 합이다', async () => {
    const lines = await linesOf(po.p1.orderId);
    expectShape('/logistics/material-lot-purchase-order-lines', { items: lines });
    expect(lines.map((row) => [row.lineNo, row.item.code, row.orderedQty, row.receivedQty, row.remainingQty, row.creatableCount, row.defaultsStatus]))
      .toEqual([[1, `${PREFIX}-A`, 200, 0, 200, 2, 'OK'], [2, `${PREFIX}-B`, 100, 0, 100, 1, 'OK']]);
    // 기본값 없는 품목 — 라인의 남은 양 전체가 LOT 하나라 만들 수 있는 수는 1 이다(사용자 2026-12-02).
    expect((await linesOf(po.p4.orderId)).map((row) => [row.defaultsStatus, row.lotDefaults, row.remainingQty, row.creatableCount, row.printableQty]))
      .toEqual([['NO_DEFAULT', null, 50, 1, 50]]);
    expect(await linesOf(po.closed.orderId)).toEqual([]);
    expect(await linesOf(po.done.orderId)).toEqual([]);

    const orders = (await popGet(ORDERS).query({ plantId: Number(ids.plant) }).expect(200)).body as { items: OrderRow[] };
    for (const order of orders.items) {
      const rows = await linesOf(BigInt(order.purchaseOrderId));
      expect([order.lineCount, order.unprintedCount, order.creatableCount, order.printedCount]).toEqual([
        rows.length, sum(rows, 'unprintedCount'), sum(rows, 'creatableCount'), sum(rows, 'printedCount'),
      ]);
    }
  });

  it('다른 공장 P/O 의 라인 목록은 404', async () => {
    await popGet(LINES).query({ plantId: Number(ids.plant), purchaseOrderId: Number(po.foreign.orderId) }).expect(404);
  });

  it('⭐ 미출력 탭이 실제로 만든 수 = 라인 목록의 만들 수 있는 수 — 만든 뒤에는 라인마다 미출력·출력됨으로 옮겨 간다', async () => {
    const before = [...await linesOf(po.p1.orderId), ...await linesOf(po.p2.orderId)].filter((row) => row.item.code === `${PREFIX}-A`);
    const made = (await popGet(LOTS).query({
      plantId: Number(ids.plant), supplierId: Number(ids.s1), itemId: Number(ids.itemA), tab: 'UNPRINTED', page: 1, size: 20,
    }).expect(200)).body as { items: { lotId: number; purchaseOrderLine: { purchaseOrderLineId: number } }[]; generation: { createdNow: number } };
    expect(made.generation.createdNow).toBe(sum(before, 'creatableCount'));
    for (const row of before) {
      expect(made.items.filter((lot) => lot.purchaseOrderLine.purchaseOrderLineId === row.purchaseOrderLineId)).toHaveLength(row.creatableCount);
    }

    await print(made.items[0].lotId);
    const [a1, b1] = await linesOf(po.p1.orderId);
    expect([a1.unprintedCount, a1.printedCount, a1.creatableCount]).toEqual([1, 1, 0]);
    expect(a1.lastIssuedAt).not.toBeNull();
    expect([b1.unprintedCount, b1.creatableCount, b1.lastIssuedAt]).toEqual([0, 1, null]);
    expect((await linesOf(po.p2.orderId)).map((row) => [row.unprintedCount, row.creatableCount])).toEqual([[1, 0]]);
  });

  it('supplierId 를 주면 그 공급사 P/O 만', async () => {
    const body = (await popGet(ORDERS).query({ plantId: Number(ids.plant), supplierId: Number(ids.s2) }).expect(200)).body as { items: OrderRow[] };
    expect(body.items.map((row) => row.purchaseOrderNo)).toEqual([po.p4.no, po.p8.no, po.p3.no]);
  });

  it('q 는 MES·ERP 발주번호 · 공급사 코드·이름 · 남은 라인의 품목 코드·이름을 찾는다', async () => {
    const find = async (q: string) => ((await request(app.getHttpServer()).get(ORDERS).set('Cookie', cookie)
      .query({ plantId: Number(ids.plant), q }).expect(200)).body as { items: OrderRow[] }).items.map((row) => row.purchaseOrderNo).sort();
    expect(await find(po.p2.no.slice(-6))).toEqual([po.p2.no]);
    expect(await find('erp-77')).toEqual([po.p3.no]);
    expect(await find(`${PREFIX} 둘째`)).toEqual([po.p3.no, po.p4.no, po.p8.no].sort());
    // p1 의 B 라인(남음) · p8 — 다 받은·취소된 B 라인만 있는 P/O 는 남은 P/O 가 아니다.
    expect(await find(`${PREFIX}-B`)).toEqual([po.p1.no, po.p8.no].sort());
    expect(await find('P/O목록자재N')).toEqual([po.p4.no]);
  });

  describe('P/O 라인 몫만 만들기 — material-lots?purchaseOrderLineId', () => {
    const comboC = () => ({ plantId: Number(ids.plant), supplierId: Number(ids.s1), itemId: Number(ids.itemC) });
    let early: bigint;
    let late: bigint;

    beforeAll(async () => {
      early = (await makeOrder(ids.s1, '2026-11-01', '2026-12-20', [[ids.itemC, 100]])).lineIds[0];
      late = (await makeOrder(ids.s1, '2026-11-05', '2026-12-20', [[ids.itemC, 200]])).lineIds[0];
    });

    it('⭐ 라인을 주면 그 라인 몫만 만든다 — 같은 품목의 앞 P/O 라인 몫은 남고, 품목 합계는 그대로다', async () => {
      const made = await lineTab(late, 'UNPRINTED');
      expect(made.generation).toEqual({ status: 'OK', createdNow: 2, creatableRemaining: 0 });
      expect(made.page.total).toBe(2);
      expect(made.items.map((lot) => lot.purchaseOrderLine?.purchaseOrderLineId)).toEqual([Number(late), Number(late)]);
      // 조합 합으로만 덮으면 뒤 P/O 몫 200 이 앞 P/O 라인 100 을 덮은 것으로 보여 앞 라인이 0 이 된다.
      expect((await lineOf(early)).creatableCount).toBe(1);
      expect([(await lineOf(late)).unprintedCount, (await lineOf(late)).creatableCount]).toEqual([2, 0]);

      const all = (await popGet(LOTS).query({ ...comboC(), tab: 'UNPRINTED', page: 1, size: 20 }).expect(200)).body as TabBody;
      expect(all.generation).toMatchObject({ createdNow: 1, creatableRemaining: 0 });
      expect(all.items.map((lot) => lot.purchaseOrderLine?.purchaseOrderLineId)).toEqual([Number(late), Number(late), Number(early)]);
    });

    it('라인을 주면 네 탭과 total·generation 모두 그 라인 기준이다', async () => {
      await print((await lineTab(late, 'UNPRINTED')).items[0].lotId);
      expect((await lineTab(late, 'PRINTED')).page.total).toBe(1);
      expect((await lineTab(early, 'PRINTED')).page.total).toBe(0);
      const unprinted = await lineTab(late, 'UNPRINTED');
      expect([unprinted.page.total, unprinted.generation?.createdNow, unprinted.generation?.creatableRemaining]).toEqual([1, 0, 0]);
      expect((await lineTab(early, 'UNPRINTED')).page.total).toBe(1);
    });

    it('라인이 그 공장·공급사·품목의 것이 아니면 400 INVALID — 아무것도 만들지 않는다', async () => {
      const before = await prisma.lot.count({ where: { plant_id: ids.plant } });
      for (const query of [
        { ...comboC(), supplierId: Number(ids.s2), purchaseOrderLineId: Number(early) },
        { ...comboC(), itemId: Number(ids.itemA), purchaseOrderLineId: Number(early) },
        { ...comboC(), itemId: Number(ids.itemA), purchaseOrderLineId: Number(po.foreign.lineIds[0]) },
        { ...comboC(), purchaseOrderLineId: 999999999 },
      ]) {
        const body = (await popGet(LOTS).query({ ...query, tab: 'UNPRINTED' }).expect(400)).body as { errors: { field?: string; code: string }[] };
        expect(body.errors).toEqual([expect.objectContaining({ field: 'purchaseOrderLineId', code: 'INVALID' })]);
      }
      expect(await prisma.lot.count({ where: { plant_id: ids.plant } })).toBe(before);
    });

    async function lineTab(line: bigint, tab: string): Promise<TabBody> {
      return (await popGet(LOTS).query({ ...comboC(), tab, purchaseOrderLineId: Number(line), page: 1, size: 20 }).expect(200)).body as TabBody;
    }

    async function lineOf(line: bigint): Promise<LineRow> {
      const order = await prisma.purchase_order_line.findUniqueOrThrow({ where: { purchase_order_line_id: line } });
      return (await linesOf(order.purchase_order_id)).find((row) => row.purchaseOrderLineId === Number(line)) as LineRow;
    }
  });

  it('⭐ 미출력 수량(printableQty)은 LOT 수량의 합 — 만들 LOT 까지 세고 뽑은 만큼 줄어든다(omf-mes-client#2850)', async () => {
    const supplier = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-S4`, partner_name: `${PREFIX} 넷째 공급사` } })).partner_id;
    // LOT 크기 100 — 100 · 100 · 50 세 장. 매수 × 크기로 세면 300 이 된다.
    const { orderId } = await makeOrder(supplier, '2026-11-20', '2026-12-31', [[ids.itemC, 250]]);
    const state = async () => {
      const [line] = await linesOf(orderId);
      return [line.unprintedCount, line.creatableCount, line.printedCount, line.printableQty];
    };
    const unprinted = async (size: number) => ((await popGet(LOTS).query({
      plantId: Number(ids.plant), supplierId: Number(supplier), itemId: Number(ids.itemC), tab: 'UNPRINTED', page: 1, size,
    }).expect(200)).body as TabBody).items;
    expect(await state()).toEqual([0, 3, 0, 250]);

    await unprinted(1);
    expect(await state()).toEqual([1, 2, 0, 250]);

    const [first, second] = await unprinted(20);
    await print(first.lotId);
    expect(await state()).toEqual([2, 0, 1, 150]);

    await print(second.lotId);
    expect(await state()).toEqual([1, 0, 2, 50]);
  });

  describe('창고 단말은 입고창고(SL_CD)가 자기 창고인 라인만 (사용자 2026-12-13)', () => {
    const tokens: Record<'a' | 'b', string> = { a: '', b: '' };
    let mixed: { orderId: bigint; lineIds: bigint[] };
    let onlyB: { orderId: bigint; lineIds: bigint[] };

    beforeAll(async () => {
      ids.s3 = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-S3`, partner_name: `${PREFIX} 셋째 공급사` } })).partner_id;
      for (const key of ['a', 'b'] as const) {
        const warehouse = await prisma.warehouse.create({
          data: { plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: WAREHOUSE[key], warehouse_name: `P/O목록창고 ${key}`,
            warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION' },
        });
        tokens[key] = await terminalToken(`T-${key}`, warehouse.warehouse_id);
      }
      // 라인마다 입고창고가 다르다 — 셋째 라인은 MES 에서 만든 P/O 처럼 SL_CD 가 없다.
      mixed = await makeOrder(ids.s3, '2026-11-10', '2026-12-15', [[ids.itemA, 100], [ids.itemB, 100], [ids.itemC, 100]]);
      onlyB = await makeOrder(ids.s3, '2026-11-11', '2026-12-16', [[ids.itemB, 100]]);
      await storeAt(mixed.lineIds[0], WAREHOUSE.a);
      await storeAt(mixed.lineIds[1], WAREHOUSE.b);
      await storeAt(onlyB.lineIds[0], WAREHOUSE.b);
    });

    it('⭐ P/O 표 — 자기 창고 라인이 없는 P/O 는 빠지고, 라인 수·합계는 자기 창고 라인과 SL_CD 없는 라인만 센다', async () => {
      const a = await ordersAs(tokens.a);
      expect(a.map((row) => [row.purchaseOrderId, row.lineCount])).toEqual([[Number(mixed.orderId), 2]]);
      const aLines = await linesAs(tokens.a, mixed.orderId);
      for (const key of ['unprintedCount', 'creatableCount', 'printedCount'] as const) expect(a[0][key]).toBe(sum(aLines, key));

      const b = await ordersAs(tokens.b);
      expect(b.map((row) => [row.purchaseOrderId, row.lineCount])).toEqual([[Number(mixed.orderId), 2], [Number(onlyB.orderId), 1]]);
    });

    it('창고 없는 단말과 관리웹은 공장 전체 라인을 본다', async () => {
      expect((await ordersAs(popToken)).map((row) => row.lineCount)).toEqual([3, 1]);
      const web = (await request(app.getHttpServer()).get(ORDERS).set('Cookie', cookie)
        .query({ plantId: Number(ids.plant), supplierId: Number(ids.s3) }).expect(200)).body as { items: OrderRow[] };
      expect(web.items.map((row) => row.lineCount)).toEqual([3, 1]);
      expect((await linesAs(popToken, mixed.orderId)).map((row) => row.purchaseOrderLineId)).toEqual(mixed.lineIds.map(Number));
    });

    it('q 의 품목 찾기도 자기 창고 라인만 — 다른 창고 라인의 품목으로는 찾지 못한다', async () => {
      expect((await ordersAs(tokens.a, { q: `${PREFIX}-B` })).map((row) => row.purchaseOrderId)).toEqual([]);
      expect((await ordersAs(tokens.a, { q: `${PREFIX}-A` })).map((row) => row.purchaseOrderId)).toEqual([Number(mixed.orderId)]);
    });

    it('발주 품목 표 — 자기 창고 라인과 SL_CD 없는 라인만', async () => {
      expect((await linesAs(tokens.a, mixed.orderId)).map((row) => row.purchaseOrderLineId)).toEqual([mixed.lineIds[0], mixed.lineIds[2]].map(Number));
      expect((await linesAs(tokens.b, mixed.orderId)).map((row) => row.purchaseOrderLineId)).toEqual([mixed.lineIds[1], mixed.lineIds[2]].map(Number));
      expect(await linesAs(tokens.a, onlyB.orderId)).toEqual([]);
    });

    it('⭐ 다른 창고 라인의 LOT 탭은 400 INVALID — 아무것도 만들지 않는다 · 자기 창고 라인은 만든다', async () => {
      const combo = { plantId: Number(ids.plant), supplierId: Number(ids.s3), itemId: Number(ids.itemB), tab: 'UNPRINTED', page: 1, size: 20 };
      const before = await prisma.lot.count({ where: { plant_id: ids.plant } });
      const body = (await request(app.getHttpServer()).get(LOTS).set('Authorization', `Bearer ${tokens.a}`)
        .query({ ...combo, purchaseOrderLineId: Number(mixed.lineIds[1]) }).expect(400)).body as { errors: { field?: string; code: string }[] };
      expect(body.errors).toEqual([expect.objectContaining({ field: 'purchaseOrderLineId', code: 'INVALID' })]);
      expect(await prisma.lot.count({ where: { plant_id: ids.plant } })).toBe(before);

      const made = (await request(app.getHttpServer()).get(LOTS).set('Authorization', `Bearer ${tokens.b}`)
        .query({ ...combo, purchaseOrderLineId: Number(mixed.lineIds[1]) }).expect(200)).body as TabBody;
      expect(made.generation).toMatchObject({ status: 'OK', createdNow: 1 });
    });

    // [공급사] 탭·탭 숫자(사용자 2026-12-14 · #1423 후속) — 위 시험이 B 창고 라인(mixed 둘째) 몫 미출력 LOT 하나를 만들어 두었다.
    it('⭐ [공급사] 품목 표 — 다른 창고 라인 몫은 미출력·만들 수에서 빠지고, 다른 창고 라인으로만 생긴 조합은 없다(발행 묶음이 있는 조합은 남는다)', async () => {
      const a = await pairsAs(tokens.a);
      const b = await pairsAs(tokens.b);
      const all = await pairsAs(popToken);
      expect(a.map((row) => [row.item.itemId, row.unprintedCount, row.creatableCount])).toEqual([
        [Number(ids.itemA), 0, all.find((row) => row.item.itemId === Number(ids.itemA))?.creatableCount],
        [Number(ids.itemB), 0, 0],
        [Number(ids.itemC), 0, all.find((row) => row.item.itemId === Number(ids.itemC))?.creatableCount],
      ]);
      expect(b.map((row) => row.item.itemId)).toEqual([Number(ids.itemB), Number(ids.itemC)]);
      // 할 일(정렬)도 같은 기준 — A 창고 단말에서 B 는 다른 창고 라인만 모자라 할 일이 없어 뒤로 간다.
      const busyFirst = ((await request(app.getHttpServer()).get(PAIRS).set('Authorization', `Bearer ${tokens.a}`)
        .query({ plantId: Number(ids.plant), q: `${PREFIX}-S3` }).expect(200)).body as { items: { item: { itemId: number } }[] }).items;
      expect(busyFirst.map((row) => row.item.itemId)).toEqual([Number(ids.itemA), Number(ids.itemC), Number(ids.itemB)]);
      const counts = (row?: Counts) => [row?.unprintedCount, row?.creatableCount, row?.printedCount];
      expect(counts(b.find((row) => row.item.itemId === Number(ids.itemB)))).toEqual(counts(all.find((row) => row.item.itemId === Number(ids.itemB))));
    });

    it('⭐ 탭 숫자(summary.unprintedCount)와 공급사 수도 같은 기준 — 창고 없는 단말·B 창고 단말은 그대로', async () => {
      const summary = async (token: string) => ((await request(app.getHttpServer()).get(PAIRS).set('Authorization', `Bearer ${token}`)
        .query({ plantId: Number(ids.plant), page: 1, size: 1 }).expect(200)).body as { summary: { unprintedCount: number } }).summary.unprintedCount;
      const all = await summary(popToken);
      expect([await summary(tokens.a), await summary(tokens.b)]).toEqual([all - 1, all]);

      const supplier = async (token: string) => {
        const res = await request(app.getHttpServer()).get(SUPPLIERS).set('Authorization', `Bearer ${token}`).query({ plantId: Number(ids.plant), size: 100 }).expect(200);
        expectShape('/logistics/material-lot-suppliers', res.body);
        return (res.body as { items: (Counts & { supplier: { supplierId: number }; pairCount: number })[] }).items.find((row) => row.supplier.supplierId === Number(ids.s3));
      };
      const pairsA = await pairsAs(tokens.a);
      expect(await supplier(tokens.a)).toMatchObject({ pairCount: 3, unprintedCount: 0, creatableCount: sum(pairsA, 'creatableCount') });
      expect(await supplier(tokens.b)).toMatchObject({ pairCount: 2, unprintedCount: 1 });
      expect(await supplier(popToken)).toMatchObject({ pairCount: 3, unprintedCount: 1 });
    });

    it('⭐ 품목 단위 LOT 탭 — 다른 창고 라인 몫은 만들지도 보이지도 않고, 수동 LOT·SL_CD 없는 라인 몫은 보인다', async () => {
      const tab = (token: string, itemId: bigint) => request(app.getHttpServer()).get(LOTS).set('Authorization', `Bearer ${token}`)
        .query({ plantId: Number(ids.plant), supplierId: Number(ids.s3), itemId: Number(itemId), tab: 'UNPRINTED', page: 1, size: 20 });
      const before = await prisma.lot.count({ where: { plant_id: ids.plant } });
      const hidden = (await tab(tokens.a, ids.itemB).expect(200)).body as TabBody;
      expect([hidden.items, hidden.page.total, hidden.generation]).toEqual([[], 0, { status: 'NO_OPEN_PO', createdNow: 0, creatableRemaining: 0 }]);
      expect(await prisma.lot.count({ where: { plant_id: ids.plant } })).toBe(before);

      await request(app.getHttpServer()).post('/api/logistics/material-lot-batches').set('Cookie', cookie).set('Idempotency-Key', randomUUID()).send({
        plantId: Number(ids.plant), supplierId: Number(ids.s3), itemId: Number(ids.itemB), lotQty: 10, package: null, lotCount: 1,
        businessDate: new Date().toISOString().slice(0, 10), occurredAt: new Date().toISOString(),
      }).expect(201);
      const manual = (await tab(tokens.a, ids.itemB).expect(200)).body as TabBody;
      expect(manual.items.map((row) => row.purchaseOrderLine)).toEqual([null]);
      // B 창고 단말은 B 라인 몫(미리 있던 것 + 이번에 만든 것)과 수동 LOT 을 본다.
      const own = (await tab(tokens.b, ids.itemB).expect(200)).body as TabBody;
      expect(own.items.filter((row) => row.purchaseOrderLine === null)).toHaveLength(1);
      expect(own.items.filter((row) => row.purchaseOrderLine?.purchaseOrderLineId === Number(mixed.lineIds[1])).length).toBeGreaterThanOrEqual(1);

      // SL_CD 없는 라인 몫은 A 창고 단말이 만들어도 B 창고 단말에 보인다.
      const shared = (await tab(tokens.a, ids.itemC).expect(200)).body as TabBody;
      expect(shared.generation?.createdNow).toBeGreaterThan(0);
      expect(((await tab(tokens.b, ids.itemC).expect(200)).body as TabBody).items.map((row) => row.lotId)).toEqual(shared.items.map((row) => row.lotId));
    });

    async function pairsAs(token: string): Promise<(Counts & { item: { itemId: number } })[]> {
      const res = await request(app.getHttpServer()).get(PAIRS).set('Authorization', `Bearer ${token}`)
        .query({ plantId: Number(ids.plant), supplierId: Number(ids.s3), size: 100 }).expect(200);
      expectShape('/logistics/material-lot-pairs', res.body);
      return ((res.body as { items: (Counts & { item: { itemId: number } })[] }).items).sort((x, y) => x.item.itemId - y.item.itemId);
    }

    async function storeAt(lineId: bigint, code: string): Promise<void> {
      await prisma.purchase_order_line.update({ where: { purchase_order_line_id: lineId }, data: { erp_storage_location_code: code } });
    }

    async function ordersAs(token: string, query: Record<string, string> = {}): Promise<OrderRow[]> {
      const res = await request(app.getHttpServer()).get(ORDERS).set('Authorization', `Bearer ${token}`)
        .query({ plantId: Number(ids.plant), supplierId: Number(ids.s3), ...query }).expect(200);
      expectShape('/logistics/material-lot-purchase-orders', res.body);
      return (res.body as { items: OrderRow[] }).items;
    }

    async function linesAs(token: string, orderId: bigint): Promise<LineRow[]> {
      return ((await request(app.getHttpServer()).get(LINES).set('Authorization', `Bearer ${token}`)
        .query({ plantId: Number(ids.plant), purchaseOrderId: Number(orderId) }).expect(200)).body as { items: LineRow[] }).items;
    }
  });

  function popGet(path: string): request.Test {
    return request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${popToken}`);
  }

  async function linesOf(orderId: bigint): Promise<LineRow[]> {
    return ((await popGet(LINES).query({ plantId: Number(ids.plant), purchaseOrderId: Number(orderId) }).expect(200)).body as { items: LineRow[] }).items;
  }

  function sum(rows: Counts[], key: keyof Counts): number {
    return rows.reduce((total, row) => total + row[key], 0);
  }

  async function print(lotId: number): Promise<void> {
    await request(app.getHttpServer()).post(ISSUES).set('Cookie', cookie).set('Idempotency-Key', randomUUID())
      .send({ documentTypeCode: 'MATERIAL_LOT_LABEL', targets: [{ targetTypeCode: 'LOT', targetId: lotId }] }).expect(201);
  }

  async function makeOrder(
    supplier: bigint, orderDate: string, expected: string | null, lines: [bigint, number, ('cancelled' | 'received')?][],
    header: { erp_purchase_order_no?: string; status_code?: string; plant_id?: bigint } = {},
  ): Promise<{ orderId: bigint; lineIds: bigint[]; no: string }> {
    seq += 1;
    const no = `${PREFIX}-PO-${String(seq).padStart(3, '0')}`;
    const order = await prisma.purchase_order.create({
      data: {
        purchase_order_no: no, supplier_id: supplier, business_unit_id: ids.unit, plant_id: ids.plant, status_code: 'CONFIRMED',
        order_date: new Date(`${orderDate}T00:00:00.000Z`), expected_receipt_date: expected === null ? null : new Date(`${expected}T00:00:00.000Z`),
        ...header,
      },
    });
    const lineIds: bigint[] = [];
    for (const [index, [item, ordered, state]] of lines.entries()) {
      lineIds.push((await prisma.purchase_order_line.create({
        data: { purchase_order_id: order.purchase_order_id, line_no: index + 1, item_id: item, uom_id: ids.ea, ordered_qty: ordered,
          received_qty: state === 'received' ? ordered : 0, cancelled_at: state === 'cancelled' ? new Date() : null },
      })).purchase_order_line_id);
    }
    return { orderId: order.purchase_order_id, lineIds, no };
  }

  async function terminalToken(code: string, warehouseId: bigint | null = null): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: ids.plant, terminal_type_code: 'POP', status_code: 'RUNNING', warehouse_id: warehouseId },
    });
    return jwt.sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(ids.plant) });
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: 'P/O목록법인', country_code: 'VN', timezone_code: TZ },
    });
    ids.unit = (await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: 'P/O목록사업부' },
    })).business_unit_id;
    for (const [name, code] of [['plant', 'P'], ['foreignPlant', 'PF']] as const) {
      ids[name] = (await prisma.plant.create({
        data: { legal_entity_id: entity.legal_entity_id, business_unit_id: ids.unit, plant_code: `${PREFIX}-${code}`,
          plant_name: `P/O목록공장 ${code}`, timezone_code: TZ },
      })).plant_id;
    }
    ids.ea = (await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    const items: [string, string, Record<string, unknown>][] = [
      ['itemA', 'A', {}], ['itemB', 'B', {}], ['itemC', 'C', {}], ['itemN', 'N', { default_lot_storage_uom_id: null, default_production_lot_size: null }],
    ];
    for (const [name, code, overrides] of items) {
      ids[name] = (await prisma.item.create({
        data: { item_code: `${PREFIX}-${code}`, item_name: `P/O목록자재${code}`, item_type_code: 'RAW_MATERIAL', base_uom_id: ids.ea,
          lot_controlled: true, inspection_required: false, default_lot_storage_uom_id: ids.ea, default_production_lot_size: 100, ...overrides },
      })).item_id;
    }
    ids.s1 = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-S1`, partner_name: `${PREFIX} 첫째 공급사` } })).partner_id;
    ids.s2 = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-S2`, partner_name: `${PREFIX} 둘째 공급사` } })).partner_id;
  }

  async function makeUser(): Promise<string> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-ALL`, user_name: 'P/O목록 ALL', status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_ALL`, role_name: 'P/O목록 ALL' } });
    await prisma.role_permission.createMany({ data: PERMISSIONS.map((permission) => ({ role_id: role.role_id, permission_code: permission.code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
  }

  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    const users = `SELECT app_user_id FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`;
    for (const sql of [
      `DELETE FROM app.document_issue_log WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.material_lot_po_plan WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_lifecycle_history WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_status_event WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_external_identifier WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.material_lot_batch WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.purchase_order_line WHERE purchase_order_id IN (SELECT purchase_order_id FROM logistics.purchase_order WHERE plant_id IN (${plants}))`,
      `DELETE FROM logistics.purchase_order WHERE plant_id IN (${plants})`,
      `DELETE FROM audit.audit_event WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%')`,
      `DELETE FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.location WHERE warehouse_id IN (SELECT warehouse_id FROM mdm.warehouse WHERE plant_id IN (${plants})) AND parent_location_id IS NOT NULL`,
      `DELETE FROM mdm.location WHERE warehouse_id IN (SELECT warehouse_id FROM mdm.warehouse WHERE plant_id IN (${plants}))`,
      `DELETE FROM mdm.warehouse WHERE plant_id IN (${plants})`,
      `DELETE FROM app.idempotency_record WHERE app_user_id IN (${users})`,
      `DELETE FROM app.user_role WHERE app_user_id IN (${users})`,
      `DELETE FROM app.role_permission WHERE role_id IN (SELECT role_id FROM app.role WHERE role_code LIKE '${PREFIX}%')`,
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
