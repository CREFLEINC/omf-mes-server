/**
 * 재고 잔액 — 원장의 「지금」.
 *
 * ⭐ 마지막 검사가 이 스위트의 목적이다: **`balance = 트랜잭션의 합`**. 전략 문서가 코어
 * 불변식으로 적은 것을 계약 경로로 못 박는다.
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
import { hashPassword } from '../src/auth/password';
import { InventoryPostingModule, InventoryPostingService } from '../src/core/inventory-posting';
import { PostingEndpoint, PostingInput } from '../src/core/inventory-posting/posting.types';
import { PrismaService } from '../src/prisma/prisma.service';

const LOGIN_ID = 'e2e-invbal-probe';
const PASSWORD = '잔액-검사-비밀번호';
const PREFIX = 'INVBAL';
const ROLE = 'E2E_INVBAL';
const PERMISSIONS = ['W-01-07', 'M-01-04'];
const DAY = '2026-04-01';

/** 계약 응답에서 이 검사가 만지는 칸만 추린 형태. */
interface BalanceRow {
  groupBy: string;
  itemId: number;
  lotId: number | null;
  lotNo: string | null;
  lotCreatedAt: string | null;
  itemSpec: string | null;
  warehouseId: number | null;
  warehouseName: string | null;
  locationId: number | null;
  locationCode: string | null;
  locationName: string | null;
  locationAliasName: string | null;
  legalEntityId: number | null;
  onHandQty: number;
  availableQty: number;
  blockedQty: number;
  inTransitQty: number;
  heldLotCount: number;
  earliestExpiryDate: string | null;
  qualityStatusCode: string | null;
  inventoryStatusCode: string | null;
}
interface BalanceBody {
  items: BalanceRow[];
  page: { page: number; size: number; total: number };
  summary: {
    itemCount: number;
    lotCount: number;
    onHandQty: number;
    availableQty: number;
    blockedQty: number;
    inTransitQty: number;
    asOf: string;
  };
  expiryUnknownCount: number;
  errors?: { field: string; code: string }[];
}

function validator(): ValidateFunction {
  const contract = JSON.parse(
    readFileSync(join(__dirname, '../contracts/logistics-01자재창고.json'), 'utf8'),
  ) as object;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({
    $ref: 'https://omf-mes.invalid/contract#/paths/~1inventory~1balances/get/responses/200/content/application~1json/schema',
  });
}

describe('재고 잔액 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let posting: InventoryPostingService;
  let cookie: string[];
  const validate = validator();

  let plantId: number;
  let itemId: number;
  let uomId: number;
  let lotA: number;
  let lotB: number;
  let noExpiryLot: number;
  let hereA: PostingEndpoint;
  let hereB: PostingEndpoint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule, InventoryPostingModule],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    posting = app.get(InventoryPostingService);

    await cleanup();
    await makeUsers();
    await makeMasters();
    await makeStock();
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('⛔ 공장·창고·품목·LOT 이 다 비면 400 이다', async () => {
    const rejected = await request(app.getHttpServer())
      .get('/api/inventory/balances')
      .set('Cookie', cookie)
      .expect(400);
    expect(rejected.body.errors.map((e: { field: string }) => e.field)).toEqual([
      'warehouseId',
      'itemId',
      'lotId',
    ]);
  });

  it('⛔ 숫자 축에 글자가 오면 400 이다 — 500 으로 새지 않는다', async () => {
    await request(app.getHttpServer())
      .get('/api/inventory/balances?itemId=abc')
      .set('Cookie', cookie)
      .expect(400);
  });

  it('⛔ 정렬은 지정된 열만 받는다', async () => {
    const rejected = await list(`itemId=${itemId}&sort=onHandQty; DROP TABLE`, 400);
    expect(rejected.errors?.[0]).toMatchObject({ field: 'sort', code: 'INVALID' });
  });

  it('⭐ 기본은 품목으로 접는다 — 여러 LOT 이 한 줄이 된다', async () => {
    const body = await list(`itemId=${itemId}`);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ groupBy: 'ITEM', itemId, lotId: null, lotNo: null });
    // 10 + 6 + 4 = 20
    expect(body.items[0].onHandQty).toBe(20);
    // 접힌 축은 값이 하나일 때만 싣는다 — 창고 · 위치는 둘(A · B)이라 비고, 법인 · 품질은 하나라 실린다.
    expect(body.items[0]).toMatchObject({
      warehouseId: null, warehouseName: null, locationId: null, locationCode: null, locationName: null, locationAliasName: null,
      legalEntityId: expect.any(Number), qualityStatusCode: 'NORMAL',
    });
    const inA = await list(`itemId=${itemId}&warehouseId=${hereA.warehouseId}`);
    expect(inA.items[0]).toMatchObject({
      warehouseId: hereA.warehouseId, warehouseName: '잔액검사창고A', locationId: hereA.locationId, locationCode: `${PREFIX}-LOCA`,
      locationName: '잔액검사위치A', locationAliasName: '잔액검사A열', lotId: null, lotNo: null, onHandQty: 14,
    });
  });

  it('⭐ LOT 으로 접으면 LOT 마다 한 줄이고 lotNo 가 실린다', async () => {
    const body = await list(`itemId=${itemId}&groupBy=LOT`);
    expect(body.items).toHaveLength(3);
    const byLot = Object.fromEntries(body.items.map((r) => [r.lotId, r]));
    expect(byLot[lotA]).toMatchObject({ groupBy: 'LOT', onHandQty: 10, lotNo: `${PREFIX}-LOT-A` });
    expect(byLot[lotB].onHandQty).toBe(6);
  });

  it('⭐ 잔액 줄에 품목 규격이 실린다 — 어느 묶음에서도 같다 (client#2758)', async () => {
    for (const groupBy of ['ITEM', 'LOT', 'LOCATION']) {
      const body = await list(`itemId=${itemId}&groupBy=${groupBy}`);
      expect(body.items.map((r) => r.itemSpec)).toEqual(body.items.map(() => '잔액검사 규격'));
    }
  });

  it('⭐ LOT 등록 시각은 줄의 LOT 이 하나일 때만 실린다 — 여러 LOT 을 접은 품목 줄에는 비어 있다 (client#2758)', async () => {
    const byLot = await list(`itemId=${itemId}&groupBy=LOT`);
    expect(byLot.items.find((r) => r.lotId === lotB)?.lotCreatedAt).toBe('2026-03-01T01:00:00.000Z');
    // 창고 B 에는 LOT 이 B 하나라 품목 줄에도 실린다 — lotNo 와 같은 조건이다.
    expect((await list(`itemId=${itemId}&warehouseId=${hereB.warehouseId}`)).items[0]).toMatchObject({
      lotNo: `${PREFIX}-LOT-B`, lotCreatedAt: '2026-03-01T01:00:00.000Z',
    });
    expect((await list(`itemId=${itemId}`)).items[0]).toMatchObject({ lotNo: null, lotCreatedAt: null });
  });

  it('⭐ sort=lotCreatedAt 은 먼저 등록한 LOT 이 앞이고, 값 없는 줄은 방향과 상관없이 맨 뒤다 (client#2758)', async () => {
    // LOT 없는 재고 한 줄 — LOT 등록 시각이 없다.
    const { inventory_balance_id: _id, lot_id: _lot, available_qty: _generated, ...axes } = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: BigInt(lotA) } });
    const loose = await prisma.inventory_balance.create({ data: { ...axes, on_hand_qty: 1 } });
    try {
      const order = async (sort: string): Promise<(number | null)[]> =>
        (await list(`itemId=${itemId}&groupBy=LOT&sort=${sort}`)).items.map((r) => r.lotId);
      expect(await order('lotCreatedAt')).toEqual([lotB, noExpiryLot, lotA, null]);
      expect(await order('lotCreatedAt,desc')).toEqual([lotA, noExpiryLot, lotB, null]);
    } finally {
      await prisma.inventory_balance.delete({ where: { inventory_balance_id: loose.inventory_balance_id } });
    }
  });

  it('쪽은 DB 가 정렬해 자른다 — 어느 열로 정렬해도 재고 없는 줄을 섞는 조회(서버가 정렬)와 순서 · 건수가 같다', async () => {
    const { inventory_balance_id: _id, available_qty: _generated, ...axes } = await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: BigInt(lotA) } });
    const codes = ['A-02', 'A02', 'a-01', 'A_01', 'A-1', 'A 3'];
    const places = await Promise.all(codes.map((code) => prisma.location.create({ data: {
      warehouse_id: axes.warehouse_id, location_code: `${PREFIX}-${code}`, location_name: code, location_type_code: 'BIN',
    } })));
    const lots = [lotA, lotB, noExpiryLot, null];
    await prisma.inventory_balance.createMany({ data: places.map((place, n) => {
      const lot = lots[n % lots.length];
      return {
        ...axes, location_id: place.location_id, lot_id: lot === null ? null : BigInt(lot), on_hand_qty: 1 + (n % 3),
        // 밀리초 아래만 다른 시각은 같은 시각이다.
        last_transaction_at: new Date(Date.UTC(2026, 3, 1, 2) + (n % 2)),
      };
    }) });
    await prisma.$executeRaw`UPDATE inventory.inventory_balance SET last_transaction_at = last_transaction_at + (location_id % 7) * interval '100 microseconds'
      WHERE location_id = ANY(${places.map((place) => place.location_id)}::bigint[])`;
    try {
      const fields = ['itemCode', 'lotNo', 'locationCode', 'onHandQty', 'availableQty', 'earliestExpiryDate', 'manufacturedAt', 'lotCreatedAt', 'lastTransactionAt'];
      // 재고에 거는 조건이 있으면 재고 없는 줄이 하나도 섞이지 않는다 — 두 조회의 줄이 같다.
      const scope = `plantId=${plantId}&ownershipTypeCode=OWNED&size=4`;
      for (const groupBy of ['LOT', 'LOCATION']) {
        for (const sort of ['', ...fields.flatMap((field) => [`&sort=${field},asc`, `&sort=${field},desc`])]) {
          for (const page of [1, 2, 9]) {
            const query = `${scope}&groupBy=${groupBy}${sort}&page=${page}`;
            const [inDb, inServer] = [await list(query), await list(`${query}&includeUnstocked=true`)];
            expect({ query, items: inDb.items, page: inDb.page }).toEqual({ query, items: inServer.items, page: inServer.page });
          }
        }
      }
      expect((await list(`${scope}&groupBy=LOCATION&page=9`)).page.total).toBe(9);
    } finally {
      await prisma.inventory_balance.deleteMany({ where: { location_id: { in: places.map((place) => place.location_id) } } });
      await prisma.location.deleteMany({ where: { location_id: { in: places.map((place) => place.location_id) } } });
    }
  });

  it('최근 입출고 기간 — 줄의 lastTransactionAt 을 공장 현지 날짜로 거르고, 목록 · 건수 · 요약이 같다', async () => {
    const saved = await prisma.inventory_balance.findMany({ where: { item_id: BigInt(itemId) } });
    // A · N 은 하노이 4월 1일 23:59, B 는 하노이 4월 2일 0시(UTC 로는 셋 다 4월 1일).
    const movedAt = (lot: number, at: string) =>
      prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(lot) }, data: { last_transaction_at: new Date(at) } });
    await movedAt(lotA, '2026-04-01T16:59:00.000Z');
    await movedAt(noExpiryLot, '2026-04-01T16:59:00.000Z');
    await movedAt(lotB, '2026-04-01T17:00:00.000Z');
    const from = (day: string) => `&lastTransactionDateFrom=${day}`;
    const to = (day: string) => `&lastTransactionDateTo=${day}`;
    const byItem = `itemId=${itemId}&plantId=${plantId}`;
    try {
      // 품목 줄은 마지막 LOT(B)의 날짜다 — 맞으면 줄 전체 수량이 그대로 나오고, 아니면 줄이 통째로 빠진다.
      const second = await list(`${byItem}${from('2026-04-02')}${to('2026-04-02')}`);
      expect(second.items.map((row) => row.onHandQty)).toEqual([20]);
      expect(second.summary).toMatchObject({ itemCount: 1, lotCount: 3, onHandQty: 20 });
      const first = await list(`${byItem}${to('2026-04-01')}`);
      expect([first.items.length, first.page.total, first.summary.onHandQty]).toEqual([0, 0, 0]);
      expect((await list(`${byItem}${from('2026-04-03')}`)).page.total).toBe(0);

      const lots = await list(`${byItem}&groupBy=LOT${to('2026-04-01')}`);
      expect(lots.items.map((row) => row.lotId).sort()).toEqual([lotA, noExpiryLot].sort());
      expect([lots.page.total, lots.summary.onHandQty]).toEqual([2, 14]);

      // 다 나간 LOT(0) 의 입출고는 0 을 함께 볼 때만 줄의 날짜에 든다.
      await prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(lotB) }, data: { on_hand_qty: 0 } });
      expect((await list(`${byItem}${to('2026-04-01')}`)).items.map((row) => row.onHandQty)).toEqual([14]);
      expect((await list(`${byItem}&includeZero=true${to('2026-04-01')}`)).page.total).toBe(0);
    } finally {
      for (const row of saved) {
        await prisma.inventory_balance.update({
          where: { inventory_balance_id: row.inventory_balance_id },
          data: { on_hand_qty: row.on_hand_qty, last_transaction_at: row.last_transaction_at },
        });
      }
    }
    const rejected = await list(`itemId=${itemId}${from('2026-04-01')}`, 400);
    expect(rejected.errors?.map((error) => error.field)).toEqual(['plantId']);
  });

  it('⭐ 로케이션으로 접으면 위치마다 갈린다', async () => {
    const body = await list(`itemId=${itemId}&groupBy=LOCATION`);
    const warehouses = body.items.map((r) => r.warehouseId);
    expect(new Set(warehouses)).toEqual(new Set([hereA.warehouseId, hereB.warehouseId]));
    expect(body.items.every((r) => r.locationCode !== null)).toBe(true);
    // 별칭이 없는 위치는 null 이다 — 화면은 위치코드만 보인다.
    expect(new Map(body.items.map((r) => [r.warehouseId, r.locationAliasName]))).toEqual(new Map([[hereA.warehouseId, '잔액검사A열'], [hereB.warehouseId, null]]));
  });

  it('⭐ 품목 유형으로 거르면 목록 · 요약이 함께 걸러진다', async () => {
    const other = await list(`itemId=${itemId}&itemTypeCode=PRODUCT`);
    expect(other.items).toEqual([]);
    expect(other.summary).toMatchObject({ itemCount: 0, onHandQty: 0 });
    const mine = await list(`itemId=${itemId}&itemTypeCode=PRODUCT,RAW_MATERIAL&groupBy=LOT`);
    expect(mine.items).toHaveLength(3);
    expect(mine.summary).toMatchObject({ itemCount: 1, lotCount: 3, onHandQty: 20 });
  });

  it('⭐ LOT 번호로 거르면 그 LOT 의 잔액만 남고 요약도 같이 줄어든다 — 번호만으로는 범위가 아니라 400 이다', async () => {
    const body = await list(`plantId=${plantId}&groupBy=LOT&lotNo=%20${PREFIX}-LOT-B%20`);
    expect(body.items).toMatchObject([{ lotId: lotB, lotNo: `${PREFIX}-LOT-B`, onHandQty: 6 }]);
    expect(body.page.total).toBe(1);
    expect(body.summary).toMatchObject({ itemCount: 1, lotCount: 1, onHandQty: 6 });
    expect((await list(`plantId=${plantId}&lotNo=${PREFIX}-LOT`)).items).toEqual([]);
    await request(app.getHttpServer()).get(`/api/inventory/balances?lotNo=${PREFIX}-LOT-B`).set('Cookie', cookie).expect(400);
  });

  it('⭐ 창고로 좁히면 그 창고 것만 나온다', async () => {
    const body = await list(`warehouseId=${hereB.warehouseId}&groupBy=LOCATION`);
    expect(body.items.every((r) => r.warehouseId === hereB.warehouseId)).toBe(true);
  });

  it('⭐ 요약은 페이지가 아니라 필터 전체를 센다', async () => {
    const body = await list(`itemId=${itemId}&groupBy=LOT&size=1`);
    expect(body.items).toHaveLength(1);
    expect(body.page.total).toBe(3);
    // 요약은 쪽을 따르지 않는다.
    expect(body.summary).toMatchObject({ itemCount: 1, lotCount: 3, onHandQty: 20 });
  });

  it('⭐ asOf 는 서버 집계 시각이다', async () => {
    const before = Date.now();
    const body = await list(`itemId=${itemId}`);
    expect(Date.parse(body.summary.asOf)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('⭐ 잔액 0 은 기본으로 빠지고 includeZero 로 보인다', async () => {
    // B 창고의 재고를 전부 빼 0 으로 만든다.
    await post({
      transactionNo: `${PREFIX}-ZERO`,
      transactionTypeCode: 'ISSUE',
      sourceDocumentTypeCode: 'GOODS_ISSUE',
      lines: [{ itemId, lotId: lotB, qty: 6, uomId, from: hereB, ownershipTypeCode: 'OWNED' }],
    });

    const hidden = await list(`itemId=${itemId}&groupBy=LOT`);
    expect(hidden.items.map((r) => r.lotId)).not.toContain(lotB);

    const shown = await list(`itemId=${itemId}&groupBy=LOT&includeZero=true`);
    const zero = shown.items.find((r) => r.lotId === lotB);
    expect(zero?.onHandQty).toBe(0);
  });

  it('⭐ earliestExpiryDate 는 접힌 줄의 최솟값이다', async () => {
    // ⛔ includeZero 로 세 LOT 을 모두 세운다 — 앞선 검사가 무엇을 0 으로 만들었든
    // 결과가 같아야 한다(순서에 기대면 파일을 재배치하는 순간 조용히 깨진다).
    const folded = await list(`itemId=${itemId}&includeZero=true`);
    const perLot = await list(`itemId=${itemId}&groupBy=LOT&includeZero=true`);

    const earliest = perLot.items
      .map((r) => r.earliestExpiryDate)
      .filter((d): d is string => d !== null)
      .sort()[0];
    expect(folded.items[0].earliestExpiryDate).toBe(earliest);
    expect(earliest).toBe('2026-05-01');
  });

  it('⭐ 유효기한 없는 LOT 은 임박 필터에서 빠지고 expiryUnknownCount 로 세어진다', async () => {
    const near = await list(`itemId=${itemId}&groupBy=LOT&expiryDateTo=2026-12-31`);
    expect(near.items.map((r) => r.lotId)).not.toContain(noExpiryLot);
    // 「판정 불가」는 임박 필터를 빼고 센다 — 걸러낸 뒤 세면 언제나 0 이 된다.
    expect(near.expiryUnknownCount).toBe(1);
  });

  it('⭐ 유효기한 정렬이 판정 불가를 맨 뒤로 보낸다', async () => {
    const sorted = await list(`itemId=${itemId}&groupBy=LOT&sort=earliestExpiryDate`);
    expect(sorted.items[sorted.items.length - 1].lotId).toBe(noExpiryLot);
    expect(sorted.items[sorted.items.length - 1].earliestExpiryDate).toBeNull();
  });

  it('⭐ heldOnly 가 보류 LOT 을 가진 줄만 남긴다', async () => {
    const user = await prisma.app_user.findUniqueOrThrow({ where: { login_id: LOGIN_ID } });
    await prisma.lot_hold.create({
      data: {
        lot_id: lotA,
        reason_code: 'QUALITY',
        status_code: 'HELD',
        held_by: user.app_user_id,
        held_at: new Date(),
      },
    });
    // 풀린 보류는 보류가 아니다.
    await prisma.lot_hold.create({
      data: {
        lot_id: noExpiryLot,
        reason_code: 'QUALITY',
        status_code: 'RELEASED',
        held_by: user.app_user_id,
        held_at: new Date(Date.now() - 60_000),
        released_by: user.app_user_id,
        released_at: new Date(),
        release_reason_code: 'QUALITY',
      },
    });

    const held = await list(`itemId=${itemId}&groupBy=LOT&heldOnly=true`);
    expect(held.items.map((r) => r.lotId)).toEqual([lotA]);
    expect(held.items[0].heldLotCount).toBe(1);

    const all = await list(`itemId=${itemId}&groupBy=LOT`);
    expect(all.items.length).toBeGreaterThan(1);
    expect(all.items.find((r) => r.lotId === noExpiryLot)?.heldLotCount).toBe(0);
    // 품목 줄은 보류 LOT 만 센다 — LOT 둘(A · N) 중 A 하나.
    expect((await list(`itemId=${itemId}`)).items[0].heldLotCount).toBe(1);
  });

  /**
   * omf-all-around#285 — 가용은 출고 할당(`PICKABLE_BALANCE`)과 같은 기준이다. 불량 품질 · 보류 상태 · 풀리지
   * 않은 LOT 보류의 잔액은 가용이 아니라 보류로 센다. ⚠ 앞 검사들이 lotA 에 보류를 걸고 lotB 를 0 으로 만들었다 —
   * 정상으로 남은 것은 noExpiryLot(4) 뿐이다.
   */
  it('⭐ 불량 · 보류 상태 · LOT 보류 재고는 가용이 아니라 보류로 센다', async () => {
    const lotD = await makeLot(BigInt(itemId), BigInt(plantId), BigInt(uomId), 'D', '2026-07-01');
    await post({
      transactionNo: `${PREFIX}-GR4`,
      lines: [
        {
          itemId,
          lotId: lotD,
          qty: 5,
          uomId,
          to: { ...hereB, qualityStatusCode: 'DEFECTIVE', inventoryStatusCode: 'ON_HOLD' },
          ownershipTypeCode: 'OWNED',
        },
      ],
    });

    const byLot = await list(`itemId=${itemId}&groupBy=LOT`);
    const row = (lotId: number) => byLot.items.find((r) => r.lotId === lotId);
    expect(row(lotD)).toMatchObject({ onHandQty: 5, availableQty: 0, blockedQty: 5, inventoryStatusCode: 'ON_HOLD' });
    // 원장에는 「가용」이지만 LOT 보류가 걸렸다 — 재고 상태도 수량과 같이 보류다.
    expect(row(lotA)).toMatchObject({ onHandQty: 10, availableQty: 0, blockedQty: 10, inventoryStatusCode: 'ON_HOLD' });
    expect(row(noExpiryLot)).toMatchObject({ onHandQty: 4, availableQty: 4, blockedQty: 0, inventoryStatusCode: 'AVAILABLE' });

    const byItem = await list(`itemId=${itemId}`);
    // 품질이 정상 · 불량으로 갈려 품목 줄에서는 비운다.
    expect(byItem.items[0]).toMatchObject({ onHandQty: 19, availableQty: 4, blockedQty: 15, qualityStatusCode: null, inventoryStatusCode: null });
    expect(byItem.summary).toMatchObject({ onHandQty: 19, availableQty: 4, blockedQty: 15 });
  });

  /**
   * omf-all-around#302 — LOT 이 있는 잔액은 LOT 판정이 가용을 정한다. PDA 제품 입고는 검사 대기로 입고하고
   * PQC 판정은 원장을 지나지 않아 잔액 행 품질이 그대로다. 정상 LOT 이 검사 대기 · 불량으로 바뀌면 바로 보류다.
   */
  it('⭐ 가용은 LOT 판정을 따른다 — 검사 대기 입고분은 합격하면 가용, 정상 LOT 이 바뀌면 보류', async () => {
    const pending = await makeLot(BigInt(itemId), BigInt(plantId), BigInt(uomId), 'P', '2026-08-01');
    const normal = await makeLot(BigInt(itemId), BigInt(plantId), BigInt(uomId), 'Q', '2026-08-01');
    await prisma.lot.update({ where: { lot_id: pending }, data: { status_code: 'INSPECTION_PENDING' } });
    await post({
      transactionNo: `${PREFIX}-GR5`,
      lines: [
        { itemId, lotId: pending, qty: 3, uomId, to: { ...hereB, qualityStatusCode: 'INSPECTION_PENDING' }, ownershipTypeCode: 'OWNED' },
        { itemId, lotId: normal, qty: 2, uomId, to: hereB, ownershipTypeCode: 'OWNED' },
      ],
    });
    const rowOf = async (lotId: number) =>
      (await list(`itemId=${itemId}&groupBy=LOT`)).items.find((r) => r.lotId === lotId);

    const normalOnly = async () =>
      (await list(`itemId=${itemId}&groupBy=LOT&qualityStatusCode=NORMAL`)).items.map((r) => r.lotId);
    const stateOnly = async (code: string) =>
      (await list(`itemId=${itemId}&groupBy=LOT&inventoryStatusCode=${code}`)).items.map((r) => r.lotId);

    expect(await rowOf(pending)).toMatchObject({ onHandQty: 3, availableQty: 0, blockedQty: 3, qualityStatusCode: 'INSPECTION_PENDING' });
    expect(await normalOnly()).not.toContain(pending);
    await prisma.lot.update({ where: { lot_id: pending }, data: { status_code: 'NORMAL' } });
    // 품질 칸도 LOT 판정을 따른다 — 가용인데 「검사 대기」로 보이지 않는다. 「정상」으로 거르면 나온다.
    expect(await rowOf(pending)).toMatchObject({ onHandQty: 3, availableQty: 3, blockedQty: 0, qualityStatusCode: 'NORMAL' });
    expect(await normalOnly()).toContain(pending);

    expect(await rowOf(normal)).toMatchObject({ onHandQty: 2, availableQty: 2, blockedQty: 0, qualityStatusCode: 'NORMAL' });
    for (const status of ['INSPECTION_PENDING', 'DEFECTIVE']) {
      await prisma.lot.update({ where: { lot_id: normal }, data: { status_code: status } });
      expect(await rowOf(normal)).toMatchObject({ onHandQty: 2, availableQty: 0, blockedQty: 2, qualityStatusCode: status, inventoryStatusCode: 'ON_HOLD' });
      // 거르기도 보이는 값과 같다 — 불량이 「가용」으로 걸러 나오지 않는다(사용자 요청 2026-12-26).
      expect(await stateOnly('AVAILABLE')).not.toContain(normal);
      expect(await stateOnly('ON_HOLD')).toContain(normal);
    }
    expect(await stateOnly('AVAILABLE')).toContain(pending);
    expect(await stateOnly('ON_HOLD')).not.toContain(pending);
  });

  it('보류만 — 어느 묶음에서도 전체를 받아 보류 수량으로 거른 것과 줄 · 건수 · 합계가 같다', async () => {
    for (const groupBy of ['ITEM', 'LOT', 'LOCATION']) {
      const scope = `itemId=${itemId}&plantId=${plantId}&groupBy=${groupBy}&size=200`;
      const expected = (await list(scope)).items.filter((row) => row.blockedQty > 0);
      const shown = await list(`${scope}&blockedOnly=true`);
      expect(expected.length).toBeGreaterThan(0);
      expect(shown.items).toEqual(expected);
      expect(shown.page.total).toBe(expected.length);
      const sum = (of: (row: BalanceRow) => number): number => expected.reduce((total, row) => total + of(row), 0);
      expect(shown.summary).toMatchObject({ onHandQty: sum((row) => row.onHandQty), availableQty: sum((row) => row.availableQty), blockedQty: sum((row) => row.blockedQty) });
    }
    // 품목 줄은 보류가 아닌 LOT 의 수량까지 그대로 싣는다.
    expect((await list(`itemId=${itemId}&blockedOnly=true`)).summary.availableQty).toBeGreaterThan(0);
  });

  it('⭐ 원장 합계와 잔액이 같다 — balance = 트랜잭션의 합', async () => {
    const ledger = await prisma.$queryRawUnsafe<{ total: string }[]>(`
      SELECT coalesce(sum(
               CASE WHEN tl.to_warehouse_id IS NOT NULL THEN tl.qty ELSE 0 END
             - CASE WHEN tl.from_warehouse_id IS NOT NULL THEN tl.qty ELSE 0 END), 0) AS total
        FROM inventory.inventory_transaction_line tl
        JOIN mdm.item i ON i.item_id = tl.item_id
       WHERE i.item_code = '${PREFIX}-IT'`);

    const body = await list(`itemId=${itemId}&includeZero=true`);
    expect(Number(ledger[0].total)).toBe(body.summary.onHandQty);
    expect(body.items[0].onHandQty).toBe(body.summary.onHandQty);
  });

  /** 이동 중 행은 받을 창고에 세워져 있어도 그 창고 재고가 아니다(사용자 결정 2026-12-20). */
  it('⭐ 이동 중(IN_TRANSIT) 재고는 보유 · 가용 · 보류에 넣지 않고 inTransitQty 로만 센다', async () => {
    const before = await list(`itemId=${itemId}&warehouseId=${hereB.warehouseId}`);
    const moving = await makeLot(BigInt(itemId), BigInt(plantId), BigInt(uomId), 'T', '2026-09-01');
    await post({
      transactionNo: `${PREFIX}-ST1`,
      lines: [{ itemId, lotId: moving, qty: 7, uomId, to: { ...hereB, inventoryStatusCode: 'IN_TRANSIT' }, ownershipTypeCode: 'OWNED' }],
    });

    const after = await list(`itemId=${itemId}&warehouseId=${hereB.warehouseId}`);
    expect(after.summary).toMatchObject({
      onHandQty: before.summary.onHandQty,
      availableQty: before.summary.availableQty,
      blockedQty: before.summary.blockedQty,
      inTransitQty: before.summary.inTransitQty + 7,
    });
    const byLot = await list(`itemId=${itemId}&warehouseId=${hereB.warehouseId}&groupBy=LOT`);
    expect(byLot.items.find((r) => r.lotId === moving)).toMatchObject({ onHandQty: 0, availableQty: 0, blockedQty: 0, inTransitQty: 7 });
    // 이동 중인 불량은 보류가 아니라 운송중이다.
    await prisma.lot.update({ where: { lot_id: moving }, data: { status_code: 'DEFECTIVE' } });
    const transit = await list(`itemId=${itemId}&warehouseId=${hereB.warehouseId}&groupBy=LOT&inventoryStatusCode=IN_TRANSIT`);
    expect(transit.items).toEqual([expect.objectContaining({ lotId: moving, qualityStatusCode: 'DEFECTIVE', inventoryStatusCode: 'IN_TRANSIT' })]);
  });

  describe('창고 POP 단말 — 재고 조회(P-06-02 · 사용자 결정 2026-12-02)', () => {
    let warehousePop: { terminalId: bigint; token: string };
    let linePop: { terminalId: bigint; token: string };
    let pda: { terminalId: bigint; token: string };
    let foreignWarehouseId: number;
    let foreignPlantId: number;
    const terminalOf = async (code: string, type: 'POP' | 'MOBILE', plant: bigint | number, warehouseId: number | null) => {
      const terminal = await prisma.terminal.create({ data: {
        terminal_code: `${PREFIX}-${code}`, plant_id: BigInt(plant), terminal_type_code: type, status_code: 'RUNNING',
        warehouse_id: warehouseId === null ? null : BigInt(warehouseId),
      } });
      return {
        terminalId: terminal.terminal_id,
        token: app.get(JwtService).sign({
          sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plant),
        }),
      };
    };
    const asTerminal = (terminal: { token: string }, query: string) =>
      request(app.getHttpServer()).get(`/api/inventory/balances?${query}`).set('Authorization', `Bearer ${terminal.token}`);
    const screensOf = async (terminal: { terminalId: bigint; token: string }): Promise<string[]> =>
      (await request(app.getHttpServer()).get(`/api/mdm/terminals/${String(terminal.terminalId)}/accessible-screens`)
        .set('Authorization', `Bearer ${terminal.token}`).expect(200)).body.screenCodes as string[];

    beforeAll(async () => {
      // 다른 공장에도 같은 품목 재고 3 — 단말이 자기 공장 것만 보는지 가른다.
      const own = await prisma.plant.findUniqueOrThrow({ where: { plant_id: BigInt(plantId) } });
      const otherPlant = await prisma.plant.create({ data: {
        legal_entity_id: own.legal_entity_id, plant_code: `${PREFIX}-P2`, plant_name: '잔액검사다른공장', timezone_code: 'Asia/Ho_Chi_Minh',
      } });
      const unit = await prisma.business_unit.findFirstOrThrow({ where: { business_unit_code: `${PREFIX}-BU` } });
      const there = await makeEndpoint(unit.business_unit_id, otherPlant.plant_id, 'X');
      foreignWarehouseId = there.warehouseId;
      foreignPlantId = Number(otherPlant.plant_id);
      const otherLot = await makeLot(BigInt(itemId), otherPlant.plant_id, BigInt(uomId), 'X', null);
      await post({
        transactionNo: `${PREFIX}-GRX`, plantId: Number(otherPlant.plant_id),
        lines: [{ itemId, lotId: otherLot, qty: 3, uomId, to: there, ownershipTypeCode: 'OWNED' }],
      });
      warehousePop = await terminalOf('POP-WH', 'POP', plantId, hereA.warehouseId);
      linePop = await terminalOf('POP-LINE', 'POP', plantId, null);
      pda = await terminalOf('PDA', 'MOBILE', plantId, null);
    });

    it('⭐ 창고 POP 단말이 품목별·위치별 재고를 읽는다 — 같은 공장의 다른 창고도 읽고, 다른 공장 재고는 섞이지 않는다', async () => {
      const byItem = await asTerminal(warehousePop, `warehouseId=${hereA.warehouseId}&groupBy=ITEM&includeZero=true&page=1&size=50`).expect(200);
      expect(validate(byItem.body)).toBe(true);
      const mine = (byItem.body as BalanceBody).items.filter((row) => row.itemId === itemId);
      expect(mine).toHaveLength(1);
      // 단말에 지정된 창고가 아닌, 같은 공장의 다른 창고(B)도 위치별로 읽는다.
      const otherWarehouse = `warehouseId=${hereB.warehouseId}&itemId=${itemId}&groupBy=LOCATION&size=200`;
      const byLocation = (await asTerminal(warehousePop, otherWarehouse).expect(200)).body as BalanceBody;
      expect(byLocation.items.length).toBeGreaterThan(0);
      expect(new Set(byLocation.items.map((row) => row.locationCode))).toEqual(new Set([`${PREFIX}-LOCB`]));
      // 같은 공장 안에서는 계정이 보는 것과 같다.
      expect(byLocation.items.map((row) => row.onHandQty)).toEqual((await list(otherWarehouse)).items.map((row) => row.onHandQty));

      // 품목만 주면(창고 없이) 계정은 두 공장 합을 보지만 단말은 자기 공장 것만 본다.
      const whole = await list(`itemId=${itemId}`);
      const scoped = (await asTerminal(warehousePop, `itemId=${itemId}`).expect(200)).body as BalanceBody;
      expect(whole.summary.onHandQty - scoped.summary.onHandQty).toBe(3);
      // 다른 공장의 창고를 물으면 401 이다.
      await asTerminal(warehousePop, `warehouseId=${foreignWarehouseId}&groupBy=ITEM`).expect(401);
    });

    it('창고가 없는 POP 단말은 화면 목록에 P-06-02 가 없고 조회도 401 이다 — 창고 POP 은 공정 매핑 없이도 화면이 보이고, PDA 는 지금처럼 읽는다', async () => {
      expect(await prisma.terminal_process.count({ where: { terminal_id: { in: [warehousePop.terminalId, linePop.terminalId] } } })).toBe(0);
      expect(await screensOf(warehousePop)).toContain('P-06-02');
      expect(await screensOf(linePop)).not.toContain('P-06-02');
      const refused = await asTerminal(linePop, `warehouseId=${hereA.warehouseId}&groupBy=ITEM`).expect(401);
      expect(refused.body.errors[0]).toMatchObject({ code: 'PERMISSION_DENIED' });
      await asTerminal(pda, `warehouseId=${hereA.warehouseId}&groupBy=ITEM`).expect(200);
    });

    it('⭐ 공장만 주면 그 공장 창고 전부의 재고다 — 다른 공장 재고는 빠지고 page.total · 요약도 같은 조건이다 (client#2586)', async () => {
      const all = await list(`plantId=${plantId}&groupBy=LOCATION&size=200`);
      expect(new Set(all.items.map((row) => row.warehouseId))).toEqual(new Set([hereA.warehouseId, hereB.warehouseId]));
      const inA = await list(`warehouseId=${hereA.warehouseId}&groupBy=LOCATION`);
      const inB = await list(`warehouseId=${hereB.warehouseId}&groupBy=LOCATION`);
      expect(all.summary.onHandQty).toBe(inA.summary.onHandQty + inB.summary.onHandQty);
      const firstPage = await list(`plantId=${plantId}&groupBy=LOCATION&size=1`);
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.page.total).toBe(all.items.length);

      const foreign = await list(`plantId=${foreignPlantId}&groupBy=LOCATION`);
      expect(foreign.items.map((row) => row.warehouseId)).toEqual([foreignWarehouseId]);
      expect(foreign.summary.onHandQty).toBe(3);
    });

    it('단말은 질의의 plantId 를 쓰지 않고 단말 공장으로 거른다 — 아무 범위도 없으면 단말도 400 이다 (사용자 결정 2026-12-22)', async () => {
      const asked = (await asTerminal(pda, `plantId=${foreignPlantId}&groupBy=LOCATION&size=200`).expect(200)).body as BalanceBody;
      expect(new Set(asked.items.map((row) => row.warehouseId))).toEqual(new Set([hereA.warehouseId, hereB.warehouseId]));
      expect(asked.summary.onHandQty).toBe((await list(`plantId=${plantId}`)).summary.onHandQty);
      await asTerminal(pda, 'groupBy=ITEM').expect(400);
    });
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  async function list(query: string, status = 200): Promise<BalanceBody> {
    const response = await request(app.getHttpServer())
      .get(`/api/inventory/balances?${query}`)
      .set('Cookie', cookie)
      .expect(status);
    if (status === 200) {
      expect(validate(response.body)).toBe(true);
      expect(validate.errors ?? []).toEqual([]);
    }
    return response.body as BalanceBody;
  }

  async function post(
    over: Partial<PostingInput> & Pick<PostingInput, 'transactionNo' | 'lines'>,
  ): Promise<void> {
    const input: PostingInput = {
      businessDate: DAY,
      occurredAt: new Date(`${DAY}T02:00:00.000Z`),
      transactionTypeCode: 'RECEIPT',
      statusCode: 'POSTED',
      plantId,
      sourceDocumentTypeCode: 'GOODS_RECEIPT',
      sourceDocumentId: 1,
      idempotencyKey: `${PREFIX}-${randomUUID()}`,
      ...over,
    };
    await prisma.$transaction((tx) => posting.post(tx, input));
  }

  async function makeStock(): Promise<void> {
    await post({
      transactionNo: `${PREFIX}-GR1`,
      lines: [{ itemId, lotId: lotA, qty: 10, uomId, to: hereA, ownershipTypeCode: 'OWNED' }],
    });
    await post({
      transactionNo: `${PREFIX}-GR2`,
      lines: [{ itemId, lotId: lotB, qty: 6, uomId, to: hereB, ownershipTypeCode: 'OWNED' }],
    });
    await post({
      transactionNo: `${PREFIX}-GR3`,
      lines: [{ itemId, lotId: noExpiryLot, qty: 4, uomId, to: hereA, ownershipTypeCode: 'OWNED' }],
    });
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: {
        legal_entity_code: `${PREFIX}-LE`,
        legal_entity_name: '잔액검사법인',
        country_code: 'VN',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    const unit = await prisma.business_unit.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        business_unit_code: `${PREFIX}-BU`,
        business_unit_name: '잔액검사사업부',
      },
    });
    const plant = await prisma.plant.create({
      data: {
        legal_entity_id: entity.legal_entity_id,
        plant_code: `${PREFIX}-P`,
        plant_name: '잔액검사공장',
        timezone_code: 'Asia/Ho_Chi_Minh',
      },
    });
    plantId = Number(plant.plant_id);

    const uom = await prisma.uom.findFirstOrThrow();
    uomId = Number(uom.uom_id);
    const item = await prisma.item.create({
      data: {
        item_code: `${PREFIX}-IT`,
        item_name: '잔액검사품목',
        erp_spec: '잔액검사 규격',
        item_type_code: 'RAW_MATERIAL',
        base_uom_id: uom.uom_id,
        lot_controlled: true,
      },
    });
    itemId = Number(item.item_id);

    lotA = await makeLot(item.item_id, plant.plant_id, uom.uom_id, 'A', '2026-06-01');
    lotB = await makeLot(item.item_id, plant.plant_id, uom.uom_id, 'B', '2026-05-01');
    noExpiryLot = await makeLot(item.item_id, plant.plant_id, uom.uom_id, 'N', null);
    // LOT 등록 시각 — 번호 순서(A · B · N)와 다르게 B → N → A 로 둔다.
    for (const [lot, day] of [[lotB, '01'], [noExpiryLot, '02'], [lotA, '03']] as const) {
      await prisma.lot.update({ where: { lot_id: BigInt(lot) }, data: { created_at: new Date(`2026-03-${day}T01:00:00.000Z`) } });
    }

    hereA = await makeEndpoint(unit.business_unit_id, plant.plant_id, 'A');
    hereB = await makeEndpoint(unit.business_unit_id, plant.plant_id, 'B');
  }

  async function makeLot(
    item: bigint,
    plant: bigint,
    uom: bigint,
    suffix: string,
    expiry: string | null,
  ): Promise<number> {
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-LOT-${suffix}`,
        item_id: item,
        lot_type_code: 'MATERIAL',
        plant_id: plant,
        initial_qty: 10,
        uom_id: uom,
        source_type_code: 'INBOUND_RECEIPT',
        source_id: 1,
        status_code: 'NORMAL',
        ...(expiry === null ? {} : { expiry_date: new Date(`${expiry}T00:00:00.000Z`) }),
      },
    });
    return Number(lot.lot_id);
  }

  async function makeEndpoint(
    businessUnitId: bigint,
    plantIdValue: bigint,
    suffix: string,
  ): Promise<PostingEndpoint> {
    const warehouse = await prisma.warehouse.create({
      data: {
        plant_id: plantIdValue,
        business_unit_id: businessUnitId,
        warehouse_code: `${PREFIX}-WH${suffix}`,
        warehouse_name: `잔액검사창고${suffix}`,
        warehouse_type_code: 'RAW',
        management_level_code: 'LOCATION',
      },
    });
    const location = await prisma.location.create({
      data: {
        warehouse_id: warehouse.warehouse_id,
        location_code: `${PREFIX}-LOC${suffix}`,
        location_name: `잔액검사위치${suffix}`,
        alias_name: suffix === 'A' ? '잔액검사A열' : null,
        location_type_code: 'BIN',
      },
    });
    return {
      warehouseId: Number(warehouse.warehouse_id),
      locationId: Number(location.location_id),
      qualityStatusCode: 'NORMAL',
      inventoryStatusCode: 'AVAILABLE',
    };
  }

  async function makeUsers(): Promise<void> {
    const user = await prisma.app_user.create({
      data: { login_id: LOGIN_ID, user_name: '잔액검사', status_code: 'EMPLOYED' },
    });
    await prisma.user_credential.create({
      data: { app_user_id: user.app_user_id, password_hash: await hashPassword(PASSWORD) },
    });
    const role = await prisma.role.create({ data: { role_code: ROLE, role_name: '잔액검사용' } });
    await prisma.role_permission.createMany({
      data: PERMISSIONS.map((permission_code) => ({ role_id: role.role_id, permission_code })),
    });
    await prisma.user_role.create({
      data: { app_user_id: user.app_user_id, role_id: role.role_id },
    });
    const response = await request(app.getHttpServer())
      .post('/api/app/sessions')
      .set('Idempotency-Key', randomUUID())
      .send({ loginId: LOGIN_ID, password: PASSWORD })
      .expect(200);
    const raw: unknown = response.headers['set-cookie'];
    cookie = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
  }

  /** ⛔ 원장은 트리거가 행 삭제를 막아 TRUNCATE 뿐이다 — 수불 스위트와 같은 이유다. */
  async function cleanup(): Promise<void> {
    await prisma.$executeRawUnsafe(
      `TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE`,
    );
    await prisma.$executeRawUnsafe(`
      DELETE FROM inventory.inventory_balance
       WHERE item_id IN (SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`
      DELETE FROM trace.lot_hold
       WHERE lot_id IN (SELECT lot_id FROM trace.lot WHERE lot_no LIKE '${PREFIX}%')`);
    await prisma.$executeRawUnsafe(`DELETE FROM trace.lot WHERE lot_no LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`);
    await prisma.$executeRawUnsafe(`DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`);
    const target = await prisma.app_user.findUnique({ where: { login_id: LOGIN_ID } });
    if (target) {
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
