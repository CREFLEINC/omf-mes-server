/**
 * 입고 — 원장에 «쓰는» 첫 도메인. 화면 `W-01-10`.
 *
 * ⭐ 이 스위트가 못 박는 것 셋 — 등록 한 번이 **전표·원장·잔액을 함께** 만든다 ·
 * 라인마다 **적치 지시**가 생기고 응답이 그 식별자를 싣는다 · 같은 멱등키 재전송이 **원장을 두 번 만들지 않는다**.
 *
 * ⛔ 보류 해제는 여기 없다 — 「LOT 재고 상태」와 「의심자재 보류 기록」은 다른 축이고
 * 뒤의 것은 `W-03-02` 소관이다(되돌림 §Z-8).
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
import { NumberingService } from '../src/core/numbering';
import { PrismaService } from '../src/prisma/prisma.service';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { legacyGoodsReceipt } from './support/legacy-goods-receipt';

const LOGIN_ID = 'e2e-gr-probe';
const NOPERM_ID = 'e2e-gr-noperm';
const PASSWORD = 'GR-검사-비밀번호';
const PREFIX = 'GRE2E';
const ROLE = 'E2E_GR';
const PERMISSIONS = ['W-01-10', 'W-01-05', 'W-01-06'];
const DAY = '2026-05-04';
const AT = '2026-05-04T02:00:00.000Z';

function validator(operation: string, status = 200): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8'),
  ) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/${status}/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

const key = (): string => randomUUID();

interface ReceiptBody {
  goodsReceiptId: number;
  goodsReceiptNo: string;
  statusCode: string;
  erpMessageQueued: boolean;
}
interface LineBody {
  goodsReceiptLineId: number;
  lineNo: number;
  putawayTaskId: number | null;
  inventoryTransactionLineId: number | null;
  receiptQty: number;
}
interface Detail {
  goodsReceipt: ReceiptBody;
  lines: LineBody[];
}
interface LineDraft {
  itemId: number;
  lotId: number;
  receiptQty: number;
  uomId: number;
  qualityStatusCode?: string;
  inventoryStatusCode?: string;
  destinationLocationId: number;
}
interface Draft {
  receiptTypeCode: string;
  plantId: number;
  warehouseId: number;
  receiptDatetime: string;
  businessDate: string;
  lines: LineDraft[];
  sourceDocumentTypeCode?: string;
  sourceDocumentId?: number;
}

describe('입고 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let noPermCookie: string[];

  let plantId: number;
  let otherPlantId: number;
  let itemId: number;
  let otherItemId: number;
  let uomId: number;
  let warehouseId: number;
  let dockId: number;
  let otherLocationId: number;
  let defectWarehouseId: number;
  let defectLocationId: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);

    await cleanup();
    await makeUsers();
    await makeMasters();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⛔ 권한이 없으면 입고 처리가 403 이다', async () => {
    await request(app.getHttpServer())
      .post('/api/logistics/goods-receipts')
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', key())
      .send(await body())
      .expect(403);
  });

  it('⛔ 라인이 없으면 400 이다 — 계약이 「최소 1행」이라 적고 minItems 를 안 걸었다', async () => {
    const rejected = await post({ ...(await body()), lines: [] }).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'lines', code: 'LINE_REQUIRED' });
  });

  it('⛔ 원천 문서 유형만 채우면 400 이다 — 유형과 식별자는 짝이다', async () => {
    const rejected = await post({
      ...(await body()),
      sourceDocumentTypeCode: 'INBOUND_RECEIPT',
    }).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({
      field: 'sourceDocumentTypeCode',
      code: 'PAIR',
    });
  });

  it('⛔ 다른 공장의 창고면 400 이다 — 잔량의 조직 축이 전표와 어긋난다', async () => {
    const rejected = await post({ ...(await body()), plantId: otherPlantId }).expect(400);
    expect(rejected.body.errors.map((e: { field: string }) => e.field)).toContain('warehouseId');
  });

  it('⛔ 남의 창고 위치로는 못 잡는다', async () => {
    const draft = await body();
    draft.lines[0].destinationLocationId = otherLocationId;

    const rejected = await post(draft).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({
      field: 'lines[0].destinationLocationId',
      code: 'INVALID',
    });
  });

  it('⛔ 사용 중지된 위치로는 못 잡는다', async () => {
    const draft = await body();
    const where = { location_id: draft.lines[0].destinationLocationId as number };
    await prisma.location.update({ where, data: { is_active: false } });

    const rejected = await post(draft).expect(400);
    await prisma.location.update({ where, data: { is_active: true } });

    expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].destinationLocationId', code: 'INVALID' })]);
  });

  it('⛔ LOT 의 품목이 아니면 400 이다 — 계보가 그 두 축으로 이어진다', async () => {
    const draft = await body();
    draft.lines[0].itemId = otherItemId;

    const rejected = await post(draft).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'lines[0].itemId', code: 'INVALID' });
  });

  it('⛔ 없는 입고 유형 코드는 400 이다', async () => {
    const rejected = await post({ ...(await body()), receiptTypeCode: 'NO_SUCH' }).expect(400);
    expect(rejected.body.errors[0]).toMatchObject({ field: 'receiptTypeCode', code: 'INVALID' });
  });

  it('⭐ 등록 한 번이 전표·원장·잔액을 함께 만든다', async () => {
    const detail = await create();

    expect(detail.goodsReceipt.statusCode).toBe('POSTED');
    expect(detail.goodsReceipt.goodsReceiptNo).toMatch(/^GR-20260504-\d{4,}$/);
    expect(detail.lines[0].inventoryTransactionLineId).not.toBeNull();

    const ledger = await prisma.inventory_transaction.findFirstOrThrow({
      where: {
        source_document_type_code: 'GOODS_RECEIPT',
        source_document_id: detail.goodsReceipt.goodsReceiptId,
      },
      include: { inventory_transaction_line: true },
    });
    expect(ledger.transaction_no).toBe(detail.goodsReceipt.goodsReceiptNo);
    expect(ledger.inventory_transaction_line).toHaveLength(1);
    // 도착지만 있고 출발지가 없다 — 그것이 「들어왔다」의 표현이다.
    expect(ledger.inventory_transaction_line[0].from_warehouse_id).toBeNull();
    expect(Number(ledger.inventory_transaction_line[0].to_location_id)).toBe(dockId);
  });

  it('⭐ 잔액이 입고 수량만큼 는다', async () => {
    const before = await onHand();

    await create({ receiptQty: 7 });

    expect(await onHand()).toBe(before + 7);
  });

  it('⛔ 같은 멱등키 재전송은 전표를 두 번 만들지 않는다 — 원장도 하나다', async () => {
    const draft = await body();
    const idempotencyKey = key();

    const first = await send(draft, idempotencyKey).expect(201);
    const before = await onHand();
    const second = await send(draft, idempotencyKey).expect(201);

    expect(second.body.goodsReceipt.goodsReceiptId).toBe(first.body.goodsReceipt.goodsReceiptId);
    expect(await onHand()).toBe(before);
    const ledgers = await prisma.inventory_transaction.count({
      where: {
        source_document_type_code: 'GOODS_RECEIPT',
        source_document_id: first.body.goodsReceipt.goodsReceiptId,
      },
    });
    expect(ledgers).toBe(1);
  });

  it('⭐ 저장이 실패하면 재고와 전표가 그대로이고, 같은 키로 다시 보내면 한 번만 입고한다', async () => {
    const draft = await body();
    const idempotencyKey = key();
    const before = await onHand();

    await expectOnceAfterFailure(prisma, () => send(draft, idempotencyKey), 201, () => onHand());

    expect(await onHand()).toBe(before + draft.lines[0].receiptQty);
  });

  it('⭐ 라인마다 적치 지시가 생기고 응답이 그 식별자를 싣는다', async () => {
    const detail = await create();

    expect(detail.lines[0].putawayTaskId).not.toBeNull();
    const task = await prisma.putaway_task.findUniqueOrThrow({
      where: { putaway_task_id: detail.lines[0].putawayTaskId as number },
    });
    expect(task.status_code).toBe('PENDING');
    expect(task.putaway_task_no).toMatch(/^PT-20260504-\d{4,}$/);
    // 라인이 보낸 목적지는 「전기 시점의 장부 위치」라 지시의 «출발지»가 된다.
    expect(Number(task.from_location_id)).toBe(dockId);
    expect(Number(task.task_qty)).toBe(detail.lines[0].receiptQty);
  });

  it('입고 — 같은 영업일 두 건을 동시에 처리해도 번호가 겹치지 않고 타임아웃도 나지 않는다(count()+1 이 아니다)', async () => {
    const drafts = [await body(), await body()];

    const [first, second] = await Promise.all(drafts.map((draft) => send(draft)));

    // `count()+1` 은 둘 다 같은 값을 뽑아 하나가 유일 제약에 걸렸다. 카운터가 업무
    // 트랜잭션 «밖»이라 행 잠금이 전표 커밋까지 가지 않는다 — `P2028` 이면 500 이 된다.
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(first.body.goodsReceipt.goodsReceiptNo).not.toBe(second.body.goodsReceipt.goodsReceiptNo);
  });

  it('Q21 R-2 구매 입하 LOT 이면 409 USE_PDA_PUTAWAY — 전표·원장 없음, 입하와 무관한 LOT 은 그대로 201', async () => {
    const draft = await body();
    draft.lines[0].lotId = await makeLot(itemId, 'INBOUND_RECEIPT_LINE');
    const rejected = await send(draft).expect(409);
    const validate = validator('POST /logistics/goods-receipts', 409);
    expect(validate(rejected.body)).toBe(true);
    expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'USE_PDA_PUTAWAY' })]);
    expect(await prisma.goods_receipt_line.count({ where: { lot_id: draft.lines[0].lotId } })).toBe(0);
    await send(await body()).expect(201);
  });

  it('⛔ 같은 입하 LOT 을 동시에 두 번 입고하면 하나만 들어간다 — 상한은 LOT 을 잠근 전기 트랜잭션 안에서 판정한다(#755)', async () => {
    const draft = await body();
    draft.lines[0].lotId = await makeLot(itemId, 'INBOUND_RECEIPT_LINE');
    draft.lines[0].receiptQty = 60; // LOT 수량 100 — 둘을 합치면 넘는다.
    // 두 요청이 바깥 검사를 함께 지난 뒤에 전기로 가게 한다 — 입고번호 뽑기(검사 뒤 · 트랜잭션 앞)에서 서로를 기다린다.
    const numbering = app.get(NumberingService);
    const next = numbering.next.bind(numbering);
    let arrived = 0;
    let release = (): void => undefined;
    const together = new Promise<void>((resolve) => (release = resolve));
    const spy = jest.spyOn(numbering, 'next').mockImplementation(async (type, plant, day) => {
      if (type === 'GOODS_RECEIPT' && ++arrived === 2) release();
      if (type === 'GOODS_RECEIPT') await together;
      return next(type, plant, day);
    });

    // 구매 입하 LOT 은 API 가 409 다 — 배포 전 웹 입고를 재현하는 서비스 호출로 본다(입고 문은 PDA 적치도 같이 쓴다).
    const responses = await Promise.all([legacyGoodsReceipt(app, cookie, draft), legacyGoodsReceipt(app, cookie, draft)]).finally(() => spy.mockRestore());

    expect(responses.map((response) => response.status).sort()).toEqual([201, 400]);
    expect(responses.find((response) => response.status === 400)?.body.errors).toEqual([
      expect.objectContaining({ field: 'lines[0].receiptQty', code: 'INVALID' }),
    ]);
    const received = await prisma.goods_receipt_line.aggregate({
      where: { lot_id: draft.lines[0].lotId },
      _sum: { receipt_qty: true },
    });
    expect(Number(received._sum.receipt_qty)).toBe(60);
  });

  it('입고 — 번호 형식이 GR-YYYYMMDD-NNNN 그대로다(정규식은 \\d{4,} 로 넓힌다 — 카운터가 회차마다 오른다)', async () => {
    const detail = await create();

    expect(detail.goodsReceipt.goodsReceiptNo).toMatch(/^GR-20260504-\d{4,}$/);
    const task = await prisma.putaway_task.findUniqueOrThrow({
      where: { putaway_task_id: detail.lines[0].putawayTaskId as number },
    });
    expect(task.putaway_task_no).toMatch(/^PT-20260504-\d{4,}$/);
  });

  it('입고 — 라인 2건이면 적치 지시 번호도 둘이고 서로 다르다', async () => {
    const draft = await body();
    draft.lines.push({ ...draft.lines[0], lotId: await makeLot(itemId) });

    const created = await send(draft).expect(201);

    const detail = created.body as Detail;
    expect(detail.lines).toHaveLength(2);
    const tasks = await prisma.putaway_task.findMany({
      where: {
        putaway_task_id: { in: detail.lines.map((line) => line.putawayTaskId as number) },
      },
    });
    expect(new Set(tasks.map((task) => task.putaway_task_no)).size).toBe(2);
  });

  it('⛔ 입하·ERP 발주에 이어지지 않은 입고는 ERP 송신을 적재하지 않는다(장부 P-104)', async () => {
    const detail = await create();
    expect(detail.goodsReceipt.erpMessageQueued).toBe(false);
  });

  it('⭐ 목록이 입고번호로 검색된다', async () => {
    const detail = await create();

    const found = await list(`q=${detail.goodsReceipt.goodsReceiptNo}`);
    expect(found.items.map((row) => row.goodsReceiptId)).toContain(
      detail.goodsReceipt.goodsReceiptId,
    );
  });

  it('⭐ 상세가 ETag 를 준다 — 다음 쓰기의 If-Match 다', async () => {
    const detail = await create();

    const response = await request(app.getHttpServer())
      .get(`/api/logistics/goods-receipts/${detail.goodsReceipt.goodsReceiptId}`)
      .set('Cookie', cookie)
      .expect(200);
    const validate = validator('GET /logistics/goods-receipts/{goodsReceiptId}');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(response.headers.etag).toBeDefined();
  });

  it('⭐ 라인 목록을 따로 준다', async () => {
    const detail = await create();

    const response = await request(app.getHttpServer())
      .get(`/api/logistics/goods-receipts/${detail.goodsReceipt.goodsReceiptId}/lines`)
      .set('Cookie', cookie)
      .expect(200);
    const validate = validator('GET /logistics/goods-receipts/{goodsReceiptId}/lines');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(response.body.items).toHaveLength(1);
  });

  it('⛔ 없는 전표는 404 다', async () => {
    await request(app.getHttpServer())
      .get('/api/logistics/goods-receipts/999999999')
      .set('Cookie', cookie)
      .expect(404);
  });

  describe('제품 입고 품질 — 서버가 LOT 판정으로 정한다(PDA M-04-04 가 늘 검사 대기를 보냈다)', () => {
    it('PQC 생략·합격으로 정상인 LOT 은 화면이 검사 대기를 보내도 정상 · 가용으로 입고된다', async () => {
      const draft = await productDraft('NORMAL');
      await send(draft).expect(201);
      expect(await balancesOf(draft.lines[0].lotId)).toEqual([{ quality: 'NORMAL', inventory: 'AVAILABLE', qty: 10 }]);
    });

    it('PQC 전(검사 대기) LOT 은 화면이 정상을 보내도 검사 대기 · 가용으로 입고된다', async () => {
      const draft = await productDraft('INSPECTION_PENDING', { qualityStatusCode: 'NORMAL' });
      await send(draft).expect(201);
      expect(await balancesOf(draft.lines[0].lotId)).toEqual([{ quality: 'INSPECTION_PENDING', inventory: 'AVAILABLE', qty: 10 }]);
    });

    it('품질·재고 상태를 안 보내도 LOT 판정으로 입고된다', async () => {
      const draft = await productDraft('NORMAL', { qualityStatusCode: undefined, inventoryStatusCode: undefined });
      await send(draft).expect(201);
      expect(await balancesOf(draft.lines[0].lotId)).toEqual([{ quality: 'NORMAL', inventory: 'AVAILABLE', qty: 10 }]);
    });

    it('정상 LOT 이 같은 자리로 두 번 들어와도 잔고 줄은 하나다', async () => {
      const draft = await productDraft('NORMAL');
      await send(draft).expect(201);
      await send({ ...draft, lines: [{ ...draft.lines[0], qualityStatusCode: 'NORMAL', receiptQty: 5 }] }).expect(201);
      expect(await balancesOf(draft.lines[0].lotId)).toEqual([{ quality: 'NORMAL', inventory: 'AVAILABLE', qty: 15 }]);
    });

    it('불량 LOT 은 불량창고가 아니면 400 이고, 불량창고면 불량 · 보류로 입고된다', async () => {
      const draft = await productDraft('DEFECTIVE');
      const rejected = await send(draft).expect(400);
      expect(rejected.body.errors[0]).toMatchObject({ field: 'lines[0].lotId', code: 'STATE_LOCKED' });
      expect(await balancesOf(draft.lines[0].lotId)).toEqual([]);

      await send({ ...draft, warehouseId: defectWarehouseId, lines: [{ ...draft.lines[0], destinationLocationId: defectLocationId }] }).expect(201);
      expect(await balancesOf(draft.lines[0].lotId)).toEqual([{ quality: 'DEFECTIVE', inventory: 'ON_HOLD', qty: 10 }]);
    });

    describe('입고 전 OQC(사용자 결정 2026-12-21) — 마지막 판정이 보류·불합격인 LOT 은 다시 합격하기 전에 입고하지 못한다', () => {
      /** 생산 창고 OQC 판정 행 — 의뢰(OQC · 대상 LOT)와 판정 회차들. */
      async function judged(draft: Draft, ...judgments: string[]): Promise<void> {
        const lotId = BigInt(draft.lines[0].lotId);
        const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } });
        const unit = await prisma.business_unit.findFirstOrThrow({ where: { business_unit_code: `${PREFIX}-BU` } });
        const workerNo = `${PREFIX}-OQC-W`;
        const inspector = (await prisma.worker.findFirst({ where: { worker_no: workerNo } })) ?? await prisma.worker.create({ data: {
          worker_no: workerNo, worker_name: 'OQC 검사자', business_unit_id: unit.business_unit_id, plant_id: lot.plant_id, status_code: 'EMPLOYED',
        } });
        // LOT 마다 의뢰 하나에 회차를 쌓는다 — 있으면 쓴다.
        const made = (await prisma.inspection_request.findFirst({ where: { lot_id: lotId, inspection_type_code: 'OQC' } }))
          ?? await prisma.inspection_request.create({ data: {
            inspection_request_no: `IRQ-${key()}`, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: lotId, lot_id: lotId,
            item_id: lot.item_id, target_qty: 10, uom_id: lot.uom_id, status_code: 'COMPLETED', requested_at: new Date(),
          } });
        const rounds = await prisma.inspection_result.count({ where: { inspection_request_id: made.inspection_request_id } });
        for (const [index, judgment] of judgments.entries()) {
          await prisma.inspection_result.create({ data: {
            inspection_result_no: `IRS-${key()}`, inspection_request_id: made.inspection_request_id, inspection_round: rounds + index + 1,
            inspected_qty: 10, accepted_qty: judgment === 'ACCEPTED' ? 10 : 0, rejected_qty: 0, held_qty: judgment === 'HELD' ? 10 : 0,
            uom_id: lot.uom_id, overall_judgment_code: judgment, inspector_id: inspector.worker_id, inspected_at: new Date(), confirmed_at: new Date(),
            status_code: 'CONFIRMED', idempotency_key: key(),
          } });
        }
      }

      it('보류 LOT 은 400 이고 재검에서 합격하면 입고된다', async () => {
        const draft = await productDraft('INSPECTION_PENDING');
        await judged(draft, 'HELD');
        const rejected = await send(draft).expect(400);
        expect(rejected.body.errors[0]).toMatchObject({ field: 'lines[0].lotId', code: 'STATE_LOCKED' });
        expect(await balancesOf(draft.lines[0].lotId)).toEqual([]);

        await judged(draft, 'ACCEPTED');
        await send(draft).expect(201);
      });

      it('판정이 없는 LOT 은 영향이 없다', async () => {
        const draft = await productDraft('NORMAL');
        await send(draft).expect(201);
      });
    });

    it('폐기 LOT 은 400 이다', async () => {
      const draft = await productDraft('SCRAPPED');
      const rejected = await send(draft).expect(400);
      expect(rejected.body.errors[0]).toMatchObject({ field: 'lines[0].lotId', code: 'STATE_LOCKED' });
    });

    it('제품 입고가 아니면 품질 상태가 빠질 때 400 REQUIRED 다', async () => {
      const draft = await body();
      const { qualityStatusCode: _omitted, ...line } = draft.lines[0];
      const rejected = await send({ ...draft, lines: [line] }).expect(400);
      expect(rejected.body.errors[0]).toMatchObject({ field: 'lines[0].qualityStatusCode', code: 'REQUIRED' });
    });
  });

  /** 제품 LOT(`PRODUCTION`)을 그 판정으로 만들고, PDA 처럼 검사 대기 · 가용을 실은 제품 입고 본문을 낸다. */
  async function productDraft(lotStatus: string, line: Partial<LineDraft> = {}): Promise<Draft> {
    const draft = await body();
    // 실적이 없는 LOT 이다 — W/O 가 원천이면 만든 양(0)이 입고 상한이라, 상태만 보는 이 시험은 W/O 와 무관한 원천을 쓴다.
    await prisma.lot.update({
      where: { lot_id: draft.lines[0].lotId }, data: { lot_type_code: 'PRODUCTION', status_code: lotStatus, source_type_code: 'STOCK_DIRECT_REGISTRATION' },
    });
    return {
      ...draft,
      receiptTypeCode: 'PRODUCT',
      lines: [{ ...draft.lines[0], qualityStatusCode: 'INSPECTION_PENDING', inventoryStatusCode: 'AVAILABLE', ...line }],
    };
  }

  async function balancesOf(lotId: number): Promise<{ quality: string; inventory: string; qty: number }[]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId }, orderBy: { inventory_balance_id: 'asc' } });
    return rows.map((row) => ({ quality: row.quality_status_code, inventory: row.inventory_status_code, qty: Number(row.on_hand_qty) }));
  }

  function send(payload: object, idempotencyKey = key()): request.Test {
    return request(app.getHttpServer())
      .post('/api/logistics/goods-receipts')
      .set('Cookie', cookie)
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);
  }

  const post = send;

  async function create(
    overrides: { receiptQty?: number; itemId?: number; lotId?: number } = {},
  ): Promise<Detail> {
    const draft = await body();
    if (overrides.itemId !== undefined) draft.lines[0].itemId = overrides.itemId;
    if (overrides.lotId !== undefined) draft.lines[0].lotId = overrides.lotId;
    if (overrides.receiptQty !== undefined) draft.lines[0].receiptQty = overrides.receiptQty;

    const created = await send(draft).expect(201);
    const validate = validator('POST /logistics/goods-receipts', 201);
    expect(validate(created.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return created.body as Detail;
  }

  async function list(query: string): Promise<{ items: ReceiptBody[] }> {
    const response = await request(app.getHttpServer())
      .get(`/api/logistics/goods-receipts?${query}`)
      .set('Cookie', cookie)
      .expect(200);
    const validate = validator('GET /logistics/goods-receipts');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return response.body;
  }

  /** ⛔ LOT 이 잔량의 «차원»이라 건마다 행이 갈린다 — 그 자리의 잔액은 합이다. */
  async function onHand(location = dockId, item = itemId): Promise<number> {
    const sum = await prisma.inventory_balance.aggregate({
      where: { item_id: item, location_id: location, quality_status_code: 'NORMAL' },
      _sum: { on_hand_qty: true },
    });
    return Number(sum._sum.on_hand_qty ?? 0);
  }

  /** 라인마다 LOT 이 하나씩 필요하다 — 같은 LOT 을 두 번 잡으면 잔량 차원이 겹친다. */
  async function body(): Promise<Draft> {
    return {
      receiptTypeCode: 'MATERIAL',
      plantId,
      warehouseId,
      receiptDatetime: AT,
      businessDate: DAY,
      lines: [
        {
          itemId,
          lotId: await makeLot(itemId),
          receiptQty: 10,
          uomId,
          qualityStatusCode: 'NORMAL',
          inventoryStatusCode: 'AVAILABLE',
          destinationLocationId: dockId,
        },
      ],
    };
  }

  let lotSeq = 0;
  /**
   * ⭐ 구매 입하 LOT 은 이 API 가 409 로 막는다(피처 009 · R-2) — API 의 공통 동작(전표·원장·멱등·번호·적치 지시)은
   * 입하와 무관한 LOT(제품 LOT 모양)으로 본다. 입하 LOT 의 입고 문은 `legacyGoodsReceipt` 로 서비스를 직접 부른다.
   */
  async function makeLot(item: number, source = 'WORK_ORDER'): Promise<number> {
    lotSeq += 1;
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-LOT-${lotSeq}`,
        item_id: item,
        lot_type_code: 'MATERIAL',
        plant_id: plantId,
        initial_qty: 100,
        uom_id: uomId,
        source_type_code: source,
        // 없는 원천 — 1번은 다른 검사가 만든 입하 줄이라 ERP 발주에 이어져 있으면 송신을 적재하고,
        // IQC 대상이면 입고가 막힌다. 이 검사는 입하 줄과 상관없는 입고만 본다.
        source_id: 0,
        status_code: 'INSPECTION_PENDING',
        completed_at: new Date(),
      },
    });
    return Number(lot.lot_id);
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: {
        legal_entity_code: `${PREFIX}-LE`,
        legal_entity_name: '입고검사법인',
        country_code: 'VN',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    const unit = await prisma.business_unit.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        business_unit_code: `${PREFIX}-BU`,
        business_unit_name: '입고검사사업부',
      },
    });
    const plant = await prisma.plant.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        plant_code: `${PREFIX}-P`,
        plant_name: '입고검사공장',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    plantId = Number(plant.plant_id);
    const other = await prisma.plant.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        plant_code: `${PREFIX}-P2`,
        plant_name: '입고검사공장2',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    otherPlantId = Number(other.plant_id);

    const uom = await prisma.uom.findFirstOrThrow();
    uomId = Number(uom.uom_id);
    for (const [suffix, target] of [['IT', 'plain'], ['IT2', 'other']] as const) {
      const item = await prisma.item.create({
        data: {
          item_code: `${PREFIX}-${suffix}`,
          item_name: `입고검사품목${suffix}`,
          item_type_code: 'RAW_MATERIAL',
          base_uom_id: uom.uom_id,
          lot_controlled: true,
        },
      });
      if (target === 'plain') itemId = Number(item.item_id);
      else otherItemId = Number(item.item_id);
    }

    const warehouse = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WH`,
        warehouse_name: '입고검사창고',
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
      },
    });
    warehouseId = Number(warehouse.warehouse_id);
    const otherWarehouse = await prisma.warehouse.create({
      data: {
        plant_id: other.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WH2`,
        warehouse_name: '입고검사창고2',
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
      },
    });

    const dock = await prisma.location.create({
      data: {
        warehouse_id: warehouse.warehouse_id,
        location_code: `${PREFIX}-DOCK`,
        location_name: '입하장',
        location_type_code: 'BIN',
      },
    });
    dockId = Number(dock.location_id);
    const foreign = await prisma.location.create({
      data: {
        warehouse_id: otherWarehouse.warehouse_id,
        location_code: `${PREFIX}-LOC2`,
        location_name: '남의창고위치',
        location_type_code: 'BIN',
      },
    });
    otherLocationId = Number(foreign.location_id);
    const defect = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WHD`,
        warehouse_name: '입고검사불량창고',
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
        is_defect: true,
      },
    });
    defectWarehouseId = Number(defect.warehouse_id);
    const defectLocation = await prisma.location.create({
      data: { warehouse_id: defect.warehouse_id, location_code: `${PREFIX}-DEF`, location_name: '불량', location_type_code: 'BIN' },
    });
    defectLocationId = Number(defectLocation.location_id);
  }

  async function makeUsers(): Promise<void> {
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '입고검사', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    const other = await prisma.app_user.create({
      data: { login_id: NOPERM_ID, user_name: '권한없음', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: other.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    noPermCookie = await login(NOPERM_ID);

    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '입고검사용' } });
    await prisma.role_permission.createMany({
      data: PERMISSIONS.map((permission_code) => ({ role_id: role.role_id, permission_code })),
    });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    cookie = await login();
  }

  async function login(loginId: string = LOGIN_ID): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    return Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** ⛔ 원장은 트리거가 행 삭제를 막아 TRUNCATE 뿐이다 — 재고 스위트들과 같은 이유다. */
  async function cleanup(): Promise<void> {
    await prisma.$executeRawUnsafe(
      `TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE`,
    );
    await prisma.$executeRawUnsafe(`
      DELETE FROM inventory.inventory_balance
       WHERE item_id IN (SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`
      DELETE FROM logistics.putaway_task
       WHERE putaway_task_no LIKE 'PT-%'
         AND item_id IN (SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`
      DELETE FROM logistics.goods_receipt_line
       WHERE item_id IN (SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`
      DELETE FROM logistics.goods_receipt
       WHERE plant_id IN (SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`
      DELETE FROM quality.inspection_result
       WHERE inspection_request_id IN (SELECT q.inspection_request_id FROM quality.inspection_request q
                                         JOIN trace.lot l USING (lot_id) WHERE l.lot_no LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`
      DELETE FROM quality.inspection_request
       WHERE lot_id IN (SELECT lot_id FROM trace.lot WHERE lot_no LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`DELETE FROM trace.lot WHERE lot_no LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`);
    for (const id of [LOGIN_ID, NOPERM_ID]) {
      const target = await prisma.app_user.findUnique({ where: { login_id: id } });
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
