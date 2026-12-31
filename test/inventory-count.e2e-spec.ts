/**
 * I-15 재고 실사. 조회 3건과 생성 스냅샷을 같은 격리 스위트에서 검증한다.
 * ⛔ I-14 조정 라인이 실사 라인을 FK로 가리키므로 CASCADE TRUNCATE를 쓰지 않는다.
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

const LOGIN_ID = 'e2e-inventory-count';
const NOPERM_ID = 'e2e-inventory-count-no-permission';
const PASSWORD = '실사-조회-비밀번호';
const PREFIX = 'ICE2E';
const ROLE = 'E2E_INVENTORY_COUNT';
const WORKER_NO = `${PREFIX}-WORKER`;
const AT = new Date('2026-09-09T01:02:03.000Z');

function validator(operation: string, status = '200'): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8'),
  ) as object;
  const [method, path] = operation.split(' ');
  const pointer = `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/${status}/content/application~1json/schema`;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) {
    ajv.addFormat(format, true);
  }
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: `https://omf-mes.invalid/contract#${pointer}` });
}

describe('재고 실사 조회·생성 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cookie: string[];
  let noPermCookie: string[];
  let userId: bigint;
  let warehouseId: number;
  /** 열린 실사가 없는 창고 — 한 창고에 진행 중 실사는 하나라(#393) 개시 검사는 따로 쓴다. */
  let openWarehouseId: number;
  let negativeWarehouseId: number;
  let negativeLocationId: number;
  let legalEntityId: bigint;
  let businessUnitId: bigint;
  let plantId: bigint;
  let uomId: bigint;
  let location1Id: number;
  let location2Id: number;
  let itemId: number;
  let blindId: number;
  let completedId: number;
  let plannedId: number;
  let lockedId: number;
  let registeredAdjustedId: number;
  let zeroCloseId: number;
  let postedCloseId: number;
  let uncountedCloseId: number;
  let createdId: number;
  let negativeItemId: bigint;
  let negativeLotId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await cleanup();
    await makeUser();
    await makeCounts();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('목록은 계획일·PK 역순이고 필터 5축과 페이지를 적용한다', async () => {
    const all = await list('');
    expect(all.items.map((row) => row.inventoryCountId)).toEqual([
      blindId,
      completedId,
      plannedId,
      lockedId,
      registeredAdjustedId,
      zeroCloseId,
      postedCloseId,
      uncountedCloseId,
    ]);
    expect(all.page).toMatchObject({ page: 1, size: 50, total: 8 });

    expect((await list(`warehouseId=${warehouseId}`)).items).toHaveLength(8);
    expect((await list('plannedDateFrom=2026-09-09&plannedDateTo=2026-09-09')).items)
      .toEqual([expect.objectContaining({ inventoryCountId: completedId })]);
    expect((await list('countTypeCode=CYCLE')).items.map((row) => row.inventoryCountId))
      .toEqual([
        blindId,
        completedId,
        registeredAdjustedId,
        zeroCloseId,
        postedCloseId,
        uncountedCloseId,
      ]);
    expect((await list('statusCode=PLANNED')).items.map((row) => row.inventoryCountId))
      .toEqual([plannedId, lockedId]);
    expect((await list('inProgressOnly=true')).items.map((row) => row.inventoryCountId))
      .toEqual([
        blindId,
        registeredAdjustedId,
        zeroCloseId,
        postedCloseId,
        uncountedCloseId,
      ]);
    expect((await list('page=2&size=2')).items.map((row) => row.inventoryCountId))
      .toEqual([plannedId, lockedId]);
  });

  it('sort=plannedDate,asc 는 계획일·PK 오름차순이다(#393)', async () => {
    expect((await list('sort=plannedDate,asc')).items.map((row) => row.inventoryCountId)).toEqual([
      uncountedCloseId,
      postedCloseId,
      zeroCloseId,
      registeredAdjustedId,
      lockedId,
      plannedId,
      completedId,
      blindId,
    ]);
  });

  it('상세은 ETag와 전체 요약을 내리고 차단 사유 우선순위를 지킨다', async () => {
    const blind = await request(app.getHttpServer())
      .get(`/api/inventory/counts/${blindId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(blind.headers.etag).toBe('1');
    expect(blind.body.summary).toEqual({
      plannedCount: 2,
      countedCount: 1,
      uncountedCount: 1,
      varianceCount: 1,
      closable: false,
      closeBlockedReasonCode: 'COUNT_REMAINING',
    });
    const validate = validator('GET /inventory/counts/{inventoryCountId}');
    expect(validate(blind.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);

    const completed = await request(app.getHttpServer())
      .get(`/api/inventory/counts/${completedId}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(completed.body.summary.closeBlockedReasonCode).toBe('ALREADY_CLOSED');
  });

  it('라인은 안정 정렬·필터·표시 조인을 적용하고 블라인드 장부를 가린다', async () => {
    const all = await lines(blindId, '');
    expect(all.items.map((row) => row.lineNo)).toEqual([1, 2]);
    expect(all.items[0]).toMatchObject({
      locationId: location1Id,
      itemId,
      counted: false,
      countedQty: 0,
      varianceQty: 0,
      itemCode: `${PREFIX}-ITEM`,
      itemName: '실사 품목',
      itemNameKo: null,
      itemNameVi: 'Hàng kiểm kê',
      lotNo: `${PREFIX}-LOT`,
      locationCode: `${PREFIX}-L1`,
    });
    expect(all.items[0]).not.toHaveProperty('systemQty');
    expect(all.items[1]).toMatchObject({ counted: true, countedQty: 8, varianceQty: -2 });
    expect(all.items[1]).not.toHaveProperty('systemQty');

    expect((await lines(blindId, 'uncountedOnly=true')).items.map((row) => row.lineNo)).toEqual([1]);
    // 2번 줄의 차이(-2)는 센 뒤 반영된 전표(-2)가 다 담았다 — 더 조정할 차이가 없어 빠진다(omf-all-around#411 · #451).
    expect((await lines(blindId, 'varianceOnly=true')).items).toEqual([]);
    expect((await lines(blindId, 'uncountedOnly=true&varianceOnly=true')).items).toEqual([]);
    expect((await lines(blindId, `locationId=${location2Id}&itemId=${itemId}`)).items.map((row) => row.lineNo))
      .toEqual([2]);
    expect((await lines(blindId, 'page=2&size=1')).items.map((row) => row.lineNo)).toEqual([2]);
  });

  it('비블라인드 라인 응답은 계약 스키마를 만족하고 systemQty를 내린다', async () => {
    const response = await request(app.getHttpServer())
      .get(`/api/inventory/counts/${completedId}/lines`)
      .set('Cookie', cookie)
      .expect(200);
    expect(response.body.items[0].systemQty).toBe(5);
    const validate = validator('GET /inventory/counts/{inventoryCountId}/lines');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
  });

  it('withCurrentQty 는 센 줄에도 지금 재고를 준다 — 이동 중은 빼고, 블라인드에는 주지 않는다', async () => {
    const { inventory_balance_id: _id, available_qty: _available, ...axes } = await prisma.inventory_balance.findFirstOrThrow({ where: { location_id: BigInt(location1Id), inventory_status_code: 'AVAILABLE' } });
    const moving = await prisma.inventory_balance.create({ data: { ...axes, inventory_status_code: 'IN_TRANSIT', on_hand_qty: 7 } });
    try {
      const shown = await lines(completedId, 'withCurrentQty=true');
      // 셀 때 장부 5 · 지금은 가용 6 + 차단 4.
      expect(shown.items.map((row) => [row.counted, row.systemQty, row.currentQty])).toEqual([[true, 5, 10]]);
      const validate = validator('GET /inventory/counts/{inventoryCountId}/lines');
      expect(validate(shown)).toBe(true);
      expect((await lines(completedId, '')).items[0]).not.toHaveProperty('currentQty');
      for (const row of (await lines(blindId, 'withCurrentQty=true')).items) expect(row).not.toHaveProperty('currentQty');
    } finally {
      await prisma.inventory_balance.delete({ where: { inventory_balance_id: moving.inventory_balance_id } });
    }
  });

  it('없는 상세·라인은 404이고 조회는 화면 권한을 따로 요구하지 않는다', async () => {
    await request(app.getHttpServer())
      .get('/api/inventory/counts/999999999')
      .set('Cookie', cookie)
      .expect(404);
    await request(app.getHttpServer())
      .get('/api/inventory/counts/999999999/lines')
      .set('Cookie', cookie)
      .expect(404);
    await request(app.getHttpServer()).get('/api/inventory/counts').set('Cookie', cookie).expect(200);
  });

  it('생성은 현재 잔액을 네 축으로 합쳐 0은 빼고 원장을 쓰지 않는다', async () => {
    const transactionCount = await prisma.inventory_transaction.count();
    const key = randomUUID();
    const body = {
      countTypeCode: 'CYCLE',
      warehouseId: openWarehouseId,
      plannedDate: '2026-09-10',
      blindCount: false,
    };
    const first = await request(app.getHttpServer())
      .post('/api/inventory/counts')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);
    createdId = first.body.inventoryCount.inventoryCountId;
    expect(first.headers.etag).toBe('1');
    expect(first.body).toMatchObject({
      inventoryCount: {
        inventoryCountNo: expect.stringMatching(/^IC-20260910-/),
        countTypeCode: 'CYCLE',
        warehouseId: openWarehouseId,
        plannedDate: '2026-09-10',
        blindCount: false,
        statusCode: 'IN_PROGRESS',
      },
      summary: {
        plannedCount: 1,
        countedCount: 0,
        uncountedCount: 1,
        varianceCount: 0,
        closable: false,
        closeBlockedReasonCode: 'COUNT_REMAINING',
      },
    });
    const validate = validator('POST /inventory/counts', '201');
    expect(validate(first.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);

    const replay = await request(app.getHttpServer())
      .post('/api/inventory/counts')
      .set('Cookie', cookie)
      .set('Idempotency-Key', key)
      .send(body)
      .expect(201);
    expect(replay.body).toEqual(first.body);
    expect(replay.headers.etag).toBe('1');
    expect(
      await prisma.inventory_count.count({ where: { created_by: userId } }),
    ).toBe(1);

    const createdLines = await request(app.getHttpServer())
      .get(`/api/inventory/counts/${createdId}/lines`)
      .set('Cookie', cookie)
      .expect(200);
    expect(createdLines.body.items).toHaveLength(1);
    expect(createdLines.body.items.map((line: { systemQty: number }) => line.systemQty)).toEqual([
      10,
    ]);
    expect(await prisma.inventory_transaction.count()).toBe(transactionCount);
  });

  it('음수 장부는 0으로 자르거나 누락하지 않고 질의 276 회신 전까지 생성 전체를 막는다', async () => {
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: legalEntityId,
        business_unit_id: businessUnitId,
        plant_id: plantId,
        warehouse_id: negativeWarehouseId,
        location_id: negativeLocationId,
        item_id: negativeItemId,
        lot_id: negativeLotId,
        quality_status_code: 'NORMAL',
        inventory_status_code: 'AVAILABLE',
        ownership_type_code: 'OWNED',
        on_hand_qty: -3,
        uom_id: uomId,
      },
    });
    const response = await request(app.getHttpServer())
      .post('/api/inventory/counts')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ countTypeCode: 'CYCLE', warehouseId: negativeWarehouseId, plannedDate: '2026-09-10' })
      .expect(400);
    expect(response.body.errors).toEqual([
      expect.objectContaining({ field: 'warehouseId', code: 'INVALID' }),
    ]);
    expect(await prisma.inventory_count.count({ where: { created_by: userId } })).toBe(1);
  });

  it('진행 중인 실사가 있는 창고는 새 실사를 열지 않는다(#393)', async () => {
    for (const target of [warehouseId, openWarehouseId]) {
      const response = await request(app.getHttpServer())
        .post('/api/inventory/counts')
        .set('Cookie', cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ countTypeCode: 'CYCLE', warehouseId: target, plannedDate: '2026-09-11' })
        .expect(400);
      expect(response.body.errors).toEqual([
        expect.objectContaining({
          field: 'warehouseId',
          code: 'STATE_LOCKED',
          message: expect.stringContaining('진행 중인 실사가 있는 창고입니다.'),
        }),
      ]);
    }
    expect(await prisma.inventory_count.count({ where: { created_by: userId } })).toBe(1);
  });

  it('생성은 권한·코드·창고 계약을 각각 거부한다', async () => {
    await request(app.getHttpServer())
      .post('/api/inventory/counts')
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', randomUUID())
      .send({ countTypeCode: 'CYCLE', warehouseId, plannedDate: '2026-09-10' })
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/inventory/counts')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ countTypeCode: 'NOT_A_TYPE', warehouseId, plannedDate: '2026-09-10' })
      .expect(400);
    await request(app.getHttpServer())
      .post('/api/inventory/counts')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ countTypeCode: 'CYCLE', warehouseId: 999999999, plannedDate: '2026-09-10' })
      .expect(400);
  });

  it('위치 입력은 선택 If-Match 없이 장부를 지금 재고로 읽고 멱등 재생한다', async () => {
    const transactionCount = await prisma.inventory_transaction.count();
    const key = randomUUID();
    const input = {
      locationId: location1Id,
      businessDate: '2026-09-09',
      occurredAt: '2026-09-09T10:11:12.000Z',
      lines: [
        {
          inventoryCountLineId: Number(
            (
              await prisma.inventory_count_line.findFirstOrThrow({
                where: { inventory_count_id: blindId, location_id: location1Id },
              })
            ).inventory_count_line_id,
          ),
          locationId: location1Id,
          itemId,
          lotId: Number(
            (
              await prisma.lot.findFirstOrThrow({ where: { lot_no: `${PREFIX}-LOT` } })
            ).lot_id,
          ),
          countedQty: 100,
          uomId: Number(uomId),
          countedAt: '2026-09-09T10:10:00.000Z',
        },
      ],
    };
    const first = await putLines(blindId, input, key).expect(200);
    expect(first.body.items).toEqual([
      expect.objectContaining({
        locationId: location1Id,
        countedQty: 100,
        // 장부는 개시 때 값(100)이 아니라 저장 순간 재고(10)로 다시 읽는다(#411).
        varianceQty: 90,
        countedBy: Number(userId),
        counted: true,
      }),
    ]);
    expect(first.body.items[0]).not.toHaveProperty('systemQty');
    expect(first.body.page).toEqual({ page: 1, size: 50, total: 1 });
    const stored = await prisma.inventory_count_line.findFirstOrThrow({
      where: { inventory_count_id: blindId, location_id: location1Id },
    });
    expect(stored.system_qty.toNumber()).toBe(10);
    expect(stored.counted).toBe(true);
    expect((await prisma.inventory_count.findUniqueOrThrow({ where: { inventory_count_id: blindId } })).version_no)
      .toBe(2);

    const replay = await putLines(blindId, input, key).expect(200);
    expect(replay.body).toEqual(first.body);
    expect((await prisma.inventory_count.findUniqueOrThrow({ where: { inventory_count_id: blindId } })).version_no)
      .toBe(2);
    expect(await prisma.inventory_transaction.count()).toBe(transactionCount);
  });

  it('위치 입력은 낡은 If-Match와 같은 멱등 키의 다른 본문을 409로 가른다', async () => {
    const body = {
      locationId: location1Id,
      businessDate: '2026-09-09',
      occurredAt: '2026-09-09T10:12:00.000Z',
      lines: [],
    };
    await putLines(blindId, body, randomUUID(), '1').expect(409);

    const key = randomUUID();
    await putLines(blindId, body, key).expect(200);
    await putLines(blindId, { ...body, occurredAt: '2026-09-09T10:13:00.000Z' }, key).expect(409);
  });

  it('빈 배열은 해당 위치만 미실사로 되돌리고 다른 위치는 보존한다', async () => {
    const location1 = await prisma.inventory_count_line.findFirstOrThrow({
      where: { inventory_count_id: blindId, location_id: location1Id },
    });
    const location2 = await prisma.inventory_count_line.findFirstOrThrow({
      where: { inventory_count_id: blindId, location_id: location2Id },
    });
    expect(location1.counted).toBe(false);
    expect(location1.counted_qty.toNumber()).toBe(0);
    expect(location1.counted_by).toBeNull();
    expect(location2.counted).toBe(true);
    expect(location2.counted_qty.toNumber()).toBe(8);
  });

  it.each([
    ['WAITING', 'PRODUCT', 'LOT_WAITING'],
    ['VOIDED', 'PRODUCT', 'LOT_VOIDED'],
    [null, 'PRODUCT', 'ITEM_TYPE_NOT_ALLOWED'],
    [null, 'MATERIAL', 'LOT_NO_STOCK'],
    [null, 'MATERIAL', 'LOT_IN_OTHER_WAREHOUSE'],
  ] as const)('계획 밖 LOT을 %s · %s 조건에서 %s로 거절한다', async (lifecycle, type, code) => {
    const other = code === 'LOT_IN_OTHER_WAREHOUSE';
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: negativeLotId } });
    const where = { warehouse_id: BigInt(warehouseId) };
    const countedAt = '2026-09-09T10:14:00.000Z';
    try {
      await prisma.lot.update({ where: { lot_id: negativeLotId }, data: { lifecycle_status_code: lifecycle } });
      await prisma.warehouse.update({ where, data: { warehouse_type_code: type } });
      const response = await putLines(plannedId, {
        locationId: location2Id, businessDate: '2026-09-09', occurredAt: countedAt,
        lines: [{
          locationId: location2Id, itemId: other ? itemId : Number(negativeItemId),
          lotId: other ? Number((await prisma.lot.findFirstOrThrow({ where: { lot_no: `${PREFIX}-LOT` } })).lot_id)
            : Number(negativeLotId),
          countedQty: 0, uomId: Number(uomId), countedAt,
        }],
      }, randomUUID()).expect(400);
      expect(response.body.errors).toEqual([expect.objectContaining({ field: 'lines.0.lotId', code })]);
      if (other) expect(response.body.otherWarehouseIds).toEqual([openWarehouseId]);
      else expect(response.body).not.toHaveProperty('otherWarehouseIds');
    } finally {
      await prisma.warehouse.update({ where, data: { warehouse_type_code: 'RAW' } });
      await prisma.lot.update({ where: { lot_id: negativeLotId }, data: { lifecycle_status_code: lot.lifecycle_status_code } });
    }
  });

  it('같은 창고 다른 위치에만 재고가 있는 LOT을 추가하고 작업자와 장부 0을 보존한다', async () => {
    await prisma.inventory_balance.create({ data: {
      legal_entity_id: legalEntityId, business_unit_id: businessUnitId, plant_id: plantId,
      warehouse_id: warehouseId, location_id: location1Id, item_id: negativeItemId, lot_id: negativeLotId,
      quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED',
      on_hand_qty: 1, uom_id: uomId,
    } });
    const response = await putLines(
      plannedId,
      {
        locationId: location2Id,
        businessDate: '2026-09-09',
        occurredAt: '2026-09-09T10:14:00.000Z',
        lines: [
          {
            locationId: location2Id,
            itemId: Number(negativeItemId),
            lotId: Number(negativeLotId),
            countedQty: 0,
            uomId: Number(uomId),
            countedAt: '2026-09-09T10:14:00.000Z',
          },
        ],
      },
      randomUUID(),
      undefined,
      WORKER_NO,
    ).expect(200);
    expect(response.body.items).toEqual([
      expect.objectContaining({ systemQty: 0, countedQty: 0, countedBy: null, counted: true }),
    ]);
    const validate = validator('PUT /inventory/counts/{inventoryCountId}/lines');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    expect(
      (await prisma.inventory_count.findUniqueOrThrow({ where: { inventory_count_id: plannedId } }))
        .status_code,
    ).toBe('IN_PROGRESS');
  });

  it('위치 입력은 권한·상태·위치·차이 사유를 쓰기 전에 거부한다', async () => {
    const base = {
      locationId: location1Id,
      businessDate: '2026-09-09',
      occurredAt: '2026-09-09T10:15:00.000Z',
      lines: [],
    };
    await request(app.getHttpServer())
      .put(`/api/inventory/counts/${blindId}/lines`)
      .set('Cookie', noPermCookie)
      .set('Idempotency-Key', randomUUID())
      .send(base)
      .expect(403);
    await putLines(completedId, base, randomUUID()).expect(400);
    await putLines(
      blindId,
      { ...base, locationId: 999999999 },
      randomUUID(),
    ).expect(400);

    const existing = await prisma.inventory_count_line.findFirstOrThrow({
      where: { inventory_count_id: zeroCloseId, location_id: location1Id },
    });
    const missingReason = await putLines(
      zeroCloseId,
      { ...base, lines: [savedLine(existing, 9)] },
      randomUUID(),
    ).expect(400);
    expect(missingReason.body.errors).toEqual([
      expect.objectContaining({ field: 'lines.0.varianceReasonCode', code: 'REQUIRED' }),
    ]);
  });

  it('다른 창고에도 재고가 있는 기존 블라인드 줄은 차이 사유 없이 수량을 수정한다', async () => {
    const base = {
      locationId: location1Id,
      businessDate: '2026-09-09',
      occurredAt: '2026-09-09T10:16:00.000Z',
    };
    const existing = await prisma.inventory_count_line.findFirstOrThrow({
      where: { inventory_count_id: blindId, location_id: location1Id },
    });
    await putLines(blindId, { ...base, lines: [savedLine(existing, 100)] }, randomUUID()).expect(200);
    const resaved = await putLines(
      blindId,
      { ...base, occurredAt: '2026-09-09T10:17:00.000Z', lines: [savedLine(existing, 90)] },
      randomUUID(),
    ).expect(200);
    expect(resaved.body.items).toEqual([
      expect.objectContaining({ countedQty: 90, varianceQty: 80, varianceReasonCode: null, counted: true }),
    ]);
    expect(resaved.body.items[0]).not.toHaveProperty('systemQty');
  });

  it('결재 중인 차이 조정이 걸린 줄은 수량을 바꾸면 400 STATE_LOCKED 이고 같은 수량 재전송은 통과한다(#393 · #451)', async () => {
    const base = {
      locationId: location1Id,
      businessDate: '2026-09-09',
      occurredAt: '2026-09-09T10:18:00.000Z',
    };
    const adjusted = await prisma.inventory_count_line.findFirstOrThrow({
      where: { inventory_count_id: registeredAdjustedId, location_id: location1Id },
    });
    const refused = await putLines(
      registeredAdjustedId,
      { ...base, lines: [{ ...savedLine(adjusted, 9), varianceReasonCode: 'COUNT_ERROR' }] },
      randomUUID(),
    ).expect(400);
    expect(refused.body.errors).toEqual([
      expect.objectContaining({
        field: 'lines.0.countedQty',
        code: 'STATE_LOCKED',
        message: expect.stringContaining(`${PREFIX}-ITEM · ${PREFIX}-LOT`),
      }),
    ]);
    // 같은 수량 · 사유 생략 · 새 계수 시각 — 저장된 사유를 유지한 것으로 보고 그 줄은 쓰지 않는다.
    await putLines(
      registeredAdjustedId,
      { ...base, lines: [{ ...savedLine(adjusted, 8), countedAt: '2026-09-09T10:18:00.000Z' }] },
      randomUUID(),
    ).expect(200);
    const after = await prisma.inventory_count_line.findUniqueOrThrow({
      where: { inventory_count_line_id: adjusted.inventory_count_line_id },
    });
    expect(after.counted_qty.toNumber()).toBe(8);
    expect(after.variance_reason_code).toBe('COUNT_ERROR');
    expect(after.counted_at).toEqual(AT);
  });

  it('단위 소수 자릿수를 넘는 수량은 400 RANGE 다(#393)', async () => {
    const whole = await prisma.uom.findFirstOrThrow({ where: { decimal_scale: 0 } });
    const lotId = Number((await prisma.lot.findFirstOrThrow({ where: { lot_no: `${PREFIX}-LOT` } })).lot_id);
    const response = await putLines(
      zeroCloseId,
      {
        locationId: location2Id,
        businessDate: '2026-09-09',
        occurredAt: '2026-09-09T10:19:00.000Z',
        lines: [{
          locationId: location2Id,
          itemId,
          lotId,
          countedQty: 200.5,
          uomId: Number(whole.uom_id),
          varianceReasonCode: 'COUNT_ERROR',
          countedAt: '2026-09-09T10:19:00.000Z',
        }],
      },
      randomUUID(),
    ).expect(400);
    expect(response.body.errors).toEqual([
      expect.objectContaining({
        field: 'lines.0.countedQty',
        code: 'RANGE',
        message: `이 품목 단위(${whole.uom_code})는 소수 0자리까지 입력할 수 있습니다.`,
      }),
    ]);
    expect(await prisma.inventory_count_line.count({ where: { inventory_count_id: zeroCloseId } })).toBe(1);
  });

  it('마감은 차이 없음과 POSTED 조정을 허용하고 멱등 재생하며 원장을 쓰지 않는다', async () => {
    const transactionCount = await prisma.inventory_transaction.count();
    const zeroVersion = (
      await prisma.inventory_count.findUniqueOrThrow({ where: { inventory_count_id: zeroCloseId } })
    ).version_no;
    const zeroKey = randomUUID();
    const zero = await close(zeroCloseId, zeroKey, String(zeroVersion)).expect(200);
    expect(zero.body).toMatchObject({
      inventoryCount: { inventoryCountId: zeroCloseId, statusCode: 'COMPLETED' },
      summary: { closable: false, closeBlockedReasonCode: 'ALREADY_CLOSED' },
    });
    const validate = validator('POST /inventory/counts/{inventoryCountId}:close');
    expect(validate(zero.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);

    const replay = await close(zeroCloseId, zeroKey, String(zeroVersion)).expect(200);
    expect(replay.body).toEqual(zero.body);
    expect(
      (await prisma.inventory_count.findUniqueOrThrow({ where: { inventory_count_id: zeroCloseId } }))
        .version_no,
    ).toBe(zeroVersion + 1);
    await close(zeroCloseId, zeroKey, String(zeroVersion), cookie, '2026-09-10').expect(409);

    const postedVersion = (
      await prisma.inventory_count.findUniqueOrThrow({ where: { inventory_count_id: postedCloseId } })
    ).version_no;
    const posted = await close(postedCloseId, randomUUID(), String(postedVersion)).expect(200);
    expect(posted.body.inventoryCount.statusCode).toBe('COMPLETED');
    expect(await prisma.inventory_transaction.count()).toBe(transactionCount);
  });

  it('마감은 상태·미실사·REGISTERED 조정을 공용 우선순위 코드로 차단한다', async () => {
    const cases = [
      [completedId, 'ALREADY_CLOSED'],
      [lockedId, 'STATE_LOCKED'],
      [uncountedCloseId, 'COUNT_REMAINING'],
      [registeredAdjustedId, 'VARIANCE_UNADJUSTED'],
    ] as const;

    for (const [id, code] of cases) {
      const version = (
        await prisma.inventory_count.findUniqueOrThrow({ where: { inventory_count_id: id } })
      ).version_no;
      const response = await close(id, randomUUID(), String(version)).expect(400);
      expect(response.body.errors).toEqual([
        expect.objectContaining({ field: 'inventoryCountId', code }),
      ]);
    }
  });

  it('마감은 권한·필수 If-Match·낡은 버전을 각각 거부한다', async () => {
    await close(uncountedCloseId, randomUUID(), '1', noPermCookie).expect(403);
    await request(app.getHttpServer())
      .post(`/api/inventory/counts/${uncountedCloseId}:close`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ businessDate: '2026-09-09' })
      .expect(400);
    await close(uncountedCloseId, randomUUID(), '999').expect(409);
  });

  async function list(query: string): Promise<{
    items: { inventoryCountId: number }[];
    page: { page: number; size: number; total: number };
  }> {
    const response = await request(app.getHttpServer())
      .get(`/api/inventory/counts?${query}`)
      .set('Cookie', cookie)
      .expect(200);
    const validate = validator('GET /inventory/counts');
    expect(validate(response.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    return response.body;
  }

  async function lines(id: number, query: string): Promise<{
    items: Record<string, unknown>[];
    page: { page: number; size: number; total: number };
  }> {
    const response = await request(app.getHttpServer())
      .get(`/api/inventory/counts/${id}/lines?${query}`)
      .set('Cookie', cookie)
      .expect(200);
    return response.body;
  }

  function savedLine(
    line: { inventory_count_line_id: bigint; location_id: bigint; lot_id: bigint | null },
    countedQty: number,
  ): Record<string, unknown> {
    return {
      inventoryCountLineId: Number(line.inventory_count_line_id),
      locationId: Number(line.location_id),
      itemId,
      lotId: line.lot_id === null ? null : Number(line.lot_id),
      countedQty,
      uomId: Number(uomId),
      countedAt: '2026-09-09T10:15:00.000Z',
    };
  }

  function putLines(
    id: number,
    body: Record<string, unknown>,
    key: string,
    version?: string,
    workerNo?: string,
  ): request.Test {
    let operation = request(app.getHttpServer())
      .put(`/api/inventory/counts/${id}/lines`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', key);
    if (version !== undefined) operation = operation.set('If-Match', version);
    if (workerNo !== undefined) operation = operation.set('X-Worker-No', workerNo);
    return operation.send(body);
  }

  function close(
    id: number,
    key: string,
    version: string,
    requestCookie = cookie,
    businessDate = '2026-09-09',
  ): request.Test {
    return request(app.getHttpServer())
      .post(`/api/inventory/counts/${id}:close`)
      .set('Cookie', requestCookie)
      .set('Idempotency-Key', key)
      .set('If-Match', version)
      .send({ businessDate });
  }

  async function makeUser(): Promise<void> {
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '실사 조회자', status_code: 'EMPLOYED' },
    });
    userId = user.app_user_id;
    await prisma.user_credential.create({
      data: { app_user_id: userId, password_hash: await hashPassword(PASSWORD) },
    });
    const role = await prisma.role.create({
      data: { role_code: ROLE, role_name: '재고 실사 E2E' },
    });
    await prisma.role_permission.createMany({
      data: ['W-01-07', 'M-01-11'].map((permission_code) => ({
        role_id: role.role_id,
        permission_code,
      })),
    });
    await prisma.user_role.create({ data: { app_user_id: userId, role_id: role.role_id } });
    const noPerm = await prisma.app_user.create({
      data: { login_id: NOPERM_ID, user_name: '실사 권한 없음', status_code: 'EMPLOYED' },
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

  async function makeCounts(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: {
        legal_entity_code: `${PREFIX}-LE`,
        legal_entity_name: '실사 법인',
        country_code: 'VN',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    legalEntityId = entity.legal_entity_id;
    const unit = await prisma.business_unit.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        business_unit_code: `${PREFIX}-BU`,
        business_unit_name: '실사 사업부',
      },
    });
    businessUnitId = unit.business_unit_id;
    const plant = await prisma.plant.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        plant_code: `${PREFIX}-P`,
        plant_name: '실사 공장',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    plantId = plant.plant_id;
    const warehouse = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WH`,
        warehouse_name: '실사 창고',
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
      },
    });
    warehouseId = Number(warehouse.warehouse_id);
    const location1 = await prisma.location.create({
      data: {
        warehouse_id: warehouse.warehouse_id,
        location_code: `${PREFIX}-L1`,
        location_name: '실사 위치 1',
        location_type_code: 'BIN',
      },
    });
    const location2 = await prisma.location.create({
      data: {
        warehouse_id: warehouse.warehouse_id,
        location_code: `${PREFIX}-L2`,
        location_name: '실사 위치 2',
        location_type_code: 'BIN',
      },
    });
    location1Id = Number(location1.location_id);
    location2Id = Number(location2.location_id);
    const openWarehouse = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WH-OPEN`,
        warehouse_name: '실사 개시 창고',
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
      },
    });
    openWarehouseId = Number(openWarehouse.warehouse_id);
    const [openLocation, openZeroLocation] = await Promise.all(['L3', 'L4'].map((code) =>
      prisma.location.create({
        data: {
          warehouse_id: openWarehouse.warehouse_id,
          location_code: `${PREFIX}-${code}`,
          location_name: `실사 개시 위치 ${code}`,
          location_type_code: 'BIN',
        },
      })));
    const negativeWarehouse = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id,
        business_unit_id: unit.business_unit_id,
        warehouse_code: `${PREFIX}-WH-NEG`,
        warehouse_name: '음수 장부 창고',
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
      },
    });
    negativeWarehouseId = Number(negativeWarehouse.warehouse_id);
    negativeLocationId = Number((await prisma.location.create({
      data: {
        warehouse_id: negativeWarehouse.warehouse_id,
        location_code: `${PREFIX}-L5`,
        location_name: '음수 장부 위치',
        location_type_code: 'BIN',
      },
    })).location_id);
    const uom = await prisma.uom.findFirstOrThrow();
    uomId = uom.uom_id;
    const item = await prisma.item.create({
      data: {
        item_code: `${PREFIX}-ITEM`,
        item_name: '실사 품목',
        name_vi: 'Hàng kiểm kê',
        item_type_code: 'RAW_MATERIAL',
        base_uom_id: uom.uom_id,
        lot_controlled: true,
        negative_stock_allowed: false,
      },
    });
    itemId = Number(item.item_id);
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-LOT`,
        item_id: item.item_id,
        lot_type_code: 'MATERIAL',
        plant_id: plant.plant_id,
        initial_qty: 100,
        uom_id: uom.uom_id,
        source_type_code: 'INBOUND_RECEIPT_LINE',
        source_id: 1,
        status_code: 'AVAILABLE',
      },
    });
    const negativeItem = await prisma.item.create({
      data: {
        item_code: `${PREFIX}-NEG-ITEM`,
        item_name: '음수 재고 허용 품목',
        item_type_code: 'RAW_MATERIAL',
        base_uom_id: uom.uom_id,
        lot_controlled: true,
        negative_stock_allowed: true,
      },
    });
    negativeItemId = negativeItem.item_id;
    const negativeLot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-NEG-LOT`,
        item_id: negativeItem.item_id,
        lot_type_code: 'MATERIAL',
        plant_id: plant.plant_id,
        initial_qty: 1,
        uom_id: uom.uom_id,
        source_type_code: 'INBOUND_RECEIPT_LINE',
        source_id: 2,
        status_code: 'AVAILABLE',
      },
    });
    negativeLotId = negativeLot.lot_id;
    await prisma.worker.create({
      data: {
        worker_no: WORKER_NO,
        worker_name: '계정 없는 실사 작업자',
        business_unit_id: unit.business_unit_id,
        plant_id: plant.plant_id,
        status_code: 'EMPLOYED',
      },
    });
    await prisma.inventory_balance.createMany({
      data: [
        {
          legal_entity_id: entity.legal_entity_id,
          business_unit_id: unit.business_unit_id,
          plant_id: plant.plant_id,
          warehouse_id: warehouse.warehouse_id,
          location_id: location1.location_id,
          item_id: item.item_id,
          lot_id: lot.lot_id,
          quality_status_code: 'NORMAL',
          inventory_status_code: 'AVAILABLE',
          ownership_type_code: 'OWNED',
          on_hand_qty: 6,
          uom_id: uom.uom_id,
        },
        {
          legal_entity_id: entity.legal_entity_id,
          business_unit_id: unit.business_unit_id,
          plant_id: plant.plant_id,
          warehouse_id: warehouse.warehouse_id,
          location_id: location1.location_id,
          item_id: item.item_id,
          lot_id: lot.lot_id,
          quality_status_code: 'NORMAL',
          inventory_status_code: 'BLOCKED',
          ownership_type_code: 'OWNED',
          on_hand_qty: 4,
          uom_id: uom.uom_id,
        },
        {
          legal_entity_id: entity.legal_entity_id,
          business_unit_id: unit.business_unit_id,
          plant_id: plant.plant_id,
          warehouse_id: warehouse.warehouse_id,
          location_id: location2.location_id,
          item_id: item.item_id,
          lot_id: lot.lot_id,
          quality_status_code: 'NORMAL',
          inventory_status_code: 'AVAILABLE',
          ownership_type_code: 'OWNED',
          on_hand_qty: 0,
          uom_id: uom.uom_id,
        },
        ...([[openLocation, 6, 'AVAILABLE'], [openLocation, 4, 'BLOCKED'], [openZeroLocation, 0, 'AVAILABLE']] as const)
          .map(([location, qty, status]) => ({
            legal_entity_id: entity.legal_entity_id,
            business_unit_id: unit.business_unit_id,
            plant_id: plant.plant_id,
            warehouse_id: openWarehouse.warehouse_id,
            location_id: location.location_id,
            item_id: item.item_id,
            lot_id: lot.lot_id,
            quality_status_code: 'NORMAL',
            inventory_status_code: status,
            ownership_type_code: 'OWNED',
            on_hand_qty: qty,
            uom_id: uom.uom_id,
          })),
      ],
    });

    const blind = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-003`,
        count_type_code: 'CYCLE',
        warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-09-10T00:00:00.000Z'),
        blind_count: true,
        status_code: 'IN_PROGRESS',
      },
    });
    blindId = Number(blind.inventory_count_id);
    const lines = await Promise.all([
      prisma.inventory_count_line.create({
        data: {
          inventory_count_id: blind.inventory_count_id,
          line_no: 1,
          location_id: location1.location_id,
          item_id: item.item_id,
          lot_id: lot.lot_id,
          system_qty: 100,
          counted_qty: 0,
          uom_id: uom.uom_id,
          counted_at: AT,
          counted: false,
        },
      }),
      prisma.inventory_count_line.create({
        data: {
          inventory_count_id: blind.inventory_count_id,
          line_no: 2,
          location_id: location2.location_id,
          item_id: item.item_id,
          lot_id: lot.lot_id,
          system_qty: 10,
          counted_qty: 8,
          uom_id: uom.uom_id,
          variance_reason_code: 'COUNT_ERROR',
          counted_by: userId,
          counted_at: AT,
          counted: true,
        },
      }),
    ]);
    const adjustment = await prisma.inventory_adjustment.create({
      data: {
        inventory_adjustment_no: `${PREFIX}-IA`,
        inventory_count_id: blind.inventory_count_id,
        reason_code: 'COUNT_VARIANCE',
        status_code: 'POSTED',
      },
    });
    await prisma.inventory_adjustment_line.create({
      data: {
        inventory_adjustment_id: adjustment.inventory_adjustment_id,
        inventory_count_line_id: lines[1].inventory_count_line_id,
        line_no: 1,
        location_id: location2.location_id,
        item_id: item.item_id,
        lot_id: lot.lot_id,
        quality_status_code: 'NORMAL',
        inventory_status_code: 'AVAILABLE',
        adjustment_qty: -2,
        uom_id: uom.uom_id,
        reason_code: 'COUNT_VARIANCE',
      },
    });

    const completed = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-002`,
        count_type_code: 'CYCLE',
        warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-09-09T00:00:00.000Z'),
        status_code: 'COMPLETED',
      },
    });
    completedId = Number(completed.inventory_count_id);
    await prisma.inventory_count_line.create({
      data: {
        inventory_count_id: completed.inventory_count_id,
        line_no: 1,
        location_id: location1.location_id,
        item_id: item.item_id,
        lot_id: lot.lot_id,
        system_qty: 5,
        counted_qty: 5,
        uom_id: uom.uom_id,
        counted_by: userId,
        counted_at: AT,
        counted: true,
      },
    });

    const planned = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-001`,
        count_type_code: 'ADHOC',
        warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-09-08T00:00:00.000Z'),
        status_code: 'PLANNED',
      },
    });
    plannedId = Number(planned.inventory_count_id);

    const locked = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-004`,
        count_type_code: 'ADHOC',
        warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-09-07T00:00:00.000Z'),
        status_code: 'PLANNED',
      },
    });
    lockedId = Number(locked.inventory_count_id);

    const registeredAdjusted = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-005`,
        count_type_code: 'CYCLE',
        warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-09-06T00:00:00.000Z'),
        status_code: 'IN_PROGRESS',
      },
    });
    registeredAdjustedId = Number(registeredAdjusted.inventory_count_id);
    const registeredLine = await prisma.inventory_count_line.create({
      data: {
        inventory_count_id: registeredAdjusted.inventory_count_id,
        line_no: 1,
        location_id: location1.location_id,
        item_id: item.item_id,
        lot_id: lot.lot_id,
        system_qty: 10,
        counted_qty: 8,
        uom_id: uom.uom_id,
        variance_reason_code: 'COUNT_ERROR',
        counted_by: userId,
        counted_at: AT,
        counted: true,
      },
    });
    const registeredAdjustment = await prisma.inventory_adjustment.create({
      data: {
        inventory_adjustment_no: `${PREFIX}-IA-REGISTERED`,
        inventory_count_id: registeredAdjusted.inventory_count_id,
        reason_code: 'COUNT_VARIANCE',
        status_code: 'REGISTERED',
      },
    });
    await prisma.inventory_adjustment_line.create({
      data: {
        inventory_adjustment_id: registeredAdjustment.inventory_adjustment_id,
        inventory_count_line_id: registeredLine.inventory_count_line_id,
        line_no: 1,
        location_id: location1.location_id,
        item_id: item.item_id,
        lot_id: lot.lot_id,
        quality_status_code: 'NORMAL',
        inventory_status_code: 'AVAILABLE',
        adjustment_qty: -2,
        uom_id: uom.uom_id,
        reason_code: 'COUNT_VARIANCE',
      },
    });
    // 결재 중인 조정만 실사 줄을 잠근다 — 결재 전 등록 전표는 다시 세면 수량을 맞춘다(omf-all-around#451).
    await prisma.approval_request.create({
      data: {
        approval_request_no: `${PREFIX}-AP-REGISTERED`,
        approval_type_code: 'INVENTORY_ADJUSTMENT',
        target_type_code: 'INVENTORY_ADJUSTMENT',
        target_id: registeredAdjustment.inventory_adjustment_id,
        requested_by: userId,
        requested_at: AT,
        status_code: 'PENDING',
        reason: '실사 차이 조정',
      },
    });

    const zeroClose = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-006`,
        count_type_code: 'CYCLE',
        warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-09-05T00:00:00.000Z'),
        status_code: 'IN_PROGRESS',
      },
    });
    zeroCloseId = Number(zeroClose.inventory_count_id);
    await prisma.inventory_count_line.create({
      data: {
        inventory_count_id: zeroClose.inventory_count_id,
        line_no: 1,
        location_id: location1.location_id,
        item_id: item.item_id,
        lot_id: lot.lot_id,
        system_qty: 10,
        counted_qty: 10,
        uom_id: uom.uom_id,
        counted_by: userId,
        counted_at: AT,
        counted: true,
      },
    });

    const postedClose = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-007`,
        count_type_code: 'CYCLE',
        warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-09-04T00:00:00.000Z'),
        status_code: 'IN_PROGRESS',
      },
    });
    postedCloseId = Number(postedClose.inventory_count_id);
    const postedLine = await prisma.inventory_count_line.create({
      data: {
        inventory_count_id: postedClose.inventory_count_id,
        line_no: 1,
        location_id: location1.location_id,
        item_id: item.item_id,
        lot_id: lot.lot_id,
        system_qty: 10,
        counted_qty: 8,
        uom_id: uom.uom_id,
        variance_reason_code: 'COUNT_ERROR',
        counted_by: userId,
        counted_at: AT,
        counted: true,
      },
    });
    const postedAdjustment = await prisma.inventory_adjustment.create({
      data: {
        inventory_adjustment_no: `${PREFIX}-IA-POSTED-CLOSE`,
        inventory_count_id: postedClose.inventory_count_id,
        reason_code: 'COUNT_VARIANCE',
        status_code: 'POSTED',
      },
    });
    await prisma.inventory_adjustment_line.create({
      data: {
        inventory_adjustment_id: postedAdjustment.inventory_adjustment_id,
        inventory_count_line_id: postedLine.inventory_count_line_id,
        line_no: 1,
        location_id: location1.location_id,
        item_id: item.item_id,
        lot_id: lot.lot_id,
        quality_status_code: 'NORMAL',
        inventory_status_code: 'AVAILABLE',
        adjustment_qty: -2,
        uom_id: uom.uom_id,
        reason_code: 'COUNT_VARIANCE',
      },
    });

    const uncountedClose = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-008`,
        count_type_code: 'CYCLE',
        warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-09-03T00:00:00.000Z'),
        status_code: 'IN_PROGRESS',
      },
    });
    uncountedCloseId = Number(uncountedClose.inventory_count_id);
    await prisma.inventory_count_line.create({
      data: {
        inventory_count_id: uncountedClose.inventory_count_id,
        line_no: 1,
        location_id: location1.location_id,
        item_id: item.item_id,
        lot_id: lot.lot_id,
        system_qty: 10,
        counted_qty: 0,
        uom_id: uom.uom_id,
        counted_at: AT,
        counted: false,
      },
    });
  }

  async function cleanup(): Promise<void> {
    await prisma.approval_request.deleteMany({ where: { approval_request_no: { startsWith: PREFIX } } });
    await prisma.$executeRawUnsafe(
      `DELETE FROM inventory.inventory_adjustment_line WHERE inventory_adjustment_id IN
       (SELECT inventory_adjustment_id FROM inventory.inventory_adjustment
         WHERE inventory_adjustment_no LIKE '${PREFIX}%')`,
    );
    await prisma.inventory_adjustment.deleteMany({
      where: { inventory_adjustment_no: { startsWith: PREFIX } },
    });
    await prisma.$executeRawUnsafe(
      `DELETE FROM inventory.inventory_count_line WHERE inventory_count_id IN
       (SELECT inventory_count_id FROM inventory.inventory_count
         WHERE inventory_count_no LIKE '${PREFIX}%'
            OR created_by IN (SELECT app_user_id FROM app.app_user
                               WHERE login_id IN ('${LOGIN_ID}', '${NOPERM_ID}')))`,
    );
    await prisma.inventory_count.deleteMany({
      where: {
        OR: [
          { inventory_count_no: { startsWith: PREFIX } },
          { created_by: { in: (await prisma.app_user.findMany({
            where: { login_id: { in: [LOGIN_ID, NOPERM_ID] } },
            select: { app_user_id: true },
          })).map((user) => user.app_user_id) } },
        ],
      },
    });
    await prisma.$executeRawUnsafe(
      `DELETE FROM inventory.inventory_balance
        WHERE item_id IN (SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%')`,
    );
    await prisma.lot.deleteMany({ where: { lot_no: { startsWith: PREFIX } } });
    await prisma.location.deleteMany({ where: { location_code: { startsWith: PREFIX } } });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: { startsWith: PREFIX } } });
    await prisma.item.deleteMany({ where: { item_code: { startsWith: PREFIX } } });
    await prisma.worker.deleteMany({ where: { worker_no: { startsWith: PREFIX } } });
    await prisma.plant.deleteMany({ where: { plant_code: { startsWith: PREFIX } } });
    await prisma.business_unit.deleteMany({
      where: { business_unit_code: { startsWith: PREFIX } },
    });
    await prisma.legal_entity.deleteMany({
      where: { legal_entity_code: { startsWith: PREFIX } },
    });
    const users = await prisma.app_user.findMany({
      where: { login_id: { in: [LOGIN_ID, NOPERM_ID] } },
      select: { app_user_id: true },
    });
    for (const user of users) {
      await prisma.idempotency_record.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_role.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.user_credential.deleteMany({ where: { app_user_id: user.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: user.app_user_id } });
    }
    const role = await prisma.role.findUnique({ where: { role_code: ROLE } });
    if (role !== null) {
      await prisma.role_permission.deleteMany({ where: { role_id: role.role_id } });
      await prisma.role.delete({ where: { role_id: role.role_id } });
    }
  }
});
