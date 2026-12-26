/**
 * 입고 관리 허브 — 발주 하나의 LOT 진행(#805 · omf-all-around#168 · 장부 P-110).
 *
 * 실제 API 로 잇는다 — 판정(W-01-01) · 입고(W-01-10). LOT 은 옛 등록 경로가 남긴 이전 데이터 모양으로 넣고
 * (`issueLabel` — 옛 경로는 닫혔다 · 피처 005 FR-036), 적치 완료만 행을 바꾼다
 * (단말 작업자·버전 머리가 드는 쓰기라 이 시험의 관심이 아니다).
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
import { legacyGoodsReceiptCall } from './support/legacy-goods-receipt';

const PREFIX = 'INPROG';
const LOGIN_ID = 'e2e-inbound-progress';
const PASSWORD = '입고-진행-비밀번호';
const ROLE = 'E2E_INBOUND_PROGRESS';
const PERMISSIONS = ['P-01-01', 'W-01-01', 'W-01-10'];
const DAY = '2026-10-23';

const key = (): string => randomUUID();

interface Row {
  purchaseOrderLineId: number;
  inboundReceiptId: number;
  inboundReceiptLineId: number;
  lotId: number | null;
  lotNo: string | null;
  stageCode: string;
  nextActionCode: string | null;
  receivableQty: number | null;
  blockedReasons: { code: string; name: string }[];
  inspection: { statusCode: string; judgmentCode: string | null; judgedAt: string | null } | null;
  goodsReceipt: { goodsReceiptNo: string } | null;
  putaway: { statusCode: string; locationCode: string | null; locationName: string | null; locationAliasName: string | null } | null;
}

function responseValidator(path = '~1logistics~1purchase-orders~1{purchaseOrderId}~1inbound-progress'): ValidateFunction {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8')) as object;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const format of ['int64', 'int32', 'double', 'float']) ajv.addFormat(format, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({
    $ref: `https://omf-mes.invalid/contract#/paths/${path}/get/responses/200/content/application~1json/schema`,
  });
}

describe('입고 관리 허브 — 발주 하나의 LOT 진행 (e2e · 장부 P-110)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  const validate = responseValidator();
  const ids: Record<string, bigint> = {};
  let lineNo = 0;
  let lotSeq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await makeMasters();
    await makeUser();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⭐ 한 LOT 이 검사 → 입고 → 적치 단계를 차례로 바꾼다 — 응답이 계약 모양이다', async () => {
    const { lotId, lineId, requestId } = await registerLot('iqcItem', ids.orderLine, 10);
    expect(await rowOf(lotId)).toMatchObject({
      stageCode: 'INSPECTION_REQUESTED',
      nextActionCode: null,
      receivableQty: 10,
      inspection: { statusCode: 'REQUESTED', judgmentCode: null },
      goodsReceipt: null,
      putaway: null,
    });

    const resultId = await draft(requestId, 10);
    expect((await rowOf(lotId)).stageCode).toBe('INSPECTION_IN_PROGRESS');

    await confirm(resultId, 'ACCEPTED').expect(200);
    const accepted = await rowOf(lotId);
    // 피처 009(R-8) — 입고 가능 LOT 은 「적치 대기」(PDA 적치가 곧 입고다).
    expect(accepted).toMatchObject({ stageCode: 'PUTAWAY_PENDING', nextActionCode: 'PUTAWAY' });
    expect(accepted.inspection).toMatchObject({ statusCode: 'COMPLETED', judgmentCode: 'ACCEPTED' });
    expect(accepted.inspection?.judgedAt).not.toBeNull();

    await receive(lotId, lineId, 4).expect(201);
    const partly = await rowOf(lotId);
    expect(partly).toMatchObject({ stageCode: 'PUTAWAY_PENDING', receivableQty: 6 });
    expect(partly.goodsReceipt).not.toBeNull();

    await receive(lotId, lineId, 6).expect(201);
    expect(await rowOf(lotId)).toMatchObject({
      stageCode: 'PUTAWAY_PENDING',
      nextActionCode: 'PUTAWAY',
      receivableQty: 0,
      putaway: { statusCode: 'PENDING', locationCode: null },
    });

    await prisma.putaway_task.updateMany({
      where: { lot_id: BigInt(lotId) },
      data: { status_code: 'COMPLETED', actual_location_id: ids.location, completed_at: new Date(`${DAY}T06:00:00.000Z`) },
    });
    expect(await rowOf(lotId)).toMatchObject({
      stageCode: 'COMPLETED',
      nextActionCode: null,
      putaway: { statusCode: 'COMPLETED', locationCode: `${PREFIX}-LOC`, locationName: '입고진행위치', locationAliasName: null },
    });

    // omf-all-around#268 — 적치 위치에 별칭이 있으면 함께 싣는다(관리웹 「코드 · 별칭」).
    await prisma.location.update({ where: { location_id: ids.location }, data: { alias_name: 'A열 1번 랙' } });
    try {
      expect((await rowOf(lotId)).putaway).toMatchObject({ locationCode: `${PREFIX}-LOC`, locationAliasName: 'A열 1번 랙' });
    } finally {
      await prisma.location.update({ where: { location_id: ids.location }, data: { alias_name: null } });
    }
  });

  it('⭐ 세 id 가 입하 상세·발주 라인 목록과 같다 — 화면이 라인 아래에 묶고 입고 처리 창을 연다', async () => {
    const { lotId, lineId } = await registerLot('iqcItem', ids.orderLine, 5);
    const row = await rowOf(lotId);
    expect(row).toMatchObject({ inboundReceiptId: Number(ids.receipt), inboundReceiptLineId: lineId });

    const detail = await request(app.getHttpServer())
      .get(`/api/logistics/inbound-receipts/${String(ids.receipt)}`)
      .set('Cookie', cookie)
      .expect(200);
    const lines = detail.body.lines as { inboundReceiptLineId: number; lotId: number | null }[];
    expect(lines.find((line) => line.inboundReceiptLineId === row.inboundReceiptLineId)?.lotId).toBe(row.lotId);

    const orderLines = await request(app.getHttpServer())
      .get('/api/logistics/purchase-order-lines')
      .query({ purchaseOrderId: Number(ids.order), openOnly: 'false' })
      .set('Cookie', cookie)
      .expect(200);
    const orderLineIds = (orderLines.body.items as { purchaseOrderLineId: number }[]).map((line) => line.purchaseOrderLineId);
    expect(orderLineIds).toContain(row.purchaseOrderLineId);
  });

  it('⭐ 판정 보류면 INSPECTION_HELD 이고 열린 보류 사유가 공통코드 이름으로 실린다', async () => {
    const { lotId, requestId } = await registerLot('iqcItem', ids.orderLine, 3);
    await confirm(await draft(requestId, 3), 'HELD').expect(200);

    const name = await prisma.code_value.findFirstOrThrow({
      where: { code: 'INCOMING_INSPECTION_WAIT', code_group: { group_code: 'LOT_HOLD_REASON' } },
      select: { code_name: true },
    });
    expect(await rowOf(lotId)).toMatchObject({
      stageCode: 'INSPECTION_HELD',
      nextActionCode: null,
      blockedReasons: [{ code: 'INCOMING_INSPECTION_WAIT', name: name.code_name }],
      inspection: { judgmentCode: 'HELD' },
    });
  });

  it('⭐ D-7 무검사 품목 LOT 은 의뢰 없이 PUTAWAY_PENDING 이다', async () => {
    const { lotId } = await registerLot('plainItem', ids.plainLine, 7);
    expect(await rowOf(lotId)).toMatchObject({
      stageCode: 'PUTAWAY_PENDING',
      nextActionCode: 'PUTAWAY',
      inspection: null,
      blockedReasons: [],
    });
  });

  it('⭐ 선별 자식 LOT 도 한 줄이고 조상의 입하 라인·의뢰를 따른다', async () => {
    const parent = await registerLot('iqcItem', ids.orderLine, 8);
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(parent.lotId) } });
    const child = await prisma.lot.create({
      data: {
        lot_no: `${lot.lot_no}-S1`, item_id: lot.item_id, lot_type_code: lot.lot_type_code, plant_id: lot.plant_id,
        initial_qty: 2, uom_id: lot.uom_id, source_type_code: 'LOT_SPLIT', source_id: lot.lot_id,
        parent_lot_id: lot.lot_id, status_code: 'DEFECTIVE',
      },
    });

    const row = await rowOf(Number(child.lot_id));
    expect(row).toMatchObject({
      lotNo: `${lot.lot_no}-S1`,
      inboundReceiptLineId: parent.lineId,
      stageCode: 'PUTAWAY_PENDING',
      receivableQty: 2,
      inspection: { statusCode: 'REQUESTED' },
    });
    // 떼어 낸 만큼 부모의 입고 가능 수량이 준다(P-56).
    expect((await rowOf(parent.lotId)).receivableQty).toBe(6);
  });

  it('⭐ 다른 발주의 LOT 은 섞이지 않는다', async () => {
    const other = await registerLot('iqcItem', ids.otherLine, 4);

    expect((await progress(ids.order)).map((row) => row.lotId)).not.toContain(other.lotId);
    expect((await progress(ids.otherOrder)).map((row) => row.lotId)).toEqual([other.lotId]);
  });

  it('⭐ 몫을 다른 발주에도 배정한 LOT 은 두 발주 아래에 다 보인다 — 줄마다 그 발주의 라인을 가리킨다', async () => {
    // 받은 9 중 5 는 이 발주, 4 는 나중에 온 다른 발주에 배정했다(사용자 결정 2026-10-24).
    const shared = await registerLot('iqcItem', ids.orderLine, 9, 5);
    const chips = async () =>
      (await request(app.getHttpServer()).get('/api/logistics/purchase-orders:inbound-stage-counts').query({ q: PREFIX }).set('Cookie', cookie).expect(200))
        .body.counts as Record<string, number>;
    const before = await chips();
    await prisma.inbound_receipt_po_allocation.create({
      data: { inbound_receipt_line_id: BigInt(shared.lineId), purchase_order_line_id: ids.otherLine, allocated_qty: 4 },
    });

    const mine = (await progress(ids.order)).find((row) => row.lotId === shared.lotId);
    const theirs = (await progress(ids.otherOrder)).find((row) => row.lotId === shared.lotId);

    // receivedQty 는 LOT 전체, allocatedQty 는 그 발주의 몫(P-110 보강 · 사용자 결정 2026-10-27).
    expect(mine).toMatchObject({ purchaseOrderLineId: Number(ids.orderLine), receivedQty: 9, allocatedQty: 5 });
    expect(theirs).toMatchObject({ purchaseOrderLineId: Number(ids.otherLine), receivedQty: 9, allocatedQty: 4 });
    // 칩은 「할 일 몇 건」 — 두 발주에 걸쳐도 LOT 하나는 한 번이다.
    expect(await chips()).toEqual(before);
  });

  it('⭐ LOT 이 없는 입하 라인은 라벨 대기 한 줄이고, 라벨을 발행하면 그 줄이 LOT 줄로 바뀐다', async () => {
    const lineId = await inboundLine('iqcItem', ids.orderLine, 9);
    const linesOf = async () => (await progress(ids.order)).filter((row) => row.inboundReceiptLineId === lineId);
    expect(await linesOf()).toEqual([
      expect.objectContaining({
        lotId: null, lotNo: null, lotStatusCode: null, receivedQty: 9, receivableQty: null,
        stageCode: 'LABEL_PENDING', nextActionCode: 'ISSUE_LABEL', blockedReasons: [],
        inspection: null, goodsReceipt: null, putaway: null,
      }),
    ]);

    const { lotId } = await issueLabel('iqcItem', lineId, 9);
    expect(await linesOf()).toEqual([expect.objectContaining({ lotId, stageCode: 'INSPECTION_REQUESTED' })]);
  });

  it('⭐ 취소한 입하의 라벨 대기 라인은 CANCELLED 다', async () => {
    const receipt = await prisma.inbound_receipt.create({
      data: {
        inbound_receipt_no: `${PREFIX}-IR-C`, supplier_id: ids.supplier, plant_id: ids.plant,
        receipt_datetime: new Date(`${DAY}T01:00:00.000Z`), status_code: 'CANCELLED',
      },
    });
    const line = await prisma.inbound_receipt_line.create({
      data: {
        inbound_receipt_id: receipt.inbound_receipt_id, line_no: 1, item_id: ids.plainItem, purchase_order_line_id: ids.plainLine,
        received_qty: 3, uom_id: ids.uom, supplier_lot_label_attached: false, inspection_required: false, status_code: 'REGISTERED',
      },
    });
    await prisma.inbound_receipt_po_allocation.create({
      data: { inbound_receipt_line_id: line.inbound_receipt_line_id, purchase_order_line_id: ids.plainLine, allocated_qty: 3 },
    });
    const row = (await progress(ids.order)).find((item) => item.inboundReceiptLineId === Number(line.inbound_receipt_line_id));
    expect(row).toMatchObject({ lotId: null, stageCode: 'CANCELLED', nextActionCode: null });
  });

  it('⛔ 없는 발주는 404 다', async () => {
    await request(app.getHttpServer())
      .get('/api/logistics/purchase-orders/999999999/inbound-progress')
      .set('Cookie', cookie)
      .expect(404);
  });

  describe('단계 칩 — 목록의 묶음 수 · inboundStage · 건수 경로', () => {
    const Q = `${PREFIX}-S-`;
    const validateCounts = responseValidator('~1logistics~1purchase-orders:inbound-stage-counts');

    /** S-1: 검사 의뢰 1 · 입고 대기 1 · S-2: 판정 보류 1 · S-3: 입하 없음 · S-4: 라벨 대기 1. */
    beforeAll(async () => {
      const [s1, s2] = [await makeOrder('S-1', ['iqcItem', 'plainItem']), await makeOrder('S-2', ['iqcItem'])];
      await makeOrder('S-3', ['iqcItem']);
      await inboundLine('iqcItem', (await makeOrder('S-4', ['iqcItem']))[0], 2);
      await registerLot('iqcItem', s1[0], 2);
      await registerLot('plainItem', s1[1], 2);
      const held = await registerLot('iqcItem', s2[0], 2);
      await confirm(await draft(held.requestId, 2), 'HELD').expect(200);
    });

    it('⭐ 목록 줄마다 inboundStageCounts 가 그 발주 LOT 의 묶음 수다 — 입하가 없으면 {}', async () => {
      const response = await list({ q: Q }).expect(200);
      const counts = Object.fromEntries(
        (response.body.items as { purchaseOrderNo: string; inboundStageCounts: object }[]).map((item) => [item.purchaseOrderNo, item.inboundStageCounts]),
      );
      expect(counts).toEqual({
        // 피처 009 — 입고 가능 LOT 은 PUTAWAY 묶음이다(RECEIPT 묶음은 늘 0).
        [`${Q}1`]: { INSPECTION: 1, PUTAWAY: 1 }, [`${Q}2`]: { HELD: 1 }, [`${Q}3`]: {}, [`${Q}4`]: { LABEL: 1 },
      });
    });

    it('⭐ inboundStage 로 거르면 그 묶음 LOT 이 있는 발주만 오고 쪽·총계가 맞다', async () => {
      const numbers = async (query: Record<string, unknown>) => {
        const response = await list({ q: Q, ...query }).expect(200);
        return { nos: (response.body.items as { purchaseOrderNo: string }[]).map((item) => item.purchaseOrderNo), total: response.body.page.total as number };
      };
      expect(await numbers({ inboundStage: 'LABEL' })).toEqual({ nos: [`${Q}4`], total: 1 });
      expect(await numbers({ inboundStage: 'INSPECTION' })).toEqual({ nos: [`${Q}1`], total: 1 });
      expect(await numbers({ inboundStage: 'HELD', size: 1 })).toEqual({ nos: [`${Q}2`], total: 1 });
      expect(await numbers({ inboundStage: 'PUTAWAY' })).toEqual({ nos: [`${Q}1`], total: 1 });
      expect(await numbers({ inboundStage: 'RECEIPT' })).toEqual({ nos: [], total: 0 });
    });

    it('⭐ 건수 경로는 page·size·inboundStage 를 빼고 조건 전체를 센다 — 응답이 계약 모양이다', async () => {
      const response = await stageCounts({ q: Q, page: 1, size: 1, inboundStage: 'HELD' }).expect(200);
      expect(validateCounts(response.body)).toBe(true);
      expect(validateCounts.errors ?? []).toEqual([]);
      expect(response.body).toEqual({ counts: { LABEL: 1, INSPECTION: 1, HELD: 1, RECEIPT: 0, PUTAWAY: 1 } });
      // 계약 밖 조건도 목록처럼 형을 맞춘다 — 글자 'false' 를 참으로 읽으면 납기 없는 발주가 모두 빠진다.
      const unfiltered = await stageCounts({ q: Q, overdueOnly: 'false' }).expect(200);
      expect(unfiltered.body).toEqual(response.body);
    });

    it('⭐ sort — 쪽을 넘어도 순서가 맞다 · 진행은 가장 뒤처진 묶음 순, 묶음 없는 발주는 방향과 상관없이 맨 뒤(장부 P-116)', async () => {
      const nos = async (query: Record<string, unknown>) => {
        const response = await list({ q: Q, ...query }).expect(200);
        return { nos: (response.body.items as { purchaseOrderNo: string }[]).map((item) => item.purchaseOrderNo.slice(Q.length)), total: response.body.page.total as number };
      };
      // S-4 라벨 대기 · S-1 검사 · S-2 보류 · S-3 묶음 없음.
      expect(await nos({ sort: 'inboundStage,asc', size: 2 })).toEqual({ nos: ['4', '1'], total: 4 });
      expect(await nos({ sort: 'inboundStage,asc', size: 2, page: 2 })).toEqual({ nos: ['2', '3'], total: 4 });
      expect((await nos({ sort: 'inboundStage,desc' })).nos).toEqual(['2', '1', '4', '3']);
      // 묶음 수는 정렬과 상관없이 그대로 실린다.
      const rows = (await list({ q: Q, sort: 'inboundStage,asc' }).expect(200)).body.items as { inboundStageCounts: object }[];
      expect(rows[0].inboundStageCounts).toEqual({ LABEL: 1 });
      expect((await nos({ sort: 'purchaseOrderNo,asc', size: 3, page: 2 })).nos).toEqual(['4']);
      // 미입고 품목 수 — S-1 만 둘, 나머지 하나는 id 내림.
      expect((await nos({ sort: 'openLineCount,desc' })).nos).toEqual(['1', '4', '3', '2']);
      // 상태 — 모두 납기가 없어 정상이다 → id 내림.
      expect((await nos({ sort: 'overdue' })).nos).toEqual(['4', '3', '2', '1']);
      // 정렬이 inboundStage 필터와 함께 걸린다.
      expect(await nos({ sort: 'purchaseOrderNo,desc', inboundStage: 'LABEL' })).toEqual({ nos: ['4'], total: 1 });
    });

    it('⭐ 목록의 묶음 수는 발주 상세의 LOT 판정과 같다 — 끝난 발주만 {} 이고, 다 받았어도 남은 일이 있으면 센다', async () => {
      const q = `${PREFIX}-T-`;
      /** 전량 입고한 LOT — 적치 방식과 적치 지시만 다르다. */
      const received = async (no: string, mode: string | null, taskStatus: string | null) => {
        const [lineId] = await makeOrder(`T-${no}`, ['plainItem']);
        const { lotId } = await registerLot('plainItem', lineId, 8);
        const receipt = await prisma.goods_receipt.create({
          data: {
            goods_receipt_no: `${q}${no}`, receipt_type_code: 'MATERIAL', plant_id: ids.plant, warehouse_id: ids.warehouse,
            receipt_datetime: new Date(`${DAY}T05:00:00.000Z`), status_code: 'POSTED',
            goods_receipt_line: {
              create: {
                line_no: 1, item_id: ids.plainItem, lot_id: BigInt(lotId), receipt_qty: 8, uom_id: ids.uom, quality_status_code: 'NORMAL',
                inventory_status_code: 'AVAILABLE', destination_location_id: ids.location, putaway_mode_code: mode,
              },
            },
          },
          include: { goods_receipt_line: true },
        });
        if (taskStatus !== null) {
          await prisma.putaway_task.create({
            data: {
              putaway_task_no: `${q}${no}`, item_id: ids.plainItem, lot_id: BigInt(lotId), task_qty: 8, uom_id: ids.uom, from_location_id: ids.location,
              status_code: taskStatus, goods_receipt_line_id: receipt.goods_receipt_line[0].goods_receipt_line_id,
            },
          });
        }
        return { lotId, receiptId: receipt.goods_receipt_id };
      };
      await received('1', 'DESIGNATED', null);
      await received('2', 'TEMPORARY', null);
      await received('3', null, 'PENDING');
      await received('4', null, 'COMPLETED_TEMPORARY');
      await received('5', null, 'COMPLETED');
      const parent = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt((await received('6', 'DESIGNATED', null)).lotId) } });
      await prisma.lot.create({
        data: {
          lot_no: `${parent.lot_no}-S1`, item_id: parent.item_id, lot_type_code: parent.lot_type_code, plant_id: parent.plant_id, initial_qty: 2,
          uom_id: parent.uom_id, source_type_code: 'LOT_SPLIT', source_id: parent.lot_id, parent_lot_id: parent.lot_id, status_code: 'DEFECTIVE',
        },
      });
      // 입고를 취소하면 다시 받을 양이 생긴다.
      const cancelled = await received('7', 'DESIGNATED', null);
      await prisma.goods_receipt.update({ where: { goods_receipt_id: cancelled.receiptId }, data: { status_code: 'CANCELLED' } });
      // 최종 마감한 입하 LOT 이라도 창고에 안 넣은 LOT(반품 등)은 「적치」다.
      const { lotId: closedLot, lineId: closedLine } = await registerLot('plainItem', (await makeOrder('T-8', ['plainItem']))[0], 5);
      const inboundLot = await prisma.inbound_lot.create({
        data: {
          inbound_lot_no: `${q}8`, item_id: ids.plainItem, plant_id: ids.plant, supplier_id: ids.supplier, uom_id: ids.uom,
          status_code: 'FINALIZED', erp_send_mode_code: 'ON_FINALIZE', receiving_date: new Date(`${DAY}T00:00:00.000Z`),
          inbound_receipt_line_id: BigInt(closedLine), received_closed_at: new Date(`${DAY}T04:00:00.000Z`),
          finalized_at: new Date(`${DAY}T06:00:00.000Z`),
        },
      });
      await prisma.lot.update({ where: { lot_id: BigInt(closedLot) }, data: { inbound_lot_id: inboundLot.inbound_lot_id } });

      const items = (await list({ q, sort: 'purchaseOrderNo,asc', size: 50 }).expect(200)).body.items as { purchaseOrderId: number; inboundStageCounts: object }[];
      expect(items.map((item) => item.inboundStageCounts)).toEqual([
        {}, { PUTAWAY: 1 }, { PUTAWAY: 1 }, { PUTAWAY: 1 }, {}, { PUTAWAY: 1 }, { PUTAWAY: 1 }, { PUTAWAY: 1 },
      ]);
      for (const item of items) {
        const open = (await progress(BigInt(item.purchaseOrderId))).filter((row) => !['COMPLETED', 'CANCELLED'].includes(row.stageCode));
        expect(item.inboundStageCounts).toEqual(open.length === 0 ? {} : { PUTAWAY: open.length });
      }
      expect((await stageCounts({ q }).expect(200)).body.counts).toEqual({ LABEL: 0, INSPECTION: 0, HELD: 0, RECEIPT: 0, PUTAWAY: 6 });
      expect((await list({ q, inboundStage: 'PUTAWAY' }).expect(200)).body.page.total).toBe(6);
    });

    it('⛔ sort 가 열·방향 밖이면 400 sort INVALID 다', async () => {
      const response = await list({ q: Q, sort: 'orderDate,sideways' }).expect(400);
      expect(response.body.errors).toEqual([expect.objectContaining({ field: 'sort', code: 'INVALID' })]);
      await list({ q: Q, sort: 'nope' }).expect(400);
    });

    it('sort=supplierName — 대소문자·성조를 가리지 않는다: Samheung → SD → Sekwang → solum(장부 P-116)', async () => {
      const q = `${PREFIX}-N-`;
      for (const [index, name] of ['solum', 'SD Chemical Vina', 'Sekwang Việt Nam', 'Samheung'].entries()) {
        const supplier = await prisma.partner.create({ data: { partner_code: `${PREFIX}-N${index}`, partner_name: name } });
        await prisma.purchase_order.create({
          data: {
            purchase_order_no: `${q}${index}`, supplier_id: supplier.partner_id, business_unit_id: ids.unit, plant_id: ids.plant,
            order_date: new Date(`${DAY}T00:00:00.000Z`), status_code: 'CONFIRMED',
          },
        });
      }
      const names = async (sort: string) =>
        ((await list({ q, sort }).expect(200)).body.items as { supplierName: string }[]).map((item) => item.supplierName);
      expect(await names('supplierName,asc')).toEqual(['Samheung', 'SD Chemical Vina', 'Sekwang Việt Nam', 'solum']);
      expect(await names('supplierName,desc')).toEqual(['solum', 'Sekwang Việt Nam', 'SD Chemical Vina', 'Samheung']);
    });

    it('⛔ inboundStage 가 다섯 값 밖이면 400 이다 — 건수 경로도 목록과 같은 조건을 검사한다', async () => {
      await list({ q: Q, inboundStage: 'COMPLETED' }).expect(400);
      await stageCounts({ q: Q, expectedReceiptDateFrom: '2026-02-30' }).expect(400);
      await stageCounts({ q: Q, plantId: 'abc' }).expect(400);
    });

    function list(query: Record<string, unknown>): request.Test {
      return request(app.getHttpServer()).get('/api/logistics/purchase-orders').query(query).set('Cookie', cookie);
    }

    function stageCounts(query: Record<string, unknown>): request.Test {
      return request(app.getHttpServer())
        .get('/api/logistics/purchase-orders:inbound-stage-counts')
        .query(query)
        .set('Cookie', cookie);
    }

    async function makeOrder(no: string, items: string[]): Promise<bigint[]> {
      const order = await prisma.purchase_order.create({
        data: {
          purchase_order_no: `${PREFIX}-${no}`, supplier_id: ids.supplier, business_unit_id: ids.unit, plant_id: ids.plant,
          order_date: new Date(`${DAY}T00:00:00.000Z`), status_code: 'CONFIRMED',
        },
      });
      const lines: bigint[] = [];
      for (const [index, item] of items.entries()) {
        const line = await prisma.purchase_order_line.create({
          data: { purchase_order_id: order.purchase_order_id, line_no: index + 1, item_id: ids[item], ordered_qty: 1000, uom_id: ids.uom },
        });
        lines.push(line.purchase_order_line_id);
      }
      return lines;
    }
  });

  async function progress(orderId: bigint): Promise<Row[]> {
    const response = await request(app.getHttpServer())
      .get(`/api/logistics/purchase-orders/${String(orderId)}/inbound-progress`)
      .set('Cookie', cookie)
      .expect(200);
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return response.body.items as Row[];
  }

  async function rowOf(lotId: number): Promise<Row> {
    const row = (await progress(ids.order)).find((item) => item.lotId === lotId);
    if (row === undefined) throw new Error(`LOT ${lotId} 줄이 없다`);
    return row;
  }

  /** 입하 라인 — 등록 경로처럼 그 발주 라인에 `allocated`(기본 전량)를 배정한다. 허브는 배정으로 발주의 줄을 찾는다. */
  async function inboundLine(item: string, orderLineId: bigint, qty: number, allocated = qty): Promise<number> {
    lineNo += 1;
    const line = await prisma.inbound_receipt_line.create({
      data: {
        inbound_receipt_id: ids.receipt, line_no: lineNo, item_id: ids[item], purchase_order_line_id: orderLineId,
        received_qty: qty, uom_id: ids.uom, supplier_lot_label_attached: false,
        inspection_required: item === 'iqcItem', status_code: 'REGISTERED',
      },
    });
    await prisma.inbound_receipt_po_allocation.create({
      data: { inbound_receipt_line_id: line.inbound_receipt_line_id, purchase_order_line_id: orderLineId, allocated_qty: allocated },
    });
    return Number(line.inbound_receipt_line_id);
  }

  /** 입하 라인 + LOT 등록(실제 API) — 검사 대상 품목이면 의뢰가 함께 선다. */
  async function registerLot(item: string, orderLineId: bigint, qty: number, allocated = qty) {
    return issueLabel(item, await inboundLine(item, orderLineId, qty, allocated), qty);
  }

  /**
   * 옛 POP 「자재LOT 등록·라벨 발행」이 남긴 이전 데이터 모양 — 라인 수량 전체로 LOT 하나, 줄 `lot_id` 가 그 LOT.
   * 옛 등록 경로는 닫혔고(피처 005 FR-036) 새 흐름은 P/O 배정을 마감 때 스스로 정해 이 시험이 고른 발주 라인·몫을
   * 만들 수 없다 — 그래서 옛 경로가 쓰던 칸(`LotRegistryService.createWithin`)을 그대로 넣는다: 검사 대상이면
   * 검사 대기 LOT + 수입검사 대기 보류 + LOT 단위 IQC 의뢰, 아니면 정상 LOT. 생애는 기존 자재 LOT 처럼 NULL.
   */
  async function issueLabel(item: string, lineId: number, qty: number) {
    lotSeq += 1;
    const inspected = item === 'iqcItem';
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-L${lotSeq}`, item_id: ids[item], lot_type_code: 'MATERIAL', plant_id: ids.plant, initial_qty: qty,
        uom_id: ids.uom, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: BigInt(lineId),
        status_code: inspected ? 'INSPECTION_PENDING' : 'NORMAL', created_by: ids.user,
      },
    });
    let requestId = 0;
    if (inspected) {
      await prisma.lot_hold.create({
        data: {
          lot_id: lot.lot_id, reason_code: 'INCOMING_INSPECTION_WAIT', status_code: 'HELD', target_lot_status_code: 'INSPECTION_PENDING',
          held_by: ids.user, held_at: new Date(`${DAY}T02:00:00.000Z`), created_by: ids.user,
        },
      });
      const iqc = await prisma.inspection_request.create({
        data: {
          inspection_request_no: `${PREFIX}-IQC-${lotSeq}`, inspection_type_code: 'IQC', target_type_code: 'LOT', target_id: lot.lot_id,
          item_id: ids[item], lot_id: lot.lot_id, target_qty: qty, uom_id: ids.uom, status_code: 'REQUESTED',
          requested_at: new Date(`${DAY}T02:00:00.000Z`), created_by: ids.user,
        },
      });
      requestId = Number(iqc.inspection_request_id);
    }
    await prisma.inbound_receipt_line.update({ where: { inbound_receipt_line_id: BigInt(lineId) }, data: { lot_id: lot.lot_id } });
    return { lotId: Number(lot.lot_id), lineId, requestId };
  }

  async function draft(requestId: number, qty: number): Promise<number> {
    const response = await request(app.getHttpServer())
      .post('/api/quality/inspection-results')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .send({
        inspectionRequestId: requestId, inspectedQty: qty, acceptedQty: qty, rejectedQty: 0, heldQty: 0,
        uomId: Number(ids.uom), inspectedAt: `${DAY}T03:00:00.000Z`, statusCode: 'DRAFT',
      })
      .expect(201);
    return response.body.inspectionResultId as number;
  }

  function confirm(resultId: number, judgment: string): request.Test {
    return request(app.getHttpServer())
      .post(`/api/quality/inspection-results/${resultId}:confirm`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key())
      .set('If-Match', 'W/"1"')
      .send({ overallJudgmentCode: judgment });
  }

  function receive(lotId: number, lineId: number, qty: number): ReturnType<typeof legacyGoodsReceiptCall> {
    return legacyGoodsReceiptCall(app, cookie, {
        receiptTypeCode: 'MATERIAL', plantId: Number(ids.plant), warehouseId: Number(ids.warehouse),
        receiptDatetime: `${DAY}T05:00:00.000Z`, businessDate: DAY,
        lines: [{
          inboundReceiptLineId: lineId, itemId: Number(ids.iqcItem), lotId, receiptQty: qty, uomId: Number(ids.uom),
          qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(ids.location),
        }],
      });
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '입고진행법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '입고진행사업부' },
    });
    ids.unit = unit.business_unit_id;
    ids.plant = (await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-P`, plant_name: '입고진행공장', timezone_code: 'Asia/Ho_Chi_Minh' },
    })).plant_id;
    ids.uom = (await prisma.uom.findFirstOrThrow()).uom_id;
    for (const [name, inspection] of [['iqcItem', true], ['plainItem', false]] as const) {
      ids[name] = (await prisma.item.create({
        data: {
          item_code: `${PREFIX}-${name}`, item_name: `입고진행${name}`, item_type_code: 'RAW_MATERIAL', base_uom_id: ids.uom,
          lot_controlled: true, inspection_required: inspection,
        },
      })).item_id;
    }
    ids.warehouse = (await prisma.warehouse.create({
      data: {
        plant_id: ids.plant, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-WH`, warehouse_name: '입고진행창고',
        warehouse_type_code: 'RAW', management_level_code: 'LOCATION',
      },
    })).warehouse_id;
    ids.location = (await prisma.location.create({
      data: { warehouse_id: ids.warehouse, location_code: `${PREFIX}-LOC`, location_name: '입고진행위치', location_type_code: 'BIN' },
    })).location_id;
    ids.supplier = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-SUP`, partner_name: '입고진행공급사' } })).partner_id;
    for (const [order, lines] of [['order', [['orderLine', 'iqcItem'], ['plainLine', 'plainItem']]], ['otherOrder', [['otherLine', 'iqcItem']]]] as const) {
      ids[order] = (await prisma.purchase_order.create({
        data: {
          purchase_order_no: `${PREFIX}-${order}`, supplier_id: ids.supplier, business_unit_id: unit.business_unit_id,
          plant_id: ids.plant, order_date: new Date(`${DAY}T00:00:00.000Z`), status_code: 'CONFIRMED',
        },
      })).purchase_order_id;
      for (const [index, [line, item]] of lines.entries()) {
        ids[line] = (await prisma.purchase_order_line.create({
          data: { purchase_order_id: ids[order], line_no: index + 1, item_id: ids[item], ordered_qty: 1000, uom_id: ids.uom },
        })).purchase_order_line_id;
      }
    }
    ids.receipt = (await prisma.inbound_receipt.create({
      data: {
        inbound_receipt_no: `${PREFIX}-IR`, supplier_id: ids.supplier, plant_id: ids.plant,
        receipt_datetime: new Date(`${DAY}T01:00:00.000Z`), status_code: 'REGISTERED',
      },
    })).inbound_receipt_id;
  }

  async function makeUser(): Promise<void> {
    const user = await prisma.app_user.create({ data: { login_id: LOGIN_ID, user_name: '입고진행', status_code: 'EMPLOYED' } });
    ids.user = user.app_user_id;
    await prisma.user_credential.create({ data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) } });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '입고진행용' } });
    await prisma.role_permission.createMany({ data: PERMISSIONS.map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    // 관리웹 판정의 검사자는 계정에 연결된 작업자다(#104).
    await prisma.worker.create({
      data: {
        worker_no: `${PREFIX}-W1`, worker_name: '입고진행검사자', business_unit_id: ids.unit, plant_id: ids.plant,
        app_user_id: user.app_user_id, status_code: 'EMPLOYED',
      },
    });
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', key())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    cookie = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** ⛔ 원장은 트리거가 행 삭제를 막아 TRUNCATE 뿐이다 — 재고 스위트들과 같은 이유다. */
  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    await prisma.$executeRawUnsafe(`TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE`);
    for (const sql of [
      `DELETE FROM logistics.putaway_task WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_receipt_line WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM inventory.inventory_balance WHERE lot_id IN (${lots})`,
      `DELETE FROM quality.inspection_result WHERE inspection_request_id IN (SELECT inspection_request_id FROM quality.inspection_request WHERE lot_id IN (${lots}))`,
      `DELETE FROM quality.inspection_request WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_status_event WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_hold WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_relation WHERE source_lot_id IN (${lots}) OR target_lot_id IN (${lots})`,
      `UPDATE logistics.inbound_receipt_line SET lot_id = NULL WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot WHERE parent_lot_id IN (${lots})`,
      `DELETE FROM trace.lot WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.inbound_lot WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (SELECT inbound_receipt_id FROM logistics.inbound_receipt WHERE inbound_receipt_no LIKE '${PREFIX}%')`,
      `DELETE FROM logistics.inbound_receipt WHERE inbound_receipt_no LIKE '${PREFIX}%'`,
      `DELETE FROM logistics.purchase_order_line WHERE purchase_order_id IN (SELECT purchase_order_id FROM logistics.purchase_order WHERE purchase_order_no LIKE '${PREFIX}%')`,
      `DELETE FROM logistics.purchase_order WHERE purchase_order_no LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
    const user = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (user) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: user.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
