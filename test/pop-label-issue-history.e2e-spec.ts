/**
 * POP 「라벨 발행 이력」(P-06-04 · 사용자 결정 2026-12-09) — 단말이 대상 없이 기간으로 자기 공장의 라벨 발행 기록을 읽는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';

const DAY = 86_400_000;
const PATH = '/api/app/document-issues';

describe('POP 라벨 발행 이력 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let pop: PopTerminal;
  const ids = { warehouse: 0n, otherPlant: 0n, otherWarehouse: 0n };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'PLH');
    await fx.setup();
    // 공정 플래그가 하나도 없는 단말 — 이 화면은 공정이 아니라 공장으로 가른다.
    pop = await fx.pop(`H-${fx.wip.next()}`, {});
    const w = fx.wip.ids;
    ids.warehouse = (await prisma.location.findUniqueOrThrow({ where: { location_id: w.location } })).warehouse_id;
    ids.otherPlant = (await prisma.plant.create({ data: {
      legal_entity_id: w.entity, business_unit_id: w.unit, plant_code: `PLH-${fx.run}-PL2`, plant_name: 'PLH 다른 공장', timezone_code: 'Asia/Ho_Chi_Minh',
    } })).plant_id;
    ids.otherWarehouse = (await prisma.warehouse.create({ data: {
      plant_id: ids.otherPlant, business_unit_id: w.unit, warehouse_code: `PLH-${fx.run}-WH2`, warehouse_name: 'PLH 다른 창고',
      warehouse_type_code: 'GENERAL', management_level_code: 'WAREHOUSE',
    } })).warehouse_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const ago = (days: number) => new Date(Date.now() - days * DAY);
  const location = async (warehouseId: bigint) => prisma.location.create({ data: {
    warehouse_id: warehouseId, location_code: `PLH-${fx.run}-Loc${fx.wip.next()}`, location_name: 'PLH 자리', location_type_code: 'DEFAULT',
  } });
  /** 관리웹 계정이 발행한 기록 한 줄 — 발행 시각을 골라 두려고 직접 넣는다. */
  const issued = async (type: string, target: { lotId: bigint } | { locationId: bigint }, at: Date, seq = 1): Promise<number> => {
    const lotId = 'lotId' in target ? target.lotId : null;
    const row = await prisma.document_issue_log.create({ data: {
      document_type_code: type, target_type_code: lotId === null ? 'LOCATION' : 'LOT', target_id: lotId ?? (target as { locationId: bigint }).locationId,
      lot_id: lotId, issue_seq: seq, reissue_reason_code: seq > 1 ? 'DAMAGED' : null, issued_by: fx.wip.ids.userId, issued_at: at, print_outcome_code: 'PENDING',
    } });
    return Number(row.document_issue_log_id);
  };
  type Row = { documentIssueLogId: number } & Record<string, unknown>;
  const history = (extra = '', from = ago(7), to = ago(0)) =>
    fx.asPop(fx.http().get(`${PATH}?issuedFrom=${from.toISOString()}&issuedTo=${to.toISOString()}&size=200${extra}`), pop);
  const rows = async (extra = '', from?: Date, to?: Date) => (await history(extra, from, to).expect(200)).body.items as Row[];
  /** 자기 공장의 자재 LOT · 생산 LOT · 위치에 한 줄씩 — 최신순으로 자재, 생산, 위치다. */
  const three = async () => {
    const material = await fx.materialLot();
    const { slots } = await fx.released('x_10', 100, 1);
    const place = await location(ids.warehouse);
    return {
      material, place,
      materialLabel: await issued('MATERIAL_LOT_LABEL', material, ago(1), 2),
      productionLabel: await issued('PRODUCTION_LOT_LABEL', { lotId: slots[0].lot_id }, ago(2)),
      locationLabel: await issued('LOCATION_LABEL', { locationId: place.location_id }, ago(3)),
    };
  };

  it('기간 안에 발행된 자기 공장의 라벨 3종만 최신순으로 내고, LOT 라벨에는 품목을 싣는다', async () => {
    const mine = await three();
    const otherLot = await prisma.lot.create({ data: {
      lot_no: `PLH-${fx.run}-OTHER`, item_id: fx.itemA, lot_type_code: 'MATERIAL', plant_id: ids.otherPlant, initial_qty: 10, uom_id: fx.uom,
      source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    const excluded = [
      await issued('MATERIAL_LOT_LABEL', mine.material, ago(30)), // 기간 밖
      await issued('IDENTIFICATION_TAG', mine.material, ago(1)), // 단말이 그리지 않는 종류
      await issued('MATERIAL_LOT_LABEL', { lotId: otherLot.lot_id }, ago(1)), // 다른 공장의 LOT
      await issued('LOCATION_LABEL', { locationId: (await location(ids.otherWarehouse)).location_id }, ago(1)), // 다른 공장의 위치
    ];
    const known = [mine.materialLabel, mine.productionLabel, mine.locationLabel, ...excluded];

    const items = (await rows()).filter((row) => known.includes(row.documentIssueLogId));
    expect(items.map((row) => row.documentIssueLogId)).toEqual([mine.materialLabel, mine.productionLabel, mine.locationLabel]);
    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } });
    expect(items[0]).toMatchObject({ lotNo: mine.material.lotNo, itemCode: item.item_code, itemName: item.item_name, issuedByName: 'PLH 검사' });
    expect(items[2]).toMatchObject({ lotNo: null, itemCode: null, itemName: null, target: { targetTypeCode: 'LOCATION' } });
    // 종류로 좁히면 그 종류만 남는다.
    const onlyLocation = (await rows('&documentTypeCode=LOCATION_LABEL')).filter((row) => known.includes(row.documentIssueLogId));
    expect(onlyLocation.map((row) => row.documentIssueLogId)).toEqual([mine.locationLabel]);
  });

  it('검색어는 LOT 번호 · 위치 코드의 일부를 대소문자 없이 찾고, % 는 글자 그대로 본다', async () => {
    const mine = await three();
    const found = async (q: string) => (await rows(`&q=${encodeURIComponent(q)}`)).map((row) => row.documentIssueLogId);

    expect(await found(mine.material.lotNo.slice(2).toLowerCase())).toEqual([mine.materialLabel]);
    expect(await found(mine.place.location_code.slice(2).toLowerCase())).toEqual([mine.locationLabel]);
    expect(await found('%')).toEqual([]);
  });

  it('기간이 없거나 92일을 넘으면 400 이고, 대상을 주는 조회와 관리웹 조회는 지금과 같다', async () => {
    const mine = await three();
    const old = await issued('MATERIAL_LOT_LABEL', mine.material, ago(200));

    await fx.asPop(fx.http().get(`${PATH}?size=200`), pop).expect(400);
    await history('', ago(93), ago(0)).expect(400);
    await history('', ago(92), ago(0)).expect(200);
    // 단말이 그리지 않는 종류를 묻는 것은 범위 밖이다.
    await history('&documentTypeCode=GOODS_ISSUE_QR').expect(401);
    // 대상 하나의 이력은 기간 없이 전부 읽는다 — 라벨 재발행 화면이 쓰는 조회다.
    const byTarget = await fx.asPop(fx.http().get(`${PATH}?targetTypeCode=LOT&targetId=${mine.material.lotId}`), pop).expect(200);
    expect((byTarget.body.items as Row[]).map((row) => row.documentIssueLogId)).toEqual([mine.materialLabel, old]);
    // 관리웹 계정은 기간 없이 읽고, 검색어는 받지 않는다.
    await fx.http().get(`${PATH}?size=1`).set('Cookie', fx.cookie).expect(200);
    await fx.http().get(`${PATH}?q=PLH`).set('Cookie', fx.cookie).expect(400);
  });
});
