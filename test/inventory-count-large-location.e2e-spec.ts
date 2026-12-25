/**
 * 위치를 나누지 않은 창고는 LOT 천 건이 위치 하나에 든다 — PDA 가 그 위치의 실사를 한 번에 저장하고 실사 전체의
 * 진행 건수를 읽는다(omf-mes-client#2815).
 * 실사만 지운다 — 실사 목록 시험(inventory-count)이 조건 없는 전체 목록을 센다. 나머지는 접두어로 갈린다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';

const PREFIX = 'ICLG';
const COUNTED_AT = '2026-12-25T02:59:00.000Z';
/** 1mb 본문에 드는 크기 — 줄마다 DB 를 따로 다녀오면 거래 제한(5초)을 넘는다. */
const LOTS = 5000;

describe('재고 실사 — 줄이 많은 위치 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let pda: string;
  let otherPlantPda: string;
  let workerNo: string;
  let countId: number;
  let locationId: number;
  let uomId: number;
  let itemId: number;
  let otherPlantLotId: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    await seed();
  });

  afterAll(async () => {
    await prisma.inventory_count_line.deleteMany({ where: { inventory_count_id: countId } });
    await prisma.inventory_count.deleteMany({ where: { inventory_count_id: countId } });
    await app.close();
  });

  it('다른 공장의 LOT 이 한 줄이라도 섞이면 401 이다', async () => {
    const [line] = await countLines();
    await save([counted(line, 10), { locationId, itemId, lotId: otherPlantLotId, countedQty: 1, uomId, countedAt: COUNTED_AT }]).expect(401);
  });

  it(`PDA 가 ${LOTS}줄짜리 위치를 한 번에 저장한다`, async () => {
    const lines = await countLines();
    // 열 줄에 하나는 장부(10)와 다르게 센다.
    const response = await save(lines.map((line, index) =>
      (index % 10 === 0 ? { ...counted(line, 9), varianceReasonCode: 'COUNT_ERROR' } : counted(line, 10)))).expect(200);
    expect(response.body.page.total).toBe(LOTS);
    expect(response.body.items.slice(0, 2)).toEqual([
      expect.objectContaining({ countedQty: 9, varianceQty: -1, varianceReasonCode: 'COUNT_ERROR', countedBy: null, countedAt: COUNTED_AT, counted: true }),
      expect.objectContaining({ countedQty: 10, varianceQty: 0, varianceReasonCode: null, countedBy: null, countedAt: COUNTED_AT, counted: true }),
    ]);
  }, 60_000);

  it('모든 줄을 차이 사유와 함께 다시 세어도 한 번에 저장한다', async () => {
    const lines = await countLines();
    const response = await save(lines.map((line) =>
      ({ ...counted(line, 8), varianceReasonCode: 'COUNT_ERROR', countedAt: '2026-12-25T03:10:00.000Z' }))).expect(200);
    expect(response.body.items[1]).toMatchObject({ countedQty: 8, varianceQty: -2, varianceReasonCode: 'COUNT_ERROR', countedAt: '2026-12-25T03:10:00.000Z' });
  }, 60_000);

  it('PDA 가 실사 상세에서 전체 진행 건수를 읽는다', async () => {
    const response = await detail(pda).expect(200);
    expect(response.body.summary).toMatchObject({
      plannedCount: LOTS,
      countedCount: LOTS,
      uncountedCount: 0,
      varianceCount: LOTS,
    });
  });

  it('다른 공장의 PDA 는 실사 상세를 읽지 못한다', async () => {
    await detail(otherPlantPda).expect(401);
  });

  function countLines() {
    return prisma.inventory_count_line.findMany({ where: { inventory_count_id: countId }, orderBy: { line_no: 'asc' } });
  }

  function counted(line: { inventory_count_line_id: bigint; lot_id: bigint | null }, countedQty: number) {
    return { inventoryCountLineId: Number(line.inventory_count_line_id), locationId, itemId, lotId: Number(line.lot_id), countedQty, uomId, countedAt: COUNTED_AT };
  }

  function save(lines: object[]): request.Test {
    return request(app.getHttpServer())
      .put(`/api/inventory/counts/${countId}/lines`)
      .set('Authorization', `Bearer ${pda}`)
      .set('X-Worker-No', workerNo)
      .set('Idempotency-Key', randomUUID())
      .send({ locationId, businessDate: '2026-12-25', occurredAt: '2026-12-25T03:00:00.000Z', lines });
  }

  function detail(token: string): request.Test {
    return request(app.getHttpServer())
      .get(`/api/inventory/counts/${countId}`)
      .set('Authorization', `Bearer ${token}`);
  }

  async function seed(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '큰 위치 법인', country_code: 'VN', timezone_code: 'Asia/Ho_Chi_Minh' },
    });
    const unit = await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '큰 위치 사업부' },
    });
    const [plant, otherPlant] = await Promise.all(['P1', 'P2'].map((code) => prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, plant_code: `${PREFIX}-${code}`, plant_name: `큰 위치 공장 ${code}`, timezone_code: 'Asia/Ho_Chi_Minh' },
    })));
    const warehouse = await prisma.warehouse.create({
      data: {
        plant_id: plant.plant_id, business_unit_id: unit.business_unit_id, warehouse_code: `${PREFIX}-WH`,
        warehouse_name: '위치를 나누지 않은 창고', warehouse_type_code: 'RAW', management_level_code: 'LOCATION',
      },
    });
    const location = await prisma.location.create({
      data: { warehouse_id: warehouse.warehouse_id, location_code: `${PREFIX}-ALL`, location_name: '창고 전체', location_type_code: 'BIN' },
    });
    locationId = Number(location.location_id);
    const uom = await prisma.uom.findFirstOrThrow();
    uomId = Number(uom.uom_id);
    const item = await prisma.item.create({
      data: { item_code: `${PREFIX}-ITEM`, item_name: '큰 위치 품목', item_type_code: 'RAW_MATERIAL', base_uom_id: uom.uom_id, lot_controlled: true, negative_stock_allowed: false },
    });
    itemId = Number(item.item_id);
    await prisma.lot.createMany({
      data: Array.from({ length: LOTS }, (_, index) => ({
        lot_no: `${PREFIX}-${String(index + 1).padStart(5, '0')}`, item_id: item.item_id, lot_type_code: 'MATERIAL', plant_id: plant.plant_id,
        initial_qty: 10, uom_id: uom.uom_id, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: 1, status_code: 'AVAILABLE',
      })),
    });
    const lots = await prisma.lot.findMany({ where: { item_id: item.item_id }, orderBy: { lot_id: 'asc' }, select: { lot_id: true } });
    otherPlantLotId = Number((await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-OTHER`, item_id: item.item_id, lot_type_code: 'MATERIAL', plant_id: otherPlant.plant_id,
        initial_qty: 10, uom_id: uom.uom_id, source_type_code: 'INBOUND_RECEIPT_LINE', source_id: 1, status_code: 'AVAILABLE',
      },
    })).lot_id);
    await prisma.inventory_balance.createMany({
      data: lots.map((lot) => ({
        legal_entity_id: entity.legal_entity_id, business_unit_id: unit.business_unit_id, plant_id: plant.plant_id,
        warehouse_id: warehouse.warehouse_id, location_id: location.location_id, item_id: item.item_id, lot_id: lot.lot_id,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: 10, uom_id: uom.uom_id,
      })),
    });
    const count = await prisma.inventory_count.create({
      data: {
        inventory_count_no: `${PREFIX}-001`, count_type_code: 'CYCLE', warehouse_id: warehouse.warehouse_id,
        planned_date: new Date('2026-12-25T00:00:00.000Z'), blind_count: false, status_code: 'IN_PROGRESS',
      },
    });
    countId = Number(count.inventory_count_id);
    await prisma.inventory_count_line.createMany({
      data: lots.map((lot, index) => ({
        inventory_count_id: count.inventory_count_id, line_no: index + 1, location_id: location.location_id, item_id: item.item_id,
        lot_id: lot.lot_id, system_qty: 10, counted_qty: 0, uom_id: uom.uom_id, counted_at: new Date('2026-12-25T00:00:00.000Z'), counted: false,
      })),
    });
    const worker = await prisma.worker.create({
      data: { worker_no: `${PREFIX}-W`, worker_name: '큰 위치 작업자', business_unit_id: unit.business_unit_id, plant_id: plant.plant_id, status_code: 'EMPLOYED' },
    });
    workerNo = worker.worker_no;
    pda = await terminalToken('PDA1', plant.plant_id);
    otherPlantPda = await terminalToken('PDA2', otherPlant.plant_id);
  }

  async function terminalToken(code: string, plantId: bigint): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${code}`, plant_id: plantId, terminal_type_code: 'MOBILE', status_code: 'RUNNING' },
    });
    return app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(plantId),
    });
  }
});
