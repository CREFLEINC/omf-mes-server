/**
 * 고객사 출하지시서 조회 2건 — `GET /logistics/sales-orders`(목록) ·
 * `GET /logistics/sales-orders/{salesOrderId}`(단건). 화면 `W-04-01`(I-22 PR ②).
 *
 * ⭐ 이 리소스는 «수신본»이라 등록 오퍼레이션이 계약에 0건이고 `seed.ts` 도 `logistics.sales_order`
 *   에 한 행도 안 넣는다 — 픽스처를 Prisma 로 직접 INSERT 한다.
 * ⭐ 축마다 값을 둘 이상 세웠다(README §6-3 ⑵) — 라인 수 1·2·3 · `erp_sales_order_no` 있음/없음 ·
 *   `requested_delivery_date` 있음/없음 · `version_no` 1/7 · 상태 둘 · 고객 둘 · 날짜 다섯.
 * ⚠ 다른 스위트와 같은 DB 를 쓰므로 정리는 접두어(`SOE2E`)로만 한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { hashPassword } from '../src/auth/password';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-sales-order-probe';
const PASSWORD = 'SO-출하지시서-비밀번호';
const PREFIX = 'SOE2E';
const BASE = '/api/logistics/sales-orders';
/** 이 스위트가 세운 다섯 건만 본다 — 다른 스위트가 남긴 행에 흔들리지 않는다. */
const MINE = `q=${PREFIX}-SO`;

function validator(operation: string): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/shipment-04제품출하.json'), 'utf8'),
  ) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/200/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

interface LineBody {
  salesOrderLineId: number;
  lineNo: number;
  itemId: number;
  orderedQty: number;
  uomId: number;
  requestedDeliveryDate?: string;
  shippedQty: number;
  assignedQty: number;
}
interface OrderBody {
  salesOrderId: number;
  salesOrderNo: string;
  erpSalesOrderNo?: string;
  customerId: number;
  shipToPartnerId: number;
  orderDate: string;
  statusCode: string;
  lines?: LineBody[];
  versionNo?: number;
}
interface ListBody {
  items: OrderBody[];
  page: { page: number; size: number; total: number };
}

describe('고객사 출하지시서 조회 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];

  const ids = { c1: 0, c2: 0, ship1: 0, ship2: 0, item1: 0, item2: 0, uom1: 0, uom2: 0 };
  /** `SO1` 다 편성됨 · `SO2` 미편성 · `SO3` 널 작업지시가 «안» 가리킴 · `SO2L`·`SO3L` 라인 2·3 · `SO3L` 일부 편성 */
  const so = { SO1: 0, SO2: 0, SO3: 0, SO2L: 0, SO3L: 0 };
  /** 출하 진행(장부 P-132) — 번호가 `-PG` 라 `MINE` 에 안 걸린다. */
  const pg = { NONE: 0, PART: 0, DONE: 0, CXL: 0, ALLCXL: 0 };
  const PROGRESS = `q=${PREFIX}-PG`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    await makeFixtures();
    await makeUser();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  // ── S-1 ~ S-3 · 응답 모양 ────────────────────────────────────────────────
  it('S-1 목록이 계약 SalesOrder 스키마를 만족한다', async () => {
    const body = await list(MINE);

    const validate = validator('GET /logistics/sales-orders');
    expect(validate(body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(body.page.total).toBe(5);
    // ⭐ ajv 는 «타입»만 본다 — required 6칸이 제 출처에서 오는지는 값으로만 잡힌다(§6-3 ⑴).
    expect(row(body, so.SO1)).toMatchObject({
      salesOrderNo: `${PREFIX}-SO1`,
      customerId: ids.c1,
      shipToPartnerId: ids.ship1,
      orderDate: '2026-08-06',
      statusCode: 'RECEIVED',
    });
    expect(row(body, so.SO2)).toMatchObject({
      shipToPartnerId: ids.ship1,
      orderDate: '2026-08-07',
      statusCode: 'CONFIRMED',
    });
  });

  it('S-2 erpSalesOrderNo 가 없는 행은 키를 «생략»한다(있는 행은 싣는다)', async () => {
    const body = await list(MINE);

    expect(row(body, so.SO2)).not.toHaveProperty('erpSalesOrderNo');
    expect(row(body, so.SO1).erpSalesOrderNo).toBe(`ERP-${PREFIX}-1`);
  });

  it('S-3 목록이 lines 를 싣고 라인 수가 2·3 으로 갈린다', async () => {
    const body = await list(MINE);

    expect(row(body, so.SO2L).lines).toHaveLength(2);
    expect(row(body, so.SO3L).lines).toHaveLength(3);
    expect(row(body, so.SO1).lines).toHaveLength(1);
  });

  // ── S-4 ~ S-7 · 고객·기간 필터 ──────────────────────────────────────────
  it('S-4 customerId 로 거르면 다른 고객(C2)의 지시서가 빠진다', async () => {
    const body = await list(`${MINE}&customerId=${ids.c1}`);

    expect(idsOf(body)).toEqual([so.SO3, so.SO2, so.SO1]);
  });

  it('S-5 orderDateFrom 은 «같은 날»을 포함한다', async () => {
    const body = await list(`${MINE}&orderDateFrom=2026-08-10`);

    expect(idsOf(body)).toEqual([so.SO3L]);
  });

  it('S-6 orderDateTo 는 «같은 날»을 포함한다', async () => {
    const body = await list(`${MINE}&orderDateTo=2026-08-06`);

    expect(idsOf(body)).toEqual([so.SO1]);
  });

  it('S-7 From·To 를 함께 주면 바깥 행이 빠진다', async () => {
    const body = await list(`${MINE}&orderDateFrom=2026-08-07&orderDateTo=2026-08-09`);

    expect(idsOf(body)).toEqual([so.SO2L, so.SO3, so.SO2]);
  });

  // ── S-8 ~ S-10 · unassignedOnly ────────────────────────────────────────
  it('S-8 unassignedOnly=true 가 다 편성된 SO1 을 빼고 일부만 편성된 SO3L 과 미편성 SO2 를 낸다', async () => {
    const body = await list(`${MINE}&unassignedOnly=true`);

    expect(idsOf(body)).not.toContain(so.SO1);
    expect(idsOf(body)).toContain(so.SO3L);
    expect(idsOf(body)).toContain(so.SO2);
  });

  it('S-8b unassignedOnly=true 는 헤더 취소·줄 전부 취소 S/O 를 뺀다 — 편성할 것이 없다', async () => {
    const body = await list(`${PROGRESS}&unassignedOnly=true`);

    expect(idsOf(body)).toContain(pg.NONE);
    expect(idsOf(body)).not.toContain(pg.CXL);
    expect(idsOf(body)).not.toContain(pg.ALLCXL);
  });

  it('S-9 sales_order_id 가 NULL 인 작업지시가 있어도 목록이 비지 않는다(NOT IN 함정)', async () => {
    // ⭐ `NOT IN` 으로 쓰면 SQL 3값 논리로 «통째로» 빈다 — 그 변이를 여기서 죽인다.
    expect(
      await prisma.shipment_request.count({
        where: { shipment_request_no: { startsWith: PREFIX }, sales_order_id: null },
      }),
    ).toBe(1);

    const body = await list(`${MINE}&unassignedOnly=true`);

    expect(idsOf(body)).toEqual([so.SO3L, so.SO2L, so.SO3, so.SO2]);
  });

  it('S-10 unassignedOnly=false 는 필터를 «안 건다» — 편성된 것도 낸다', async () => {
    const body = await list(`${MINE}&unassignedOnly=false`);

    expect(idsOf(body)).toEqual([so.SO3L, so.SO2L, so.SO3, so.SO2, so.SO1]);
  });

  // ── S-11 ~ S-13 · q · statusCode ───────────────────────────────────────
  it('S-11 q 가 sales_order_no 부분일치다(완전일치가 아니다)', async () => {
    const body = await list(`q=${PREFIX}-SO3`);

    expect(idsOf(body)).toEqual([so.SO3L, so.SO3]);
    // ⭐ 계획서에 없던 두 «추가» 동작을 잠근다(README §6-2 마지막 문단) — 접두사만 대면
    //   `startsWith` 로 좁혀도 통과하고, 저장값 그대로 대면 `mode:'insensitive'` 제거도
    //   통과한다. 중간 일치와 소문자를 각각 대야 둘이 죽는다.
    expect(idsOf(await list('q=E2E-SO3'))).toEqual([so.SO3L, so.SO3]);
    expect(idsOf(await list(`q=${PREFIX.toLowerCase()}-so3`))).toEqual([so.SO3L, so.SO3]);
  });

  it('S-12 q 는 erp_sales_order_no 를 «안» 본다', async () => {
    const body = await list(`q=ERP-${PREFIX}-1`);

    expect(body.items).toEqual([]);
    expect(body.page.total).toBe(0);
  });

  it('S-13 statusCode 로 거른다', async () => {
    const body = await list(`${MINE}&statusCode=CONFIRMED`);

    expect(idsOf(body)).toEqual([so.SO2]);
  });

  // ── S-14 ~ S-15 · 정렬·페이징 ───────────────────────────────────────────
  it('S-14 정렬이 sales_order_id 내림차순이다', async () => {
    const body = await list(MINE);

    expect(idsOf(body)).toEqual([so.SO3L, so.SO2L, so.SO3, so.SO2, so.SO1]);
  });

  it('S-15 page=2&size=1 이 1쪽과 겹치지 않는다', async () => {
    const first = await list(`${MINE}&page=1&size=1`);
    const second = await list(`${MINE}&page=2&size=1`);

    expect(idsOf(first)).toEqual([so.SO3L]);
    expect(idsOf(second)).toEqual([so.SO2L]);
    expect(second.page).toEqual({ page: 2, size: 1, total: 5 });
  });

  // ── S-16 ~ S-20 · 단건 ─────────────────────────────────────────────────
  it('S-16 단건이 계약 스키마를 만족하고 lines 를 함께 낸다', async () => {
    const body = await detail(so.SO3L);

    const validate = validator('GET /logistics/sales-orders/{salesOrderId}');
    expect(validate(body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(body.lines).toHaveLength(3);
    expect((body.lines as LineBody[]).map((line) => line.lineNo)).toEqual([1, 2, 3]);
  });

  it('S-17 SalesOrderLine 의 required 7칸이 «제 출처»에서 온다 — assignedQty 는 지시서 둘의 배정 합이다', async () => {
    const body = await detail(so.SO3L);
    const lines = body.lines as LineBody[];

    // ⭐ 여섯 칸이 서로 다른 값이라 뒤바꿈(예: orderedQty ↔ shippedQty)이 «값»에서 잡힌다.
    //   ajv 는 타입만 보므로 이 단언이 없으면 그 변이가 초록이다(README §6-3 ⑴).
    expect(lines[0]).toMatchObject({
      lineNo: 1,
      itemId: ids.item1,
      orderedQty: 120,
      uomId: ids.uom1,
      shippedQty: 30,
      assignedQty: 50,
    });
    expect(lines[1]).toMatchObject({
      lineNo: 2,
      itemId: ids.item2,
      orderedQty: 240,
      uomId: ids.uom2,
      shippedQty: 60,
      assignedQty: 100,
    });
    // 편성이 없는 줄은 0 이다 — 키 생략이 아니다(계약 required).
    expect(lines[2]).toMatchObject({ lineNo: 3, orderedQty: 360, shippedQty: 90, assignedQty: 0 });
    // ⛔ `Set(...).size` 로는 안 잠긴다 — 「서로 다르다」만 보므로 `line_no`(1·2·3)나
    //   `ordered_qty`(120·240·360)에서 가져와도 통과한다. 저장된 PK 와 통째로 맞춘다.
    const stored = await prisma.sales_order_line.findMany({
      where: { sales_order_id: BigInt(so.SO3L) },
      orderBy: { line_no: 'asc' },
      select: { sales_order_line_id: true },
    });
    expect(lines.map((line) => line.salesOrderLineId)).toEqual(
      stored.map((row) => Number(row.sales_order_line_id)),
    );
  });

  it('S-18 requestedDeliveryDate 가 없는 라인은 키를 «생략»한다(있는 라인은 싣는다)', async () => {
    const lines = (await detail(so.SO3L)).lines as LineBody[];

    expect(lines[0].requestedDeliveryDate).toBe('2026-08-20');
    expect(lines[1]).not.toHaveProperty('requestedDeliveryDate');
    expect(lines[2].requestedDeliveryDate).toBe('2026-08-22');
  });

  it('S-19 없는 salesOrderId 는 404 다', async () => {
    await request(app.getHttpServer())
      .get(`${BASE}/${so.SO3L + 9_999_999}`)
      .set('Cookie', cookie)
      .expect(404);
  });

  it('S-20 versionNo 가 저장값 그대로다(상수가 아니다)', async () => {
    expect((await detail(so.SO2)).versionNo).toBe(7);
    expect((await detail(so.SO1)).versionNo).toBe(1);
  });

  it('S-21 ERP 원본 칸과 라인 취소 시각을 싣고, 없는 행은 키를 «생략»한다(장부 P-75)', async () => {
    const cancelledAt = new Date('2026-10-20T01:02:03.000Z');
    await prisma.sales_order.update({
      where: { sales_order_id: BigInt(so.SO2) },
      data: { erp_order_type_code: 'RFOC', erp_movement_type_code: 'S01', erp_sales_group_code: 'S10' },
    });
    await prisma.sales_order_line.updateMany({
      where: { sales_order_id: BigInt(so.SO2) },
      data: { erp_storage_location_code: 'S210', cancelled_at: cancelledAt },
    });
    try {
      type Loose = Record<string, unknown> & { lines: Record<string, unknown>[] };
      const erp = (await detail(so.SO2)) as unknown as Loose;
      const mes = (await detail(so.SO1)) as unknown as Loose;

      expect(erp).toMatchObject({ erpOrderTypeCode: 'RFOC', erpMovementTypeCode: 'S01', erpSalesGroupCode: 'S10' });
      expect(erp.lines[0]).toMatchObject({ erpStorageLocationCode: 'S210', cancelledAt: cancelledAt.toISOString() });
      for (const key of ['erpOrderTypeCode', 'erpMovementTypeCode', 'erpSalesGroupCode']) {
        expect(mes).not.toHaveProperty(key);
      }
      expect(mes.lines[0]).not.toHaveProperty('erpStorageLocationCode');
      expect(mes.lines[0]).not.toHaveProperty('cancelledAt');
      expect(validator('GET /logistics/sales-orders/{salesOrderId}')(erp)).toBe(true);
    } finally {
      await prisma.sales_order.update({
        where: { sales_order_id: BigInt(so.SO2) },
        data: { erp_order_type_code: null, erp_movement_type_code: null, erp_sales_group_code: null },
      });
      await prisma.sales_order_line.updateMany({
        where: { sales_order_id: BigInt(so.SO2) },
        data: { erp_storage_location_code: null, cancelled_at: null },
      });
    }
  });

  it('S-22 수주 상태 이름이 공통코드 SALES_ORDER_STATUS 에 있다 — 수신·취소(장부 P-72)', async () => {
    const values = await prisma.code_value.findMany({
      where: { code_group: { group_code: 'SALES_ORDER_STATUS' } },
      orderBy: { display_order: 'asc' },
      select: { code: true, code_name: true },
    });

    expect(values).toEqual([
      { code: 'RECEIVED', code_name: '수신' },
      { code: 'CANCELLED', code_name: '취소' },
    ]);
  });

  // ── 출하 진행 · progress(계약 밖 · 장부 P-132) ─────────────────────────────
  it('⭐ 라인 출하에 따라 shipStatusCode 가 넷으로 갈린다', async () => {
    type Progress = { shipStatusCode: string; lineCount: number; openLineCount: number };
    const body = await list(PROGRESS);
    const progressOf = (id: number): Progress => {
      const { shipStatusCode, lineCount, openLineCount } = row(body, id) as unknown as Progress;
      return { shipStatusCode, lineCount, openLineCount };
    };

    // 취소된 라인(출하 일부 · 미출하)은 판정에도 수에도 안 들어간다.
    expect(progressOf(pg.NONE)).toEqual({ shipStatusCode: 'NOT_STARTED', lineCount: 2, openLineCount: 2 });
    expect(progressOf(pg.PART)).toEqual({ shipStatusCode: 'PARTIAL', lineCount: 2, openLineCount: 1 });
    expect(progressOf(pg.DONE)).toEqual({ shipStatusCode: 'COMPLETED', lineCount: 2, openLineCount: 0 });
    expect(progressOf(pg.CXL)).toEqual({ shipStatusCode: 'CANCELLED', lineCount: 1, openLineCount: 0 });
    expect(progressOf(pg.ALLCXL)).toEqual({ shipStatusCode: 'CANCELLED', lineCount: 0, openLineCount: 0 });
    expect(validator('GET /logistics/sales-orders')(body)).toBe(true);
    expect(await detail(pg.PART)).toMatchObject({ shipStatusCode: 'PARTIAL', lineCount: 2, openLineCount: 1 });
  });

  it('⭐ progress=OPEN 은 출하가 남은 수주만 낸다', async () => {
    const body = await list(`${PROGRESS}&progress=OPEN`);

    expect(idsOf(body)).toEqual([pg.PART, pg.NONE]);
    expect(body.page.total).toBe(2);
  });

  it('⭐ progress=COMPLETED 는 완료·취소를 내고 OPEN 과 겹치지 않는다', async () => {
    const completed = await list(`${PROGRESS}&progress=COMPLETED`);
    const open = await list(`${PROGRESS}&progress=OPEN`);
    const all = await list(PROGRESS);

    expect(idsOf(completed)).toEqual([pg.ALLCXL, pg.CXL, pg.DONE]);
    expect(idsOf(completed).filter((id) => idsOf(open).includes(id))).toEqual([]);
    expect(completed.page.total + open.page.total).toBe(all.page.total);
  });

  it('⛔ progress 가 OPEN·COMPLETED 가 아니면 400 이다', async () => {
    const rejected = await request(app.getHttpServer())
      .get(`${BASE}?${PROGRESS}&progress=open`)
      .set('Cookie', cookie)
      .expect(400);
    expect(rejected.body.errors).toEqual([
      expect.objectContaining({ scope: 'field', field: 'progress', code: 'INVALID' }),
    ]);
  });

  // ── 취소 제외 · excludeCancelled(W-04-01 출하작업지시 생성) ─────────────────
  it('⭐ excludeCancelled=true 는 헤더 취소·라인 전부 취소 수주를 뺀다', async () => {
    const body = await list(`${PROGRESS}&excludeCancelled=true`);

    expect(idsOf(body)).toEqual([pg.DONE, pg.PART, pg.NONE]);
    expect(body.page.total).toBe(3);
  });

  it('⭐ excludeCancelled 는 progress 와 함께 걸린다', async () => {
    const open = await list(`${PROGRESS}&progress=OPEN&excludeCancelled=true`);
    const completed = await list(`${PROGRESS}&progress=COMPLETED&excludeCancelled=true`);

    expect(idsOf(open)).toEqual([pg.PART, pg.NONE]);
    expect(idsOf(completed)).toEqual([pg.DONE]);
  });

  it('⭐ excludeCancelled=false 는 거르지 않는다', async () => {
    const body = await list(`${PROGRESS}&excludeCancelled=false`);

    expect(idsOf(body)).toEqual([pg.ALLCXL, pg.CXL, pg.DONE, pg.PART, pg.NONE]);
  });

  it('⛔ excludeCancelled 가 true·false 가 아니면 400 이다', async () => {
    const rejected = await request(app.getHttpServer())
      .get(`${BASE}?${PROGRESS}&excludeCancelled=yes`)
      .set('Cookie', cookie)
      .expect(400);
    expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'excludeCancelled' })]);
  });

  // ── 헬퍼 ────────────────────────────────────────────────────────────────
  async function list(query: string): Promise<ListBody> {
    const response = await request(app.getHttpServer())
      .get(`${BASE}?${query}`)
      .set('Cookie', cookie)
      .expect(200);
    return response.body as ListBody;
  }

  async function detail(salesOrderId: number): Promise<OrderBody> {
    const response = await request(app.getHttpServer())
      .get(`${BASE}/${salesOrderId}`)
      .set('Cookie', cookie)
      .expect(200);
    return response.body as OrderBody;
  }

  function idsOf(body: ListBody): number[] {
    return body.items.map((item) => item.salesOrderId);
  }

  function row(body: ListBody, salesOrderId: number): OrderBody {
    const found = body.items.find((item) => item.salesOrderId === salesOrderId);
    if (!found) throw new Error(`목록에 ${salesOrderId} 가 없다`);
    return found;
  }

  async function makeFixtures(): Promise<void> {
    const [uom1, uom2] = await prisma.uom.findMany({ take: 2, orderBy: { uom_id: 'asc' } });
    ids.uom1 = Number(uom1.uom_id);
    ids.uom2 = Number(uom2.uom_id);

    for (const [key, suffix] of [
      ['item1', 'IT1'],
      ['item2', 'IT2'],
    ] as const) {
      const item = await prisma.item.create({
        data: {
          item_code: `${PREFIX}-${suffix}`,
          item_name: `출하지시서검사품목${suffix}`,
          item_type_code: 'FINISHED',
          base_uom_id: uom1.uom_id,
        },
      });
      ids[key] = Number(item.item_id);
    }

    // ⭐ 배송처를 고객과 «다른» 파트너로 세운다 — 둘이 같으면 두 칸을 뒤바꿔도 안 잡힌다.
    for (const [key, suffix] of [
      ['c1', 'C1'],
      ['c2', 'C2'],
      ['ship1', 'SH1'],
      ['ship2', 'SH2'],
    ] as const) {
      const partner = await prisma.partner.create({
        data: { partner_code: `${PREFIX}-${suffix}`, partner_name: `출하지시서검사파트너${suffix}` },
      });
      ids[key] = Number(partner.partner_id);
    }

    // 라인 하나짜리 셋 — 고객 C1 · 날짜 08-06/07/08 · 상태 둘 · `version_no` 1/7.
    so.SO1 = await order('SO1', ids.c1, ids.ship1, '2026-08-06', 'RECEIVED', `ERP-${PREFIX}-1`, 1, 1);
    so.SO2 = await order('SO2', ids.c1, ids.ship1, '2026-08-07', 'CONFIRMED', null, 7, 1);
    so.SO3 = await order('SO3', ids.c1, ids.ship2, '2026-08-08', 'RECEIVED', null, 1, 1);
    // 라인 2·3 짜리 — 고객 C2. 라인 수 축에 값이 셋이라 `lines` 투영이 공허하지 않다.
    so.SO2L = await order('SO2L', ids.c2, ids.ship2, '2026-08-09', 'RECEIVED', `ERP-${PREFIX}-2`, 1, 2);
    so.SO3L = await order('SO3L', ids.c2, ids.ship1, '2026-08-10', 'RECEIVED', `ERP-${PREFIX}-3`, 1, 3);

    // SO1 은 주문 120 을 다 편성한다. SO3L 은 줄 1 을 지시서 둘로 20 + 30, 줄 2 를 100 편성한다(일부 편성).
    const [so1Line] = await linesOf(so.SO1);
    const [so3Line1, so3Line2] = await linesOf(so.SO3L);
    await shipmentRequest('SR-ASSIGNED', so.SO1, [[so1Line, 120]]);
    await shipmentRequest('SR-PART-A', so.SO3L, [[so3Line1, 20], [so3Line2, 100]]);
    await shipmentRequest('SR-PART-B', so.SO3L, [[so3Line1, 30]]);
    // ⭐ `sales_order_id` 가 NULL 인 작업지시 — `NOT IN` 이면 목록이 통째로 빈다(S-9).
    await shipmentRequest('SR-NULL', null, []);

    // [주문, 출하, 라인 취소] — 취소 라인은 출하가 남았거나 일부 나가도 세지 않는다.
    pg.NONE = await progressOrder('PG-NONE', 'RECEIVED', [[100, 0], [50, 0], [100, 40, true]]);
    pg.PART = await progressOrder('PG-PART', 'RECEIVED', [[100, 100], [100, 40], [100, 0, true]]);
    pg.DONE = await progressOrder('PG-DONE', 'RECEIVED', [[100, 100], [50, 50], [100, 0, true]]);
    pg.CXL = await progressOrder('PG-CXL', 'CANCELLED', [[100, 0]]);
    pg.ALLCXL = await progressOrder('PG-ALLCXL', 'RECEIVED', [[100, 0, true]]);
  }

  async function progressOrder(
    key: string,
    statusCode: string,
    lines: [ordered: number, shipped: number, cancelled?: boolean][],
  ): Promise<number> {
    const created = await prisma.sales_order.create({
      data: {
        sales_order_no: `${PREFIX}-${key}`,
        customer_id: BigInt(ids.c1),
        ship_to_partner_id: BigInt(ids.ship1),
        order_date: new Date('2026-08-11T00:00:00.000Z'),
        status_code: statusCode,
        sales_order_line: {
          create: lines.map(([ordered, shipped, cancelled], index) => ({
            line_no: index + 1,
            item_id: BigInt(ids.item1),
            uom_id: BigInt(ids.uom1),
            ordered_qty: ordered,
            shipped_qty: shipped,
            cancelled_at: cancelled ? new Date('2026-08-12T00:00:00.000Z') : null,
          })),
        },
      },
    });
    return Number(created.sales_order_id);
  }

  async function order(
    key: string,
    customerId: number,
    shipToPartnerId: number,
    orderDate: string,
    statusCode: string,
    erpNo: string | null,
    versionNo: number,
    lineCount: number,
  ): Promise<number> {
    const created = await prisma.sales_order.create({
      data: {
        sales_order_no: `${PREFIX}-${key}`,
        erp_sales_order_no: erpNo,
        customer_id: BigInt(customerId),
        ship_to_partner_id: BigInt(shipToPartnerId),
        order_date: new Date(`${orderDate}T00:00:00.000Z`),
        status_code: statusCode,
        version_no: versionNo,
        sales_order_line: {
          create: Array.from({ length: lineCount }, (_, index) => ({
            line_no: index + 1,
            // 라인마다 품목·단위·수량이 갈린다 — 투영 뒤바꿈을 값으로 잡는다(S-17).
            item_id: BigInt(index % 2 === 0 ? ids.item1 : ids.item2),
            uom_id: BigInt(index % 2 === 0 ? ids.uom1 : ids.uom2),
            ordered_qty: 120 * (index + 1),
            shipped_qty: 30 * (index + 1),
            // 둘째 라인만 납기가 없다 — 키 생략 축에 값이 둘이 된다(S-18).
            requested_delivery_date:
              index === 1 ? null : new Date(`2026-08-${20 + index}T00:00:00.000Z`),
          })),
        },
      },
    });
    return Number(created.sales_order_id);
  }

  async function linesOf(salesOrderId: number): Promise<{ sales_order_line_id: bigint; item_id: bigint; uom_id: bigint }[]> {
    return prisma.sales_order_line.findMany({
      where: { sales_order_id: BigInt(salesOrderId) },
      orderBy: { line_no: 'asc' },
      select: { sales_order_line_id: true, item_id: true, uom_id: true },
    });
  }

  async function shipmentRequest(
    key: string,
    salesOrderId: number | null,
    lines: [{ sales_order_line_id: bigint; item_id: bigint; uom_id: bigint }, number][],
  ): Promise<void> {
    await prisma.shipment_request.create({
      data: {
        shipment_request_no: `${PREFIX}-${key}`,
        customer_id: BigInt(ids.c1),
        ship_to_partner_id: BigInt(ids.c1),
        requested_ship_date: new Date('2026-08-15T00:00:00.000Z'),
        status_code: 'REGISTERED',
        sales_order_id: salesOrderId === null ? null : BigInt(salesOrderId),
        shipment_request_line: {
          create: lines.map(([line, qty], index) => ({
            line_no: index + 1,
            sales_order_line_id: line.sales_order_line_id,
            item_id: line.item_id,
            uom_id: line.uom_id,
            requested_qty: qty,
            allocated_qty: qty,
          })),
        },
      },
    });
  }

  async function makeUser(): Promise<void> {
    // 계약이 403 을 선언하지 않은 조회 둘이다 — 권한 없이 세션만 있으면 된다.
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '출하지시서검사', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    cookie = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  async function cleanup(): Promise<void> {
    for (const sql of [
      `DELETE FROM logistics.shipment_request_line WHERE shipment_request_id IN (
         SELECT shipment_request_id FROM logistics.shipment_request WHERE shipment_request_no LIKE '${PREFIX}%')`,
      `DELETE FROM logistics.shipment_request WHERE shipment_request_no LIKE '${PREFIX}%'`,
      `DELETE FROM logistics.sales_order_line WHERE sales_order_id IN (
         SELECT sales_order_id FROM logistics.sales_order WHERE sales_order_no LIKE '${PREFIX}%')`,
      `DELETE FROM logistics.sales_order WHERE sales_order_no LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
    const target = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (target) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
  }
});
