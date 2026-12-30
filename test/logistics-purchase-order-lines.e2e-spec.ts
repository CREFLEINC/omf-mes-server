/**
 * 입하 예정(W-01-09) — 오른쪽 표 P/O 라인 목록 `GET /logistics/purchase-order-lines`(장부 P-78 · P-85 · #741)와
 * 왼쪽 표 P/O 목록 `GET /logistics/purchase-orders` 에 더한 묶음 값·조건(P-85). 두 표가 같은 기준(남은 라인·지연)을 쓰는지 함께 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { PurchaseOrderRemainingItemsService } from '../src/logistics/purchase-order/purchase-order-remaining-items.service';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'E2E-POLINES';
const PATH = '/api/logistics/purchase-order-lines';
const PAST = '2000-01-10';
const SOON = '2099-01-01';
const LATER = '2099-12-01';

interface Item {
  purchaseOrderId: number;
  purchaseOrderNo: string;
  lineNo: number;
  remainingQty: number;
  receiptStatusCode: string;
  expectedReceiptDate: string | null;
  erpPurchaseOrderNo: string | null;
}
interface Page {
  items: Item[];
  page: { page: number; size: number; total: number };
}

describe('입하 예정 — 구매발주 라인 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string;
  const ids: Record<string, bigint> = {};
  let uoms: { uom_id: bigint; uom_code: string; uom_name: string }[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await fixtures();
    cookie = `${SESSION_COOKIE}=${app.get(JwtService).sign({ sub: Number(ids.user), typ: 'session' })}`;
  });

  afterAll(async () => {
    try {
      await cleanup();
    } finally {
      await app.close();
    }
  });

  const list = async (query: Record<string, string>): Promise<Page> =>
    (
      await request(app.getHttpServer())
        .get(PATH)
        .query({ plantId: ids.plant.toString(), ...query })
        .set('Cookie', cookie)
        .expect(200)
    ).body as Page;
  const keys = (page: Page): string[] => page.items.map((i) => `${i.purchaseOrderNo.slice(PREFIX.length + 1)}#${i.lineNo}`);

  it('⛔ 로그인이 없으면 401 이다', async () => {
    const response = await request(app.getHttpServer()).get(PATH).expect(401);
    expect(response.body.errors[0]).toMatchObject({ scope: 'screen', code: 'PERMISSION_DENIED' });
  });

  it('⛔ 틀린 질의는 칸마다 400 INVALID 다', async () => {
    const response = await request(app.getHttpServer())
      .get(PATH)
      .query({ plantId: 'abc', expectedReceiptDateTo: '2026-02-30', openOnly: 'yes' })
      .set('Cookie', cookie)
      .expect(400);
    const errors = response.body.errors.map((e: { field: string; code: string }) => `${e.field}:${e.code}`);
    expect(errors.sort()).toEqual(['expectedReceiptDateTo:INVALID', 'openOnly:INVALID', 'plantId:INVALID']);
  });

  it('⛔ P/O 목록의 납기·지연만 조건도 칸마다 400 INVALID 다', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/logistics/purchase-orders')
      .query({ expectedReceiptDateFrom: '2026-02-30', overdueOnly: 'yes' })
      .set('Cookie', cookie)
      .expect(400);
    const errors = response.body.errors.map((e: { field: string; code: string }) => `${e.field}:${e.code}`);
    expect(errors.sort()).toEqual(['expectedReceiptDateFrom:INVALID', 'overdueOnly:INVALID']);
  });

  it('⭐ 기본은 남은 라인만 — 다 받은·ERP 취소·취소 헤더 라인을 빼고 납기 순(없으면 뒤)이다', async () => {
    const page = await list({});
    expect(keys(page)).toEqual(['A#1', 'A#2', 'D#1', 'B#1']);
    expect(page.page.total).toBe(4);
    expect(page.items.map((i) => [i.receiptStatusCode, i.remainingQty])).toEqual([
      ['NOT_STARTED', 100],
      ['PARTIAL', 30],
      ['NOT_STARTED', 8],
      ['NOT_STARTED', 5],
    ]);
    expect(page.items[3].expectedReceiptDate).toBeNull();
  });

  it('openOnly=false 면 끝난 라인도 판정과 함께 싣는다 — 취소 라인의 남은 수량은 0', async () => {
    const page = await list({ openOnly: 'false' });
    expect(keys(page)).toEqual(['A#1', 'A#2', 'A#3', 'A#4', 'C#1', 'D#1', 'B#1', 'E#1', 'F#1', 'F#2']);
    expect(page.items.map((i) => `${i.receiptStatusCode}:${i.remainingQty}`)).toEqual([
      'NOT_STARTED:100',
      'PARTIAL:30',
      'COMPLETED:0',
      'CANCELLED:0',
      'CANCELLED:0',
      'NOT_STARTED:8',
      'NOT_STARTED:5',
      'CANCELLED:0',
      'NOT_STARTED:4',
      'NOT_STARTED:6',
    ]);
  });

  it('⭐ 납기 지남은 공장 현지 오늘보다 앞인 남은 라인만이다', async () => {
    expect(keys(await list({ overdueOnly: 'true' }))).toEqual(['A#1', 'A#2']);
  });

  it('납기 범위 · 품목 · 공급사 · ERP 발주번호 검색으로 거른다', async () => {
    expect(keys(await list({ expectedReceiptDateFrom: '2099-06-01' }))).toEqual(['D#1']);
    expect(keys(await list({ expectedReceiptDateTo: SOON }))).toEqual(['A#1', 'A#2']);
    expect(keys(await list({ itemId: ids.item2.toString() }))).toEqual(['A#2']);
    expect(keys(await list({ supplierId: ids.supplier2.toString() }))).toEqual(['D#1']);
    const byErp = await list({ q: `${PREFIX}-erp-a` });
    expect(keys(byErp)).toEqual(['A#1', 'A#2']);
    expect(byErp.items[0].erpPurchaseOrderNo).toBe(`${PREFIX}-ERP-A`);
  });

  it('⭐ 라인 행에 품목·공급사·단위의 코드와 이름을 싣는다', async () => {
    const [first] = (await list({})).items as unknown as Record<string, unknown>[];
    expect(first).toMatchObject({
      itemCode: `${PREFIX}-IT1`,
      itemName: `${PREFIX} 품목1`,
      supplierCode: `${PREFIX}-SUP1`,
      supplierName: `${PREFIX} 공급사1`,
      uomCode: uoms[0].uom_code,
      uomName: uoms[0].uom_name,
    });
  });

  it('⭐ purchaseOrderId 로 고른 P/O 의 라인만 받는다 — 다 보려면 openOnly=false', async () => {
    const id = ids.orderA.toString();
    expect(keys(await list({ purchaseOrderId: id }))).toEqual(['A#1', 'A#2']);
    expect(keys(await list({ purchaseOrderId: id, openOnly: 'false' }))).toEqual(['A#1', 'A#2', 'A#3', 'A#4']);
  });

  describe('PDA(단말)', () => {
    const terminalGet = async (type: string, query: Record<string, string> = {}): Promise<request.Test> => {
      const terminal = await prisma.terminal.upsert({
        where: { terminal_code: `${PREFIX}-${type}` },
        update: {},
        create: { terminal_code: `${PREFIX}-${type}`, plant_id: ids.plant, terminal_type_code: type, status_code: 'RUNNING' },
      });
      const token = app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version });
      return request(app.getHttpServer()).get(PATH).query(query).set('Authorization', `Bearer ${token}`);
    };

    it('⭐ 공장을 안 보내도 자기 공장의 남은 라인만 품목 코드·이름째 읽는다 — 다른 공장 P/O 는 id 로 찾아도 안 나온다', async () => {
      const other = await prisma.plant.create({
        data: { legal_entity_id: ids.legal, business_unit_id: ids.unit, plant_code: `${PREFIX}-2`, plant_name: PREFIX, timezone_code: 'Asia/Ho_Chi_Minh' },
      });
      const foreign = await order('X', PAST, 'REGISTERED', ids.supplier1, null, [{ qty: '3' }], other.plant_id);

      const page = (await terminalGet('MOBILE')).body as Page;
      expect(keys(page)).toEqual(['A#1', 'A#2', 'D#1', 'B#1']);
      expect(page.items[1]).toMatchObject({ itemCode: `${PREFIX}-IT2`, itemName: `${PREFIX} 품목2`, remainingQty: 30 });
      expect(((await terminalGet('MOBILE', { purchaseOrderId: foreign.toString() })).body as Page).items).toEqual([]);
      expect((await terminalGet('MOBILE', { plantId: other.plant_id.toString() })).status).toBe(401);
    });

    it('⛔ POP 은 읽지 못한다 — 창고로 거른 발주 품목 표(material-lot-purchase-order-lines)를 쓴다', async () => {
      expect((await terminalGet('POP')).status).toBe(401);
    });
  });

  it('쪽을 나눠도 순서가 이어진다', async () => {
    const second = await list({ page: '2', size: '1' });
    expect(keys(second)).toEqual(['A#2']);
    expect(second.page.total).toBe(4);
  });

  it('⭐ 발주 목록 openOnly 도 ERP 취소 라인만 남은 발주를 뺀다 — 같은 기준', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/logistics/purchase-orders')
      .query({ plantId: ids.plant.toString(), openOnly: 'true' })
      .set('Cookie', cookie)
      .expect(200);
    const numbers = (response.body.items as { purchaseOrderNo: string }[]).map((o) => o.purchaseOrderNo.slice(PREFIX.length + 1));
    expect(numbers.sort()).toEqual(['A', 'B', 'D']);
  });

  describe('P/O 목록 — 묶음 값', () => {
    interface Order {
      purchaseOrderNo: string;
      [key: string]: unknown;
    }
    const orders = async (query: Record<string, string>): Promise<Record<string, Order>> => {
      const response = await request(app.getHttpServer())
        .get('/api/logistics/purchase-orders')
        .query({ plantId: ids.plant.toString(), ...query })
        .set('Cookie', cookie)
        .expect(200);
      return Object.fromEntries(
        (response.body.items as Order[]).map((o) => [o.purchaseOrderNo.slice(PREFIX.length + 1), o]),
      );
    };

    it('⭐ 행마다 공급사 코드·이름, 라인 수·남은 라인 수, 취소 안 된 라인의 합계, 진행 상태를 싣는다', async () => {
      const all = await orders({});
      expect(Object.keys(all).sort()).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
      expect(all.A).toMatchObject({
        supplierCode: `${PREFIX}-SUP1`,
        supplierName: `${PREFIX} 공급사1`,
        lineCount: 4,
        openLineCount: 2,
        matchedLineCount: null,
        uomId: Number(uoms[0].uom_id),
        uomCode: uoms[0].uom_code,
        // 취소된 A#4(30)는 빼고 100 + 50 + 10.
        orderedQtyTotal: 160,
        receivedQtyTotal: 30,
        remainingQtyTotal: 130,
        receiptStatusCode: 'PARTIAL',
      });
      expect(all.C).toMatchObject({ receiptStatusCode: 'CANCELLED', openLineCount: 0, remainingQtyTotal: 0 });
      expect(all.E).toMatchObject({ receiptStatusCode: 'CANCELLED', lineCount: 1, uomId: null, orderedQtyTotal: null });
    });

    it('⭐ 단위가 섞인 P/O 는 합계와 단위를 비운다', async () => {
      expect((await orders({})).F).toMatchObject({
        lineCount: 2,
        uomId: null,
        uomCode: null,
        orderedQtyTotal: null,
        receivedQtyTotal: null,
        remainingQtyTotal: null,
        receiptStatusCode: 'NOT_STARTED',
      });
    });

    it('품목으로 찾으면 그 품목 라인 수를 싣는다', async () => {
      const found = await orders({ itemId: ids.item2.toString() });
      expect(Object.keys(found)).toEqual(['A']);
      expect(found.A.matchedLineCount).toBe(1);
    });

    it('⭐ 납기 범위 · 지연만 · 공급사 이름 검색으로 거른다', async () => {
      expect(Object.keys(await orders({ expectedReceiptDateFrom: SOON, expectedReceiptDateTo: SOON })).sort()).toEqual([
        'C',
      ]);
      expect(Object.keys(await orders({ overdueOnly: 'true' }))).toEqual(['A']);
      // 가드가 계약대로 boolean 으로 바꿔 넘긴다 — 글자 'false' 가 참이 되면 안 된다.
      expect(Object.keys(await orders({ overdueOnly: 'false' })).sort()).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
      expect(Object.keys(await orders({ supplierQ: '공급사2' }))).toEqual(['D']);
      expect(Object.keys(await orders({ supplierQ: `${PREFIX.toLowerCase()}-sup2` }))).toEqual(['D']);
    });
  });

  // 자기 발주를 더 만들므로 맨 뒤에 둔다 — 앞의 목록 시험은 공장의 발주를 모두 센다.
  describe('공급사의 남은 품목 합계 :remaining-items', () => {
    interface Remaining {
      items: { itemId: number; itemCode: string; uomId: number; remainingQty: number; shortageQty: number }[];
      purchaseOrders: { purchaseOrderId: number; remainingItemCount: number }[];
      erpStorageLocationCodes: string[];
    }
    const own: Record<string, bigint> = {};
    const query = (extra: Record<string, string> = {}): Record<string, string> => ({ plantId: ids.plant.toString(), supplierId: own.supplier.toString(), ...extra });
    const remaining = async (extra: Record<string, string> = {}): Promise<Remaining> =>
      (await request(app.getHttpServer()).get(`${PATH}:remaining-items`).query(query(extra)).set('Cookie', cookie).expect(200)).body as Remaining;
    const totals = (rows: { itemId: number; uomId: number; remainingQty: number }[]): [string, number][] => {
      const sums = new Map<string, number>();
      for (const row of rows) sums.set(`${row.itemId}:${row.uomId}`, (sums.get(`${row.itemId}:${row.uomId}`) ?? 0) + row.remainingQty);
      return [...sums];
    };

    beforeAll(async () => {
      own.supplier = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-SUP3`, partner_name: `${PREFIX} 공급사3` } })).partner_id;
      own.soon = await order('G', SOON, 'REGISTERED', own.supplier, null, [
        { qty: '10', item: ids.item2, warehouse: 'S530' },
        { qty: '5.5', received: '2', warehouse: 'S540' },
        { qty: '4', uom: uoms[1].uom_id, warehouse: 'S530' },
        { qty: '9', cancelled: true, warehouse: 'S999' },
        { qty: '6', received: '6', item: ids.item2, warehouse: 'S999' },
      ]);
      own.past = await order('H', PAST, 'REGISTERED', own.supplier, null, [{ qty: '7', warehouse: 'S530' }, { qty: '1' }]);
      own.undated = await order('I', null, 'REGISTERED', own.supplier, null, [{ qty: '2', item: ids.item2 }]);
      await order('J', PAST, 'CLOSED', own.supplier, null, [{ qty: '100', warehouse: 'S999' }]);
      await order('K', PAST, 'CANCELLED', own.supplier, null, [{ qty: '100', warehouse: 'S999' }]);
    });

    it('⭐ 품목 · 단위마다 더하고, 납기 순으로 처음 나온 차례로 준다 — P/O 마다 남은 품목 수와 입고창고도 함께', async () => {
      const body = await remaining();
      const [first, second] = uoms.map((uom) => Number(uom.uom_id));
      expect(body.items.map((item) => [item.itemCode, item.uomId, item.remainingQty, item.shortageQty])).toEqual([
        [`${PREFIX}-IT1`, first, 11.5, 0],
        [`${PREFIX}-IT2`, first, 12, 0],
        [`${PREFIX}-IT1`, second, 4, 0],
      ]);
      expect(body.purchaseOrders).toEqual([
        { purchaseOrderId: Number(own.past), remainingItemCount: 1 },
        { purchaseOrderId: Number(own.soon), remainingItemCount: 3 },
        { purchaseOrderId: Number(own.undated), remainingItemCount: 1 },
      ]);
      expect(body.erpStorageLocationCodes).toEqual(['S530', 'S540']);
    });

    it('⭐ 어느 조건이든 라인 목록을 다 받아 더한 값 · 차례와 같다', async () => {
      const conditions: Record<string, string>[] = [
        {}, { overdueOnly: 'true' }, { overdueOnly: 'false' }, { expectedReceiptDateFrom: SOON }, { expectedReceiptDateTo: SOON },
        { expectedReceiptDateFrom: PAST, expectedReceiptDateTo: PAST }, { purchaseOrderId: own.soon.toString() },
      ];
      for (const condition of conditions) {
        const lines = (await list({ supplierId: own.supplier.toString(), ...condition })).items as unknown as { itemId: number; uomId: number; remainingQty: number; purchaseOrderId: number }[];
        const body = await remaining(condition);
        expect(lines.length).toBeGreaterThan(0);
        expect([condition, totals(body.items)]).toEqual([condition, totals(lines)]);
        expect(body.purchaseOrders.map((row) => row.purchaseOrderId)).toEqual([...new Set(lines.map((line) => line.purchaseOrderId))]);
      }
    });

    it('⭐ 납기 지남은 공장 현지 날짜가 바뀐 때부터다', async () => {
      const at = async (now: string): Promise<number> =>
        (await app.get(PurchaseOrderRemainingItemsService).get({ plantId: Number(ids.plant), supplierId: Number(own.supplier), overdueOnly: true }, new Date(now))).items.length;
      expect(await at('2000-01-10T16:59:59Z')).toBe(0);
      expect(await at('2000-01-10T17:00:00Z')).toBe(1);
    });

    it('남은 것이 없으면 세 목록이 모두 빈다', async () => {
      expect(await remaining({ expectedReceiptDateFrom: LATER })).toEqual({ items: [], purchaseOrders: [], erpStorageLocationCodes: [] });
    });

    it('⛔ 단말은 PDA 만, 자기 공장만 읽는다', async () => {
      const status = async (type: string, extra: Record<string, string> = {}): Promise<number> => {
        const code = `${PREFIX}-R-${type}`;
        const terminal = await prisma.terminal.upsert({
          where: { terminal_code: code }, update: {}, create: { terminal_code: code, plant_id: ids.plant, terminal_type_code: type, status_code: 'RUNNING' },
        });
        const token = app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version });
        return (await request(app.getHttpServer()).get(`${PATH}:remaining-items`).query(query(extra)).set('Authorization', `Bearer ${token}`)).status;
      };
      expect([await status('MOBILE'), await status('MOBILE', { plantId: '999999999' }), await status('POP')]).toEqual([200, 401, 401]);
    });
  });

  async function fixtures(): Promise<void> {
    ids.user = (
      await prisma.app_user.create({ data: { login_id: `${PREFIX}-USER`, user_name: PREFIX, status_code: 'EMPLOYED' } })
    ).app_user_id;
    const legal = await prisma.legal_entity.create({
      data: { legal_entity_code: PREFIX, legal_entity_name: PREFIX, country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    ids.legal = legal.legal_entity_id;
    ids.unit = (
      await prisma.business_unit.create({
        data: { legal_entity_id: ids.legal, business_unit_code: PREFIX, business_unit_name: PREFIX },
      })
    ).business_unit_id;
    ids.plant = (
      await prisma.plant.create({
        data: {
          legal_entity_id: ids.legal,
          business_unit_id: ids.unit,
          plant_code: PREFIX,
          plant_name: PREFIX,
          timezone_code: 'Asia/Ho_Chi_Minh',
        },
      })
    ).plant_id;
    uoms = await prisma.uom.findMany({ orderBy: { uom_id: 'asc' }, take: 2 });
    const uom = uoms[0];
    ids.uom = uom.uom_id;
    for (const n of ['1', '2']) {
      ids[`item${n}`] = (
        await prisma.item.create({
          data: {
            item_code: `${PREFIX}-IT${n}`,
            item_name: `${PREFIX} 품목${n}`,
            item_type_code: 'RAW_MATERIAL',
            base_uom_id: uom.uom_id,
          },
        })
      ).item_id;
      ids[`supplier${n}`] = (
        await prisma.partner.create({ data: { partner_code: `${PREFIX}-SUP${n}`, partner_name: `${PREFIX} 공급사${n}` } })
      ).partner_id;
    }

    // A: 납기 지남 — 미입하 · 일부 · 다 받음 · ERP 취소
    ids.orderA = await order('A', PAST, 'REGISTERED', ids.supplier1, `${PREFIX}-ERP-A`, [
      { qty: '100' },
      { qty: '50', received: '20', item: ids.item2 },
      { qty: '10', received: '10' },
      { qty: '30', cancelled: true },
    ]);
    await order('B', null, 'REGISTERED', ids.supplier1, null, [{ qty: '5' }]);
    // C: 헤더 취소 — 라인은 취소 표시가 없어도 끝난 것이다.
    await order('C', SOON, 'CANCELLED', ids.supplier1, null, [{ qty: '7' }]);
    await order('D', LATER, 'REGISTERED', ids.supplier2, null, [{ qty: '8' }]);
    // E: 남은 라인이 ERP 취소 하나뿐 — 발주 목록 openOnly 에서도 빠져야 한다.
    await order('E', null, 'REGISTERED', ids.supplier1, null, [{ qty: '9', cancelled: true }]);
    // F: 단위가 섞였다 — 묶음 합계가 비어야 한다. 헤더가 종료라 남은 라인 목록에는 안 나온다.
    await order('F', null, 'CLOSED', ids.supplier1, null, [{ qty: '4' }, { qty: '6', uom: uoms[1].uom_id }]);
  }

  async function order(
    name: string,
    expected: string | null,
    status: string,
    supplier: bigint,
    erpNo: string | null,
    lines: { qty: string; received?: string; cancelled?: boolean; item?: bigint; uom?: bigint; warehouse?: string }[],
    plant = ids.plant,
  ): Promise<bigint> {
    const created = await prisma.purchase_order.create({
      data: {
        purchase_order_no: `${PREFIX}-${name}`,
        erp_purchase_order_no: erpNo,
        supplier_id: supplier,
        business_unit_id: ids.unit,
        plant_id: plant,
        order_date: new Date('2026-10-01T00:00:00.000Z'),
        expected_receipt_date: expected === null ? null : new Date(`${expected}T00:00:00.000Z`),
        status_code: status,
        purchase_order_line: {
          create: lines.map((line, index) => ({
            line_no: index + 1,
            item_id: line.item ?? ids.item1,
            uom_id: line.uom ?? ids.uom,
            ordered_qty: new Prisma.Decimal(line.qty),
            received_qty: new Prisma.Decimal(line.received ?? '0'),
            erp_storage_location_code: line.warehouse,
            cancelled_at: line.cancelled ? new Date('2026-10-10T00:00:00.000Z') : null,
          })),
        },
      },
    });
    return created.purchase_order_id;
  }

  async function cleanup(): Promise<void> {
    const orders = { purchase_order_no: { startsWith: `${PREFIX}-` } };
    await prisma.purchase_order_line.deleteMany({ where: { purchase_order: orders } });
    await prisma.purchase_order.deleteMany({ where: orders });
    await prisma.partner.deleteMany({ where: { partner_code: { startsWith: `${PREFIX}-` } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: `${PREFIX}-` } } });
    await prisma.terminal.deleteMany({ where: { terminal_code: { startsWith: `${PREFIX}-` } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({ where: { business_unit_code: PREFIX } });
    await prisma.legal_entity.deleteMany({ where: { legal_entity_code: PREFIX } });
    await prisma.app_user.deleteMany({ where: { login_id: `${PREFIX}-USER` } });
  }
});
