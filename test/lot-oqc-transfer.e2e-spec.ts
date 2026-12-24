/**
 * 생산 창고 OQC 가 불합격·보류인 LOT 의 창고 이동 막기(PDA M-01-10 · 사용자 결정 2026-12-16) — `POST /logistics/stock-transfers`.
 * 재공창고에서 제품 창고로 이동 중인 LOT 의 OQC(사용자 결정 2026-12-24)도 여기서 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

describe('생산 창고 OQC 와 창고 이동 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;
  let inProcess: { warehouseId: bigint; locationId: bigint };
  const validateRefused = contractValidator('logistics-01자재창고.json', 'POST /logistics/stock-transfers', 409);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
    const plan = await prisma.inspection_plan.create({ data: {
      inspection_plan_code: `${f.run}-TRF`, inspection_plan_name: '선검사', inspection_type_code: 'OQC', item_id: f.ids.itemA,
    } });
    await prisma.inspection_plan_version.create({ data: {
      inspection_plan_id: plan.inspection_plan_id, plan_version: 1, sampling_method_code: 'FULL', status_code: 'CONFIRMED',
      effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
    const warehouse = await prisma.warehouse.create({ data: {
      plant_id: f.ids.plant, business_unit_id: f.ids.unit, warehouse_code: `${f.run}-IPW`, warehouse_name: '재공창고',
      warehouse_type_code: 'IN_PROCESS', management_level_code: 'WAREHOUSE',
    } });
    const whole = await prisma.location.findFirstOrThrow({ where: { warehouse_id: warehouse.warehouse_id, system_role_code: 'WAREHOUSE_WHOLE' } });
    inProcess = { warehouseId: warehouse.warehouse_id, locationId: whole.location_id };
  }, 120_000);

  afterAll(async () => {
    // 같은 공장을 쓰는 다른 묶음의 W/O 배포가 이 재공창고를 고르지 않게 끈다.
    await prisma.warehouse.update({ where: { warehouse_id: inProcess.warehouseId }, data: { is_active: false } });
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_code: { startsWith: `${f.run}-` } }, data: { is_active: false } });
    await app.close();
  });

  async function makeLot(parent?: number) {
    const lot = await f.lot({ balances: [{ warehouse: 'wh1', qty: 25 }] });
    await prisma.lot.update({
      where: { lot_id: BigInt(lot.lotId) },
      data: { lot_type_code: 'PRODUCTION', ...(parent === undefined ? {} : { parent_lot_id: BigInt(parent), source_type_code: 'LOT_SPLIT', source_id: BigInt(parent) }) },
    });
    return lot;
  }
  const judge = (lotId: number, overallJudgmentCode: string) =>
    f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), f.pop).send({
      lotId, overallJudgmentCode, inspectedAt: '2026-12-16T03:00:00.000Z', reinspectionReasonCode: 'REMEASURE',
    });
  const transfer = (to: 'wh2' | 'defect' | 'rework', ...lotIds: number[]) =>
    f.asTerminal(f.http().post('/api/logistics/stock-transfers').set('Idempotency-Key', randomUUID()), f.pda).send({
      transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(f.ids.unit), toBusinessUnitId: Number(f.ids.unit),
      fromWarehouseId: Number(f.ids.wh1), toWarehouseId: Number(f.ids[to]), businessDate: '2026-12-16', occurredAt: '2026-12-16T04:00:00.000Z',
      lines: lotIds.map((lotId) => ({
        itemId: Number(f.ids.itemA), lotId, requestedQty: 25, uomId: Number(f.ids.uom),
        fromLocationId: Number(f.ids.loc1a), toLocationId: Number({ wh2: f.ids.loc2, defect: f.ids.locDefect, rework: f.ids.locRework }[to]),
      })),
    });
  const transfersOf = (lotId: number) => prisma.stock_transfer_line.count({ where: { lot_id: BigInt(lotId) } });

  it('합격한 LOT 과 검사하지 않은 LOT 은 다른 창고로 옮긴다', async () => {
    const accepted = await makeLot();
    const unchecked = await makeLot();
    await judge(accepted.lotId, 'ACCEPTED').expect(201);

    await transfer('wh2', accepted.lotId, unchecked.lotId).expect(201);
  });

  it.each(['REJECTED', 'HELD'])('%s 인 LOT 은 409 이고 불량창고로는 옮긴다', async (judgment) => {
    const lot = await makeLot();
    const clean = await makeLot();
    await judge(lot.lotId, judgment).expect(201);

    const { body } = await transfer('wh2', clean.lotId, lot.lotId).expect(409);

    expect(validateRefused(body)).toBe(true);
    expect(body.code).toBe('LOT_OQC_NOT_PASSED');
    expect(body.message).toContain(`(${lot.lotNo})`);
    expect(await transfersOf(clean.lotId)).toBe(0);
    await transfer('defect', lot.lotId).expect(201);
  });

  it.each(['REJECTED', 'HELD'])('%s 인 LOT 은 재작업창고로도 옮긴다 (omf-all-around#523 · #528)', async (judgment) => {
    const lot = await makeLot();
    await judge(lot.lotId, judgment).expect(201);

    await transfer('rework', lot.lotId).expect(201);
    expect(await transfersOf(lot.lotId)).toBe(1);
  });

  it('보류 뒤 다시 합격하면 옮긴다', async () => {
    const { lotId } = await makeLot();
    await judge(lotId, 'HELD').expect(201);
    await judge(lotId, 'ACCEPTED').expect(201);

    await transfer('wh2', lotId).expect(201);
  });

  it('LOT 이 정상으로 돌아와도 OQC 를 다시 합격하기 전에는 막는다', async () => {
    const { lotId } = await makeLot();
    await judge(lotId, 'REJECTED').expect(201);
    await prisma.lot.update({ where: { lot_id: BigInt(lotId) }, data: { status_code: 'NORMAL' } });

    expect((await transfer('wh2', lotId).expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');
    await judge(lotId, 'ACCEPTED').expect(201);
    await transfer('wh2', lotId).expect(201);
  });

  it('불합격한 LOT 에서 나눈 LOT 도 막는다', async () => {
    const root = await makeLot();
    await judge(root.lotId, 'REJECTED').expect(201);
    const child = await makeLot(root.lotId);

    expect((await transfer('wh2', child.lotId).expect(409)).body.message).toContain(child.lotNo);
  });

  it('판정 저장이 먼저 LOT 을 잡고 있으면 이동은 그 판정을 기다렸다가 막힌다', async () => {
    const { lotId } = await makeLot();
    const { body } = await judge(lotId, 'ACCEPTED').expect(201);
    let moving!: Promise<{ status: number; body: { code?: string } }>;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${BigInt(lotId)} FOR UPDATE`;
      moving = Promise.resolve(transfer('wh2', lotId));
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      await tx.inspection_result.update({ where: { inspection_result_id: BigInt(body.inspectionResultId) }, data: { overall_judgment_code: 'REJECTED' } });
    });

    const refused = await moving;
    expect([refused.status, refused.body.code]).toEqual([409, 'LOT_OQC_NOT_PASSED']);
  });

  describe('재공창고에서 제품 창고로 이동 중 (사용자 결정 2026-12-24)', () => {
    /** 재공창고에 25 가 있는 생산 LOT 을 `to` 로 반출한다 — 도착 확정은 아직이다. */
    async function leaving(to: 'wh2' | 'defect' = 'wh2') {
      const lot = await makeLot();
      await prisma.inventory_balance.updateMany({
        where: { lot_id: BigInt(lot.lotId) }, data: { warehouse_id: inProcess.warehouseId, location_id: inProcess.locationId },
      });
      const { body } = await f.asTerminal(f.http().post('/api/logistics/stock-transfers').set('Idempotency-Key', randomUUID()), f.pda).send({
        transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(f.ids.unit), toBusinessUnitId: Number(f.ids.unit),
        fromWarehouseId: Number(inProcess.warehouseId), toWarehouseId: Number(f.ids[to]), businessDate: '2026-12-16', occurredAt: '2026-12-16T04:00:00.000Z',
        lines: [{
          itemId: Number(f.ids.itemA), lotId: lot.lotId, requestedQty: 25, uomId: Number(f.ids.uom),
          fromLocationId: Number(inProcess.locationId), toLocationId: Number(to === 'wh2' ? f.ids.loc2 : f.ids.locDefect),
        }],
      }).expect(201);
      return { ...lot, transferId: body.stockTransfer.stockTransferId as number, lineId: body.lines[0].stockTransferLineId as number };
    }
    const arrive = (made: { transferId: number; lineId: number }, receivedQty = 25) =>
      f.asTerminal(f.http().post(`/api/logistics/stock-transfers/${made.transferId}:arrive`).set('Idempotency-Key', randomUUID()), f.pda).send({
        businessDate: '2026-12-16', occurredAt: '2026-12-16T05:00:00.000Z', lines: [{ stockTransferLineId: made.lineId, receivedQty }],
      });
    const look = async (lotNo: string) =>
      (await f.asTerminal(f.http().get('/api/quality/lot-oqc-inspections:lookup').query({ lotNo }), f.pop).expect(200)).body;

    it('도착 확정 전에도 입고 전 수량으로 판정하고, 도착하면 창고 재고로 옮겨 세어 겹치지 않는다', async () => {
      const lot = await leaving();

      expect(await look(lot.lotNo)).toMatchObject({ blockedCode: null, stocks: [], receivableQty: 25 });
      const { body } = await judge(lot.lotId, 'ACCEPTED').expect(201);
      const result = await prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(body.inspectionResultId) } });
      expect(Number(result.accepted_qty)).toBe(25);

      await arrive(lot).expect(200);
      expect(await look(lot.lotNo)).toMatchObject({ blockedCode: null, stocks: [{ warehouseId: Number(f.ids.wh2), qty: 25 }], receivableQty: 0 });
    });

    it('덜 받은 이동의 나머지는 입고 전 수량이 아니다', async () => {
      const lot = await leaving();
      await arrive(lot, 20).expect(200);

      expect(await look(lot.lotNo)).toMatchObject({ stocks: [{ qty: 20 }], receivableQty: 0 });
    });

    it.each(['REJECTED', 'HELD'])('이동 중에 %s 여도 도착 확정은 받고, 그 뒤 다른 제품 창고로는 못 옮긴다', async (judgment) => {
      const lot = await leaving();
      await judge(lot.lotId, judgment).expect(201);

      await arrive(lot).expect(200);

      const move = (to: 'wh1' | 'rework') => f.asTerminal(f.http().post('/api/logistics/stock-transfers').set('Idempotency-Key', randomUUID()), f.pda).send({
        transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(f.ids.unit), toBusinessUnitId: Number(f.ids.unit),
        fromWarehouseId: Number(f.ids.wh2), toWarehouseId: Number(f.ids[to]), businessDate: '2026-12-16', occurredAt: '2026-12-16T06:00:00.000Z',
        lines: [{
          itemId: Number(f.ids.itemA), lotId: lot.lotId, requestedQty: 25, uomId: Number(f.ids.uom),
          fromLocationId: Number(f.ids.loc2), toLocationId: Number(to === 'wh1' ? f.ids.loc1a : f.ids.locRework),
        }],
      });
      expect((await move('wh1').expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');
      await move('rework').expect(201);
    });

    it('제품 창고끼리 이동 중이거나 불량창고로 이동 중이면 지금처럼 NO_STOCK 이다', async () => {
      const shipped = await makeLot();
      await transfer('wh2', shipped.lotId).expect(201);
      const toDefect = await leaving('defect');

      expect(await look(shipped.lotNo)).toMatchObject({ blockedCode: 'NO_STOCK', receivableQty: 0 });
      expect(await look(toDefect.lotNo)).toMatchObject({ blockedCode: 'NO_STOCK', receivableQty: 0 });
      expect((await judge(shipped.lotId, 'ACCEPTED').expect(409)).body.code).toBe('NO_STOCK');
    });
  });
});
