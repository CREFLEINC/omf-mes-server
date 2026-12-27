/**
 * 출하작업지시 **편성** — `POST /logistics/shipment-requests` 201(I-22 PR ⑤).
 * 화면 `W-04-01` 의 「편성」과 「단독 생성」이 한 경로다.
 *
 * ⭐ 이 파일이 **유일한 그물**인 자리가 셋이다 —
 *   ⑴ `allocatedQty > 0`(계약도 물리도 안 막는 순수 서버 규칙 · W-8)
 *   ⑵ 채번 기간 축이 `requestedShipDate`(서버 「오늘」이 아니다 · W-25)
 *   ⑶ 403 «선언» 자리의 권한 등재(미등재면 403 이 아니라 500 이다 · W-27).
 * ⚠ 다른 스위트와 같은 DB 를 쓰므로 정리는 접두어(`SRWE2E`)로만 한다.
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
import { expectOnceAfterFailure } from './support/resend-after-failure';

const LOGIN_ID = 'e2e-shipment-request-write-probe';
const NOPERM_ID = 'e2e-shipment-request-write-noperm';
const PASSWORD = 'SR-편성-비밀번호';
const PREFIX = 'SRWE2E';
const ROLE = `${PREFIX}-ROLE`;
/** 편성 POST 는 403 을 «선언»했고 `DERIVED_PERMISSIONS:180` 이 이 화면 하나를 요구한다. */
const PERMISSIONS = ['W-04-01'];
const BASE = '/api/logistics/shipment-requests';
/** 다른 스위트의 목록 창(2026-08-13~14) 밖이라 서로를 안 흔든다. */
const SHIP_DATE = '2026-09-21';
/** ⭐ W-25 전용 — 이 스위트만 쓰는 날짜 둘. `afterAll` 이 채번 카운터를 지워 늘 0001 로 선다. */
const NUM_DATE_A = '2031-03-01';
const NUM_DATE_B = '2031-03-02';
const NUM_KEYS = ['20310301', '20310302'];

interface PickBody {
  lotId: number;
  pickedQty: number;
}
interface LineBody {
  shipmentRequestLineId: number;
  lineNo: number;
  salesOrderLineId: number | null;
  itemId: number;
  requestedQty: number;
  allocatedQty: number;
  pickedQty: number;
  shippedQty: number;
  uomId: number;
  customerLotRequirement: string | null;
  shippingInspectionRequired: boolean;
  minimumRemainingShelfLifeDays: number | null;
  picks: PickBody[];
}
interface RequestBody {
  shipmentRequestId: number;
  shipmentRequestNo: string;
  salesOrderId: number | null;
  customerId: number;
  shipToPartnerId: number;
  requestedShipDate: string;
  statusCode: string;
  timeSlotCode: string | null;
  shippingInspectionStatusCode: string;
  shipmentProgressCode: string;
  lines?: LineBody[];
  versionNo?: number;
}

function validator(): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/shipment-04제품출하.json'), 'utf8'),
  ) as object;
  const pointer =
    '/paths/~1logistics~1shipment-requests/post/responses/201/content/application~1json/schema';
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

describe('출하작업지시 편성 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let noPermCookie: string[];
  let probeUserId = 0;

  const ids = {
    uom1: 0,
    uom2: 0,
    item1: 0,
    item2: 0,
    customer: 0,
    shipTo: 0,
    customer2: 0,
    salesOrder: 0,
    salesOrderLine1: 0,
    salesOrderLine2: 0,
    otherSalesOrder: 0,
    otherSalesOrderLine: 0,
    // 피처 012 — 편성은 사업부·줄 출고 창고가 필수다. 이 스위트의 관심 밖이라 있는 창고 하나를 빌려 쓴다.
    businessUnit: 0,
    warehouse: 0,
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    await makeMasters();
    await makeUser();
  }, 120_000);

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  // ── W-1 ~ W-5 · 응답 모양 · 두 모드 · 라인 번호 ──────────────────────────
  it('W-1 201 이고 계약 ShipmentRequest 스키마를 만족한다', async () => {
    const body = await create(payload());

    const validate = validator();
    expect(validate(body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
  });

  it('W-2 salesOrderId 를 주면 링크가 실린다', async () => {
    const body = await create(payload({ salesOrderId: ids.salesOrder }));

    expect(body.salesOrderId).toBe(ids.salesOrder);
    const stored = await prisma.shipment_request.findUniqueOrThrow({
      where: { shipment_request_id: BigInt(body.shipmentRequestId) },
    });
    expect(Number(stored.sales_order_id)).toBe(ids.salesOrder);
  });

  it('W-3 salesOrderId 를 비우면 단독 생성이고 null 로 실린다', async () => {
    const body = await create(payload());

    // ⭐ 키 생략이 아니라 `null` 이다 — 계약이 `type:['integer','null']` 로 적었다.
    expect(body).toHaveProperty('salesOrderId', null);
    const stored = await prisma.shipment_request.findUniqueOrThrow({
      where: { shipment_request_id: BigInt(body.shipmentRequestId) },
    });
    expect(stored.sales_order_id).toBeNull();
  });

  it('W-4 단독 생성 라인의 salesOrderLineId 가 null 이다', async () => {
    const standalone = ((await create(payload())).lines as LineBody[])[0];
    const linked = ((
      await create(
        payload({
          salesOrderId: ids.salesOrder,
          lines: [line({ salesOrderLineId: ids.salesOrderLine1 })],
        }),
      )
    ).lines as LineBody[])[0];

    // 키를 생략하면 required 는 아니지만 «축에 값이 둘» 이어야 「늘 널」 변이가 죽는다.
    expect(standalone).toHaveProperty('salesOrderLineId', null);
    expect(linked.salesOrderLineId).toBe(ids.salesOrderLine1);
  });

  it('W-5 line_no 를 서버가 1부터 배열 순서대로 부여한다', async () => {
    const body = await create(
      payload({
        lines: [
          line({ itemId: ids.item2, uomId: ids.uom2, requestedQty: 30, allocatedQty: 10 }),
          line({ itemId: ids.item1, uomId: ids.uom1, requestedQty: 40, allocatedQty: 20 }),
          line({ itemId: ids.item2, uomId: ids.uom1, requestedQty: 50, allocatedQty: 30 }),
        ],
      }),
    );
    const stored = await prisma.shipment_request_line.findMany({
      where: { shipment_request_id: BigInt(body.shipmentRequestId) },
      orderBy: { shipment_request_line_id: 'asc' },
    });

    // ⛔ `Set(...).size` 로는 안 잠긴다 — 「서로 다르다」만 보므로 역순·0 부터가 통과한다.
    //    저장값 배열과 «통째로» 맞춘다.
    expect(stored.map((row) => row.line_no)).toEqual([1, 2, 3]);
    expect((body.lines as LineBody[]).map((row) => row.lineNo)).toEqual([1, 2, 3]);
    // ⭐ `ShipmentRequestLine` 은 헤더와 «다른 스키마»다 — 칸마다 값이 갈리게 세워 출처를 못 박는다.
    expect(body.lines as LineBody[]).toMatchObject([
      { itemId: ids.item2, uomId: ids.uom2, requestedQty: 30, allocatedQty: 10, shippedQty: 0, pickedQty: 0 },
      { itemId: ids.item1, uomId: ids.uom1, requestedQty: 40, allocatedQty: 20, shippedQty: 0, pickedQty: 0 },
      { itemId: ids.item2, uomId: ids.uom1, requestedQty: 50, allocatedQty: 30, shippedQty: 0, pickedQty: 0 },
    ]);
    expect((body.lines as LineBody[]).map((row) => row.shipmentRequestLineId)).toEqual(
      stored.map((row) => Number(row.shipment_request_line_id)),
    );
    expect((body.lines as LineBody[]).map((row) => row.picks)).toEqual([[], [], []]);
  });

  // ── W-6 ~ W-10 · 수량 손검사 ─────────────────────────────────────────────
  it('W-6 ⭐ allocatedQty = requestedQty 는 통과한다(한계와 «같은» 값)', async () => {
    const body = await create(payload({ lines: [line({ requestedQty: 120, allocatedQty: 120 })] }));

    // `<` 로 조이면 「전량 배정」이라는 가장 흔한 편성이 통째로 막힌다.
    expect((body.lines as LineBody[])[0]).toMatchObject({ requestedQty: 120, allocatedQty: 120 });
    expect(body.shipmentProgressCode).toBe('PICKING');
  });

  it('W-7 allocatedQty > requestedQty 는 400 RANGE 다', async () => {
    const errors = await reject(payload({ lines: [line({ requestedQty: 100, allocatedQty: 101 })] }));

    // ⛔ 손검사를 빼면 `ck_shipment_request_qty` 가 잡아 **500** 이 된다.
    expect(errors[0]).toMatchObject({ field: 'lines[0].allocatedQty', code: 'RANGE' });
  });

  it('W-8 ⭐⭐ allocatedQty = 0 은 400 RANGE 다 — 계약도 물리도 안 막는 자리', async () => {
    const errors = await reject(payload({ lines: [line({ requestedQty: 100, allocatedQty: 0 })] }));

    // 계약에 최소값 키가 없고 `ck_shipment_request_qty` 는 `0 <= 100` 이라 통과시킨다.
    // 이 시험을 빼면 「배정 0 짜리 편성」이 조용히 저장되고 진행이 NOT_ALLOCATED 로 선다.
    expect(errors).toEqual([
      expect.objectContaining({ field: 'lines[0].allocatedQty', code: 'RANGE' }),
    ]);
    // ⛔ 접두어(`SRWE2E-`)로 세면 «API 가 만든 행»을 원리적으로 못 본다 — 채번이 붙이는 번호는
    //    `SR-{YYYYMMDD}-{SEQ4}` 다(W-24). 그때 유일하게 걸리는 것은 W-21 이 Prisma 로 직접 넣는
    //    `SRWE2E-SRF`(배정 0)이고, 0 이 나오는 이유가 「선언 순서상 W-21 이 뒤」일 뿐이 된다.
    //    ⇒ 고객 축으로 «우리 API 행»만 세어 순서에 안 물리게 한다.
    expect(
      await prisma.shipment_request_line.count({
        where: {
          allocated_qty: 0,
          shipment_request: {
            customer_id: BigInt(ids.customer),
            shipment_request_no: { startsWith: 'SR-' },
          },
        },
      }),
    ).toBe(0);
  });

  it('W-9 requestedQty = 0 은 400 RANGE 다', async () => {
    const errors = await reject(payload({ lines: [line({ requestedQty: 0, allocatedQty: 0 })] }));

    expect(errors.map((e) => e.field)).toEqual([
      'lines[0].requestedQty',
      'lines[0].allocatedQty',
    ]);
    expect(errors.every((e) => e.code === 'RANGE')).toBe(true);
  });

  it('W-10 lines: [] 는 계약 가드가 400 으로 막는다', async () => {
    const errors = await reject(payload({ lines: [] }));

    // ⭐ 우리 코드 0줄 — `minItems: 1` 이다(I-21 R-15). 서비스에 사본을 두지 않는다.
    expect(errors[0]).toMatchObject({ field: 'lines' });
  });

  // ── W-11 ~ W-15 · 참조 · 짝 · 코드값 ────────────────────────────────────
  it('W-11 ⭐ 없는 salesOrderId 는 400 INVALID 다 — 404 가 아니다', async () => {
    const response = await request(app.getHttpServer())
      .post(BASE)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send(payload({ salesOrderId: ids.salesOrder + 987_654 }));

    // 계약이 이 경로에 404 를 «선언하지 않았다» — 404 를 내면 계약 밖 응답이다.
    expect(response.status).toBe(400);
    expect(response.body.errors[0]).toMatchObject({ field: 'salesOrderId', code: 'INVALID' });
  });

  it('W-12 없는 customerId · itemId · uomId 는 400 INVALID 다', async () => {
    const errors = await reject(
      payload({
        customerId: ids.customer + 987_654,
        lines: [line({ itemId: ids.item1 + 987_654, uomId: ids.uom1 + 987_654 })],
      }),
    );

    expect(errors.map((e) => `${e.field}:${e.code}`)).toEqual([
      'customerId:INVALID',
      'lines[0].itemId:INVALID',
      'lines[0].uomId:INVALID',
    ]);
  });

  it('W-13 ⭐ salesOrderLineId 가 «다른» 지시서의 라인이면 400 PAIR 다', async () => {
    const errors = await reject(
      payload({
        salesOrderId: ids.salesOrder,
        lines: [line({ salesOrderLineId: ids.otherSalesOrderLine })],
      }),
    );

    expect(errors[0]).toMatchObject({ field: 'lines[0].salesOrderLineId', code: 'PAIR' });
    // ⭐ 같은 축에 「통과하는 값」이 있어야 짝 검사가 공허하지 않다 — 제 지시서의 라인은 선다.
    const ok = await create(
      payload({ salesOrderId: ids.salesOrder, lines: [line({ salesOrderLineId: ids.salesOrderLine2 })] }),
    );
    expect((ok.lines as LineBody[])[0].salesOrderLineId).toBe(ids.salesOrderLine2);
  });

  it('W-13b ERP 가 취소한 수주 라인을 실으면 400 INVALID 다(장부 P-73)', async () => {
    await prisma.sales_order_line.update({
      where: { sales_order_line_id: BigInt(ids.salesOrderLine2) },
      data: { cancelled_at: new Date() },
    });
    try {
      const errors = await reject(
        payload({ salesOrderId: ids.salesOrder, lines: [line({ salesOrderLineId: ids.salesOrderLine2 })] }),
      );

      expect(errors[0]).toMatchObject({
        field: 'lines[0].salesOrderLineId',
        code: 'INVALID',
        message: 'ERP 에서 취소한 수주 라인입니다.',
      });
    } finally {
      await prisma.sales_order_line.update({
        where: { sales_order_line_id: BigInt(ids.salesOrderLine2) },
        data: { cancelled_at: null },
      });
    }
  });

  it('W-14 목록에 없는 timeSlotCode 는 400 INVALID 다', async () => {
    const errors = await reject(payload({ timeSlotCode: 'NOON' }));

    expect(errors[0]).toMatchObject({ field: 'timeSlotCode', code: 'INVALID' });
  });

  it('W-15 timeSlotCode 는 null 이 통과하고 null 로 실린다(값이면 값으로)', async () => {
    const empty = await create(payload({ timeSlotCode: null }));
    const filled = await create(payload({ timeSlotCode: 'MORNING' }));

    expect(empty).toHaveProperty('timeSlotCode', null);
    expect(filled.timeSlotCode).toBe('MORNING');
  });

  // ── W-16 ~ W-18 · 길이 · 하한 ───────────────────────────────────────────
  it('W-16 customerLotRequirement 201자는 400 RANGE 다', async () => {
    const errors = await reject(payload({ lines: [line({ customerLotRequirement: 'ㄱ'.repeat(201) })] }));

    // ⛔ 안 막으면 `varchar(200)` 이 잡아 **500** 이다. 200자는 통과한다(한계와 같은 값).
    expect(errors[0]).toMatchObject({ field: 'lines[0].customerLotRequirement', code: 'RANGE' });
    const ok = await create(payload({ lines: [line({ customerLotRequirement: 'ㄱ'.repeat(200) })] }));
    expect((ok.lines as LineBody[])[0].customerLotRequirement).toHaveLength(200);
    // ⭐ 널을 «받는» 칸이고 이 오퍼레이션이 저장소의 유일한 writer 다(§1-4-0) — 형제 셋
    //   (`salesOrderId` W-3 · `timeSlotCode` W-15 · `minimumRemainingShelfLifeDays` W-18)처럼
    //   반대 방향도 잠근다. ⛔ `?? ''` 로 바꾸면 계약 `type:['string','null']` 이 통과시켜
    //   빈 문자열이 저장되고 I-23 의 `IS NULL` 갈래가 조용히 갈린다.
    const empty = await create(payload());
    expect((empty.lines as LineBody[])[0]).toHaveProperty('customerLotRequirement', null);
    const stored = await prisma.shipment_request_line.findFirstOrThrow({
      where: { shipment_request_id: BigInt(empty.shipmentRequestId) },
    });
    expect(stored.customer_lot_requirement).toBeNull();
  });

  it('W-17 minimumRemainingShelfLifeDays = -1 은 400 RANGE 다', async () => {
    const errors = await reject(payload({ lines: [line({ minimumRemainingShelfLifeDays: -1 })] }));

    expect(errors[0]).toMatchObject({
      field: 'lines[0].minimumRemainingShelfLifeDays',
      code: 'RANGE',
    });
  });

  it('W-18 ⭐ minimumRemainingShelfLifeDays = 0 은 통과한다', async () => {
    const zero = await create(payload({ lines: [line({ minimumRemainingShelfLifeDays: 0 })] }));
    const empty = await create(payload());

    // ⛔ `> 0` 으로 조이면 「하한 없음(0일)」을 못 적는다. 0 과 null 이 «다른» 값이다.
    expect((zero.lines as LineBody[])[0]).toHaveProperty('minimumRemainingShelfLifeDays', 0);
    expect((empty.lines as LineBody[])[0]).toHaveProperty('minimumRemainingShelfLifeDays', null);
  });

  // ── W-19 ~ W-23 · 상태 · 파생 축 ────────────────────────────────────────
  it('W-19 statusCode 가 REGISTERED 이고 created_by 가 세션 계정이다', async () => {
    const body = await create(payload({ lines: [line(), line({ itemId: ids.item2 })] }));
    const stored = await prisma.shipment_request.findUniqueOrThrow({
      where: { shipment_request_id: BigInt(body.shipmentRequestId) },
      include: { shipment_request_line: { orderBy: { line_no: 'asc' } } },
    });

    expect(stored.status_code).toBe('REGISTERED');
    expect(body.statusCode).toBe('REGISTERED');
    // ⭐ 「누가 편성했는가」는 계약 응답 12칸에 «없어» 화면으로는 영영 안 드러난다 —
    //   둘을 null 로 바꿔도 응답이 그대로다. 헤더·라인 둘 다 본다
    //   (선례 `quality-nonconformance-write.e2e-spec.ts:138·141`).
    expect(stored.created_by).toBe(BigInt(probeUserId));
    expect(stored.shipment_request_line.map((row) => row.created_by)).toEqual([
      BigInt(probeUserId),
      BigInt(probeUserId),
    ]);
  });

  it('W-20 부분 배정 본문이면 PARTIALLY_ALLOCATED 다', async () => {
    const body = await create(
      payload({
        lines: [line({ requestedQty: 100, allocatedQty: 100 }), line({ requestedQty: 100, allocatedQty: 40 })],
      }),
    );

    // 0 < ΣA(140) < ΣR(200) 이고 P = 0 이다.
    expect(body.shipmentProgressCode).toBe('PARTIALLY_ALLOCATED');
    expect((body.lines as LineBody[]).map((row) => row.pickedQty)).toEqual([0, 0]);
  });

  it('W-21 ⭐ NOT_ALLOCATED 는 «편성으로는» 만들 수 없다 — SR-F 는 Prisma 직접이다', async () => {
    // 편성 본문은 `allocatedQty > 0` 이라 ΣA 가 늘 0 보다 크다.
    expect((await reject(payload({ lines: [line({ allocatedQty: 0 })] })))[0]).toMatchObject({
      code: 'RANGE',
    });
    const viaApi = await create(payload({ lines: [line({ requestedQty: 100, allocatedQty: 1 })] }));
    expect(viaApi.shipmentProgressCode).not.toBe('NOT_ALLOCATED');

    // ⭐ 그래도 그 값 자체는 도달 가능하다 — 물리로 배정 0 행을 넣으면 나온다(R-7 ⓐ).
    const direct = await prisma.shipment_request.create({
      data: {
        shipment_request_no: `${PREFIX}-SRF`,
        customer_id: ids.customer,
        ship_to_partner_id: ids.shipTo,
        requested_ship_date: new Date(`${SHIP_DATE}T00:00:00.000Z`),
        status_code: 'REGISTERED',
        shipment_request_line: {
          create: [{ line_no: 1, item_id: ids.item1, uom_id: ids.uom1, requested_qty: 100, allocated_qty: 0 }],
        },
      },
    });
    const detail = await request(app.getHttpServer())
      .get(`${BASE}/${Number(direct.shipment_request_id)}`)
      .set('Cookie', cookie)
      .expect(200);
    expect((detail.body as RequestBody).shipmentProgressCode).toBe('NOT_ALLOCATED');
  });

  it('W-22 대상 라인이 있고 결과가 0 건이면 PENDING 이다', async () => {
    const body = await create(
      payload({
        lines: [line({ shippingInspectionRequired: false }), line({ shippingInspectionRequired: true })],
      }),
    );

    expect(body.shippingInspectionStatusCode).toBe('PENDING');
  });

  it('W-23 전 라인이 비대상이면 NOT_REQUIRED 다', async () => {
    const body = await create(
      payload({
        lines: [line({ shippingInspectionRequired: false }), line({ shippingInspectionRequired: false })],
      }),
    );

    // 기본값을 뒤집으면(true) 이 건이 PENDING 으로 샌다.
    expect(body.shippingInspectionStatusCode).toBe('NOT_REQUIRED');
    expect((body.lines as LineBody[]).map((row) => row.shippingInspectionRequired)).toEqual([false, false]);
  });

  // ── W-24 ~ W-26 · 채번 · 멱등 ───────────────────────────────────────────
  /**
   * ⭐ 편성이 OQC 의뢰를 만든다(PR ⑦). 계약이 「서버가 입하·실적·«출하» 시점에 REQUESTED 로
   * 만든다」고 이미 적었는데 입하만 구현돼 있었다.
   * ⛔ 헤더 대상(`SHIPMENT_REQUEST` · `lot_id` null)일 수밖에 없다 — 편성 시점에 LOT 이 없다.
   *   그래서 품목별로 갈린다(`item_id`·`uom_id`·`target_qty` 가 NOT NULL 이라서).
   */
  it('W-29 ⭐ 편성이 검사 필수 라인의 «품목별로» OQC 의뢰를 세운다', async () => {
    const body = await create(payload({
      lines: [
        line({ itemId: ids.item1, allocatedQty: 20, shippingInspectionRequired: true }),
        line({ itemId: ids.item1, allocatedQty: 30, shippingInspectionRequired: true }),
        line({ itemId: ids.item2, allocatedQty: 7, shippingInspectionRequired: true }),
        line({ itemId: ids.item2, allocatedQty: 99, shippingInspectionRequired: false }),
      ],
    }));

    const requests = await prisma.inspection_request.findMany({
      where: {
        inspection_type_code: 'OQC',
        target_type_code: 'SHIPMENT_REQUEST',
        target_id: BigInt(body.shipmentRequestId),
      },
      orderBy: { item_id: 'asc' },
    });

    // 품목 둘 → 의뢰 둘. 같은 품목의 두 라인은 수량이 합쳐진다(20+30).
    expect(requests).toHaveLength(2);
    expect(requests.map((row) => Number(row.item_id))).toEqual([ids.item1, ids.item2]);
    expect(Number(requests[0].target_qty)).toBe(50);
    // ⛔ 검사 불요 라인(99)은 합계에 안 들어간다.
    expect(Number(requests[1].target_qty)).toBe(7);
    for (const row of requests) {
      expect(row.lot_id).toBeNull();
      expect(row.status_code).toBe('REQUESTED');
      expect(row.inspection_plan_version_id).not.toBeNull();
      expect(row.inspection_request_no).toMatch(/^IRQ-\d{8}-\d{4}$/);
    }
  });

  it('저장이 실패하면 지시서도 OQC 의뢰도 남지 않고, 같은 키로 다시 보내면 한 건씩만 선다', async () => {
    const key = randomUUID();
    const draft = payload({ lines: [line({ itemId: ids.item1, allocatedQty: 20, shippingInspectionRequired: true })] });

    const done = await expectOnceAfterFailure(prisma, () => post(draft, key), 201);

    const where = { inspection_type_code: 'OQC', target_type_code: 'SHIPMENT_REQUEST', target_id: BigInt(done.body.shipmentRequestId as number) };
    expect(await prisma.inspection_request.count({ where })).toBe(1);
    expect(done.body.lines).toHaveLength(1);
  });

  /**
   * 공장별 품목 OQC 자동 의뢰(사용자 결정 2026-12-21) — 줄의 출고 창고 공장에서 켠 품목은 LOT 완료 때 OQC 가 서므로 편성이 헤더 의뢰를 또 세우지 않는다.
   * 줄의 필수 표시는 그대로 두어, 출하 관문이 피킹한 LOT 의 판정을 본다.
   */
  describe('W-29b 생산 LOT OQC 를 받는 품목', () => {
    const headerRequests = (shipmentRequestId: number) => prisma.inspection_request.findMany({
      where: { inspection_type_code: 'OQC', target_type_code: 'SHIPMENT_REQUEST', target_id: BigInt(shipmentRequestId) },
      orderBy: { item_id: 'asc' },
    });
    const turnOn = async (itemId: number) => {
      const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: BigInt(ids.warehouse) } });
      await prisma.item_oqc_setting.upsert({
        where: { plant_id_item_id: { plant_id: warehouse.plant_id, item_id: BigInt(itemId) } },
        create: { plant_id: warehouse.plant_id, item_id: BigInt(itemId), enabled: true }, update: { enabled: true },
      });
    };
    afterEach(() => prisma.item_oqc_setting.deleteMany({ where: { item_id: { in: [BigInt(ids.item1), BigInt(ids.item2)] } } }));

    it('켠 품목의 줄은 헤더 의뢰를 만들지 않고 다른 품목은 그대로 만든다 — 줄의 필수 표시는 남는다', async () => {
      await turnOn(ids.item1);
      const body = await create(payload({
        lines: [
          line({ itemId: ids.item1, allocatedQty: 20, shippingInspectionRequired: true }),
          line({ itemId: ids.item2, allocatedQty: 7, shippingInspectionRequired: true }),
        ],
      }));

      const requests = await headerRequests(body.shipmentRequestId);

      expect(requests.map((row) => Number(row.item_id))).toEqual([ids.item2]);
      expect((body.lines as LineBody[]).map((row) => row.shippingInspectionRequired)).toEqual([true, true]);
      // 켠 품목은 LOT 판정이 없으므로 줄은 검사 대기다.
      expect(body.shippingInspectionStatusCode).toBe('PENDING');
    });

    it('켠 품목이라도 OQC 기준이 「기본 생략」이면 생략(SKIPPED) 의뢰를 세운다 — 피킹과 출하 완료가 생략을 읽는다(omf-all-around#518)', async () => {
      await turnOn(ids.item1);
      const plans = { item_id: BigInt(ids.item1), inspection_type_code: 'OQC', default_skip: false };
      const changed = (await prisma.inspection_plan.findMany({ where: plans, select: { inspection_plan_id: true } })).map((row) => row.inspection_plan_id);
      await prisma.inspection_plan.updateMany({ where: { inspection_plan_id: { in: changed } }, data: { default_skip: true } });
      try {
        const body = await create(payload({ lines: [line({ itemId: ids.item1, allocatedQty: 20, shippingInspectionRequired: true })] }));

        expect(await headerRequests(body.shipmentRequestId)).toEqual([expect.objectContaining({ status_code: 'SKIPPED', skip_basis_code: 'DEFAULT' })]);
      } finally {
        await prisma.inspection_plan.updateMany({ where: { inspection_plan_id: { in: changed } }, data: { default_skip: false } });
      }
    });

    it('끄거나 지정하지 않은 품목은 지금처럼 헤더 의뢰가 선다', async () => {
      await turnOn(ids.item1);
      await prisma.item_oqc_setting.updateMany({ where: { item_id: BigInt(ids.item1) }, data: { enabled: false } });
      const body = await create(payload({ lines: [line({ itemId: ids.item1, allocatedQty: 20, shippingInspectionRequired: true })] }));

      expect(await headerRequests(body.shipmentRequestId)).toHaveLength(1);
    });
  });

  it('W-30 검사 필수 라인이 하나도 없으면 의뢰를 만들지 않는다', async () => {
    const body = await create(payload({
      lines: [line({ itemId: ids.item1, shippingInspectionRequired: false })],
    }));

    await expect(
      prisma.inspection_request.count({
        where: { target_type_code: 'SHIPMENT_REQUEST', target_id: BigInt(body.shipmentRequestId) },
      }),
    ).resolves.toBe(0);
  });

  /**
   * #366(4e0ff033 · 서버 #1170) — 품목 전용 OQC 기준이 없으면 편성을 막지 않고 의뢰를 «생략»(SKIPPED · 기준 없음)으로 세운다.
   * 생략 기록이 있어야 출하 관문이 통과로 읽는다(예전에는 400 STATE_LOCKED 로 막았다). 기준이 둘 이상이면 여전히 400 이다.
   */
  it('W-31 ⭐ 검사 필수인데 품목 전용 OQC 기준이 없으면 편성은 되고 의뢰가 생략(SKIPPED)으로 선다', async () => {
    const orphan = await prisma.item.create({
      data: {
        item_code: `${PREFIX}-NOPLAN`,
        item_name: '출하편성검사기준없음',
        item_type_code: 'FINISHED',
        base_uom_id: BigInt(ids.uom1),
      },
    });

    const body = await create(payload({
      lines: [line({ itemId: Number(orphan.item_id), shippingInspectionRequired: true })],
    }));

    const requests = await prisma.inspection_request.findMany({
      where: { inspection_type_code: 'OQC', target_type_code: 'SHIPMENT_REQUEST', target_id: BigInt(body.shipmentRequestId) },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ item_id: orphan.item_id, status_code: 'SKIPPED', inspection_plan_version_id: null, lot_id: null });
  });

  // ── W-32 · W-33 · S/O 잔여 = 주문 − 이미 편성한 배정 합(D-3) ─────────────
  it('W-32 ⭐ 같은 S/O 줄을 남은 수량 안에서 나눠 편성하고, 남은 수량을 넘는 다음 편성은 422 다', async () => {
    const [salesOrderId, salesOrderLineId] = await freshSalesOrder('SO-SPLIT', 100);
    const split = (allocatedQty: number): Record<string, unknown> =>
      payload({ salesOrderId, lines: [line({ salesOrderLineId, requestedQty: allocatedQty, allocatedQty })] });

    await create(split(60));
    // 남은 수량과 «같은» 값은 통과다.
    await create(split(40));
    const response = await post(split(1)).expect(422);

    expect(response.body.errors).toEqual([
      expect.objectContaining({ field: 'lines[0].allocatedQty', code: 'RANGE', message: 'S/O 잔여 수량을 넘습니다.' }),
    ]);
    const assigned = await prisma.shipment_request_line.aggregate({
      where: { sales_order_line_id: BigInt(salesOrderLineId) },
      _sum: { allocated_qty: true },
    });
    expect(Number(assigned._sum.allocated_qty)).toBe(100);
  });

  it('W-33 ⭐⭐ 같은 S/O 줄을 동시에 두 번 편성해도 하나만 201 이다 — S/O 줄을 잠그고 센다', async () => {
    const [salesOrderId, salesOrderLineId] = await freshSalesOrder('SO-RACE', 100);
    const body = payload({ salesOrderId, lines: [line({ salesOrderLineId, requestedQty: 60, allocatedQty: 60 })] });

    const statuses = (await Promise.all([post(body), post(body), post(body)])).map((response) => response.status);

    expect(statuses.sort()).toEqual([201, 422, 422]);
  });

  it('W-24 shipmentRequestNo 가 SR-{YYYYMMDD}-{SEQ4} 다', async () => {
    const body = await create(payload());

    expect(body.shipmentRequestNo).toMatch(/^SR-20260921-\d{4}$/);
  });

  it('W-25 ⭐⭐ 채번 기간 키가 requestedShipDate 다 — 날짜가 다르면 각각 0001 이다', async () => {
    const first = await create(payload({ requestedShipDate: NUM_DATE_A }));
    const second = await create(payload({ requestedShipDate: NUM_DATE_B }));

    // ⛔ 서버가 「오늘」로 다시 잡으면 둘이 같은 기간 키를 써 0001·0002 가 되고
    //    날짜 조각도 오늘 날짜가 된다(공유계약 C-8 과 같은 이유).
    expect(first.shipmentRequestNo).toBe('SR-20310301-0001');
    expect(second.shipmentRequestNo).toBe('SR-20310302-0001');
    expect(first.requestedShipDate).toBe(NUM_DATE_A);
    expect(second.requestedShipDate).toBe(NUM_DATE_B);
  });

  it('W-26 같은 Idempotency-Key 재전송은 새 전표를 안 만든다', async () => {
    const key = randomUUID();
    const body = payload();
    const before = await countOurs();

    const first = await request(app.getHttpServer())
      .post(BASE)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);
    const second = await request(app.getHttpServer())
      .post(BASE)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);

    expect((second.body as RequestBody).shipmentRequestId).toBe(
      (first.body as RequestBody).shipmentRequestId,
    );
    expect(await countOurs()).toBe(before + 1);
  });

  // ── W-27 ~ W-28 · 권한 · 출처 ───────────────────────────────────────────
  it('W-27 ⭐⭐ 권한 없는 세션은 403 이다', async () => {
    const response = await request(app.getHttpServer())
      .post(BASE)
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', randomUUID())
      .send(payload());

    // ⚠ `OPERATION_PERMISSIONS` 에 미등재면 가드가 «던져» 403 이 아니라 500 이 된다.
    expect(response.status).toBe(403);
    expect(response.body.errors[0]).toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('W-28 ⭐ 응답 ShipmentRequest 13칸이 «제 출처»에서 온다', async () => {
    const body = await create(
      payload({
        salesOrderId: ids.salesOrder,
        timeSlotCode: 'AFTERNOON',
        // ⭐ 라인 «둘» — 라인 1건이면 `versionNo(1)` 과 `lines.length(1)` 이 같아 그 칸의
        //   출처 뒤바꿈이 공허해진다(§6-3 ⑵).
        lines: [
          line({ requestedQty: 100, allocatedQty: 40, shippingInspectionRequired: true }),
          line({ itemId: ids.item2, requestedQty: 50, allocatedQty: 50 }),
        ],
      }),
    );
    const stored = await prisma.shipment_request.findUniqueOrThrow({
      where: { shipment_request_id: BigInt(body.shipmentRequestId) },
      include: { shipment_request_line: true },
    });

    // ⭐ ajv 는 «타입»만 본다 — 열두 칸을 뒤바꿔도 통과한다(§6-3 ⑴). 값으로 못 박는다.
    //   고객·배송처가 «다른» 파트너이고 진행·검사가 «다른» 문자열이라 뒤바꿈이 드러난다.
    const partnerOf = async (partnerId: number) => {
      const row = await prisma.partner.findUniqueOrThrow({ where: { partner_id: BigInt(partnerId) } });
      return { partnerId, partnerCode: row.partner_code, partnerName: row.partner_name };
    };
    expect(body).toEqual({
      shipmentRequestId: Number(stored.shipment_request_id),
      shipmentRequestNo: stored.shipment_request_no,
      // 피처 010 — 지시서 QR 값과 피킹 창고(편성 직후라 없다)가 더해졌다.
      code: `SHPREQ:${stored.shipment_request_no}`,
      pickingWarehouses: [],
      replacementCount: 0,
      // 출하 완료 관문(피처 010 S5) — 편성 직후라 피킹 부족이고 완료 출하가 없다.
      // 피처 012 — 피킹 부족에 줄 출고 창고 이름을 싣는다(「피킹 부족: 라인 n(창고 …)」).
      completionBlockers: [
        { code: 'PICKING_SHORT', lineNo: 1, warehouseName: '출하편성창고' }, { code: 'PICKING_SHORT', lineNo: 2, warehouseName: '출하편성창고' },
      ],
      blockerSummary: { PICKING_SHORT: 2 },
      lotJudgmentSummary: { notInspected: 0, accepted: 0, rejected: 0, held: 0 },
      completedShipment: null,
      salesOrderId: ids.salesOrder,
      // 피처 010 시안 차이 보완 — 수주 번호를 함께 싣는다(PDA 피킹 머리·W-04-02 상세).
      salesOrderNo: (await prisma.sales_order.findUniqueOrThrow({ where: { sales_order_id: BigInt(ids.salesOrder) } })).sales_order_no,
      fulfillmentPlantId: stored.fulfillment_plant_id === null ? null : Number(stored.fulfillment_plant_id),
      // 피처 012 — 사업부 지시서는 공장이 없고 사업부·줄 출고 창고 요약을 싣는다.
      businessUnitId: ids.businessUnit,
      businessUnit: await businessUnitOf(ids.businessUnit),
      warehouses: [await warehouseOf(ids.warehouse)],
      // 피처 012 FR-018·FR-019 — 출하가 아직 없어 송신 상태 없음·출하 빈 목록.
      erpSendStatus: null,
      shipments: [],
      customerId: ids.customer,
      shipToPartnerId: ids.shipTo,
      // 피처 010 검증 1회차 — 고객·납품처 이름을 함께 싣는다(PDA 카드·POP 찾기·P-04-06 머리).
      customer: await partnerOf(ids.customer),
      shipTo: await partnerOf(ids.shipTo),
      requestedShipDate: SHIP_DATE,
      statusCode: 'REGISTERED',
      timeSlotCode: 'AFTERNOON',
      shippingInspectionStatusCode: 'PENDING',
      shipmentProgressCode: 'PARTIALLY_ALLOCATED',
      lines: body.lines,
      versionNo: 1,
    });
    expect(ids.customer).not.toBe(ids.shipTo);
    expect(ids.customer).not.toBe(ids.salesOrder);
    // `requested_ship_date` 를 `created_at` 에서 길어 오면 오늘 날짜가 나온다.
    expect(body.requestedShipDate).not.toBe(stored.created_at.toISOString().slice(0, 10));
    expect(body.versionNo).toBe(stored.version_no);
    expect(stored.fulfillment_plant_id).toBeNull();
  });

  async function businessUnitOf(id: number) {
    const row = await prisma.business_unit.findUniqueOrThrow({ where: { business_unit_id: BigInt(id) } });
    return { businessUnitId: id, businessUnitCode: row.business_unit_code, businessUnitName: row.business_unit_name };
  }

  async function warehouseOf(id: number) {
    const row = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: BigInt(id) }, include: { plant: true } });
    return { warehouseId: id, warehouseCode: row.warehouse_code, warehouseName: row.warehouse_name, plantId: Number(row.plant_id), plantName: row.plant.plant_name };
  }

  // ── 도우미 ──────────────────────────────────────────────────────────────
  interface LineInput {
    salesOrderLineId?: number | null;
    itemId?: number;
    requestedQty?: number;
    allocatedQty?: number;
    uomId?: number;
    customerLotRequirement?: string | null;
    shippingInspectionRequired?: boolean;
    minimumRemainingShelfLifeDays?: number | null;
  }

  function line(overrides: LineInput = {}): Record<string, unknown> {
    return {
      itemId: ids.item1,
      requestedQty: 100,
      allocatedQty: 60,
      uomId: ids.uom1,
      shippingInspectionRequired: false,
      warehouseId: ids.warehouse,
      ...overrides,
    };
  }

  function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      customerId: ids.customer,
      shipToPartnerId: ids.shipTo,
      requestedShipDate: SHIP_DATE,
      businessUnitId: ids.businessUnit,
      lines: [line()],
      ...overrides,
    };
  }

  async function create(body: Record<string, unknown>): Promise<RequestBody> {
    const response = await request(app.getHttpServer())
      .post(BASE)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send(body)
      .expect(201);
    return response.body as RequestBody;
  }

  function post(body: Record<string, unknown>, key: string = randomUUID()): request.Test {
    return request(app.getHttpServer()).post(BASE).set('Cookie', cookie).set('Idempotency-Key', key).send(body);
  }

  /** 잔여 시험마다 새 S/O(줄 하나) — 다른 시험의 편성이 잔여를 흔들지 않는다. */
  async function freshSalesOrder(key: string, orderedQty: number): Promise<[number, number]> {
    const created = await prisma.sales_order.create({
      data: {
        sales_order_no: `${PREFIX}-${key}`,
        customer_id: BigInt(ids.customer),
        ship_to_partner_id: BigInt(ids.shipTo),
        order_date: new Date('2026-09-03T00:00:00.000Z'),
        status_code: 'RECEIVED',
        sales_order_line: {
          create: [{ line_no: 1, item_id: BigInt(ids.item1), uom_id: BigInt(ids.uom1), ordered_qty: orderedQty }],
        },
      },
      include: { sales_order_line: true },
    });
    return [Number(created.sales_order_id), Number(created.sales_order_line[0].sales_order_line_id)];
  }

  async function reject(
    body: Record<string, unknown>,
  ): Promise<{ field?: string; code: string }[]> {
    const response = await request(app.getHttpServer())
      .post(BASE)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send(body)
      .expect(400);
    return response.body.errors as { field?: string; code: string }[];
  }

  async function countOurs(): Promise<number> {
    return prisma.shipment_request.count({
      where: { customer_id: BigInt(ids.customer) },
    });
  }

  async function makeMasters(): Promise<void> {
    // 사업부·창고 마스터는 접두어로 «있으면 쓴다» — 지시서 줄이 창고를 가리켜 지우지 않는다.
    const entity = (await prisma.legal_entity.findFirst({ where: { legal_entity_code: `${PREFIX}-LE` } }))
      ?? await prisma.legal_entity.create({ data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '출하편성법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' } });
    const unit = (await prisma.business_unit.findFirst({ where: { business_unit_code: `${PREFIX}-BU` } }))
      ?? await prisma.business_unit.create({ data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '출하편성사업부' } });
    const plant = (await prisma.plant.findFirst({ where: { plant_code: `${PREFIX}-P` } }))
      ?? await prisma.plant.create({ data: {
        legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_code: `${PREFIX}-P`, plant_name: '출하편성공장', timezone_code: 'Asia/Ho_Chi_Minh',
      } });
    const warehouse = (await prisma.warehouse.findFirst({ where: { warehouse_code: `${PREFIX}-WH` } }))
      ?? await prisma.warehouse.create({ data: {
        plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-WH`, warehouse_name: '출하편성창고',
        warehouse_type_code: 'PRODUCT', management_level_code: 'WAREHOUSE',
      } });
    ids.businessUnit = Number(unit.business_unit_id);
    ids.warehouse = Number(warehouse.warehouse_id);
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
          item_name: `출하편성검사품목${suffix}`,
          item_type_code: 'FINISHED',
          base_uom_id: BigInt(ids.uom1),
        },
      });
      ids[key] = Number(item.item_id);
      // ⭐ 편성이 검사 필수 라인마다 OQC 의뢰를 만들고, 그때 «유효한 기준 버전»을 요구한다.
      //   없으면 400 STATE_LOCKED 로 편성 자체가 막힌다 — 마스터 결손을 조용히 넘기지 않는다.
      const plan = await prisma.inspection_plan.create({
        data: {
          inspection_plan_code: `${PREFIX}-OQC-${suffix}`,
          inspection_plan_name: `출하편성검사기준${suffix}`,
          item_id: item.item_id,
          inspection_type_code: 'OQC',
          is_active: true,
        },
      });
      await prisma.inspection_plan_version.create({
        data: {
          inspection_plan_id: plan.inspection_plan_id,
          plan_version: 1,
          effective_from: new Date('2020-01-01'),
          // ⛔ 코드 그룹의 «살아 있는» 값이다 — `EVERY_LOT` 은 폐기됐고 `FULL` 은 없는 값이다.
          //    DB CHECK 가 없어 아무 문자열이나 들어가므로 여기서 지킨다.
          sampling_method_code: 'FULL_INSPECTION',
          inspection_frequency_code: 'PRODUCTION_LOT',
          status_code: 'CONFIRMED',
        },
      });
    }
    // ⭐ 배송처를 고객과 «다른» 파트너로 세운다 — 같으면 두 칸을 뒤바꿔도 안 잡힌다(§6-3 ⑵).
    for (const [key, suffix] of [
      ['customer', 'C1'],
      ['shipTo', 'SH1'],
      ['customer2', 'C2'],
    ] as const) {
      const partner = await prisma.partner.create({
        data: { partner_code: `${PREFIX}-${suffix}`, partner_name: `출하편성검사파트너${suffix}` },
      });
      ids[key] = Number(partner.partner_id);
    }

    const salesOrder = await prisma.sales_order.create({
      data: {
        sales_order_no: `${PREFIX}-SO`,
        customer_id: BigInt(ids.customer),
        ship_to_partner_id: BigInt(ids.shipTo),
        order_date: new Date('2026-09-01T00:00:00.000Z'),
        status_code: 'RECEIVED',
        sales_order_line: {
          create: [
            { line_no: 1, item_id: BigInt(ids.item1), uom_id: BigInt(ids.uom1), ordered_qty: 500 },
            { line_no: 2, item_id: BigInt(ids.item2), uom_id: BigInt(ids.uom1), ordered_qty: 300 },
          ],
        },
      },
      include: { sales_order_line: { orderBy: { line_no: 'asc' } } },
    });
    ids.salesOrder = Number(salesOrder.sales_order_id);
    ids.salesOrderLine1 = Number(salesOrder.sales_order_line[0].sales_order_line_id);
    ids.salesOrderLine2 = Number(salesOrder.sales_order_line[1].sales_order_line_id);

    // ⭐ 짝 검사의 「안 걸리는 행」 — 지시서가 둘이라야 W-13 이 공허하지 않다(§6-3 ⑵).
    const other = await prisma.sales_order.create({
      data: {
        sales_order_no: `${PREFIX}-SO2`,
        customer_id: BigInt(ids.customer2),
        ship_to_partner_id: BigInt(ids.shipTo),
        order_date: new Date('2026-09-02T00:00:00.000Z'),
        status_code: 'RECEIVED',
        sales_order_line: {
          create: [{ line_no: 1, item_id: BigInt(ids.item1), uom_id: BigInt(ids.uom1), ordered_qty: 200 }],
        },
      },
      include: { sales_order_line: true },
    });
    ids.otherSalesOrder = Number(other.sales_order_id);
    ids.otherSalesOrderLine = Number(other.sales_order_line[0].sales_order_line_id);
  }

  /** 편성은 403 을 «선언»한 자리다 — 권한 있는 세션과 없는 세션을 둘 다 세운다. */
  async function makeUser(): Promise<void> {
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '출하편성검사', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '출하편성검사용' } });
    await prisma.role_permission.createMany({
      data: PERMISSIONS.map((permission_code) => ({ role_id: role.role_id, permission_code })),
    });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    probeUserId = Number(user.app_user_id);

    const noPerm = await prisma.app_user.create({
      data: { login_id: NOPERM_ID, user_name: '출하편성무권한', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: noPerm.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    cookie = await login(LOGIN_ID);
    noPermCookie = await login(NOPERM_ID);
  }

  async function login(loginId: string): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  async function cleanup(): Promise<void> {
    const OURS = `SELECT partner_id FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`;
    for (const sql of [
      // ⛔ 전표 «번호»로 지우지 마라 — 번호는 변이 하네스가 바꾸는 바로 그 값이라(채번 기간 축
      //    변이는 `SR-{오늘}-…` 를 만든다) 실패한 회차의 행이 남아 다음 회차의 정리를 FK 로 막는다.
      //    파트너는 어떤 변이로도 안 움직이는 축이다.
      `DELETE FROM logistics.shipment_request_line WHERE shipment_request_id IN (
         SELECT shipment_request_id FROM logistics.shipment_request
          WHERE customer_id IN (${OURS}) OR ship_to_partner_id IN (${OURS}))`,
      `DELETE FROM logistics.shipment_request
        WHERE customer_id IN (${OURS}) OR ship_to_partner_id IN (${OURS})`,
      `DELETE FROM logistics.sales_order_line WHERE sales_order_id IN (
         SELECT sales_order_id FROM logistics.sales_order WHERE sales_order_no LIKE '${PREFIX}%')`,
      `DELETE FROM logistics.sales_order WHERE sales_order_no LIKE '${PREFIX}%'`,
      // ⭐ 편성이 만든 OQC 의뢰와 그 기준 — 품목보다 «먼저» 지운다(item_id FK).
      `DELETE FROM quality.inspection_request
        WHERE item_id IN (SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%')`,
      `DELETE FROM quality.inspection_plan_version WHERE inspection_plan_id IN (
         SELECT inspection_plan_id FROM quality.inspection_plan
          WHERE inspection_plan_code LIKE '${PREFIX}%')`,
      `DELETE FROM quality.inspection_plan WHERE inspection_plan_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
      // ⭐ W-25 가 「각각 0001」을 보므로 이 스위트가 쓴 기간 카운터를 지운다.
      `DELETE FROM app.numbering_counter
         WHERE period_key IN (${NUM_KEYS.map((k) => `'${k}'`).join(', ')})
           AND numbering_rule_id IN (SELECT numbering_rule_id FROM app.numbering_rule
                                      WHERE document_type_code = 'SHIPMENT_REQUEST')`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
    for (const loginId of [LOGIN_ID, NOPERM_ID]) {
      const target = await prisma.app_user.findUnique({ where: { login_id: loginId } });
      if (!target) continue;
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: target.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: target.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
