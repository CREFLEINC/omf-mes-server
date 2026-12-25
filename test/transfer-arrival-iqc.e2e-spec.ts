/**
 * 공장간 이동 도착 검사(사용자 결정 2026-12-25) — 다른 공장에서 온 자재를 받는 공장이 「도착 한 건의 품목마다 한 번」 수입검사한다.
 * LOT 의 입하 LOT(보낸 공장의 원래 입하)은 그대로 두고, 검사 의뢰가 LOT 묶음을 직접 가리킨다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'TAIQ';

describe('공장간 이동 도착 검사 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, PREFIX);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  const lotRows = (lotIds: number[]) => prisma.lot.findMany({
    where: { lot_id: { in: lotIds.map(BigInt) } }, orderBy: { lot_id: 'asc' },
    select: { plant_id: true, status_code: true, inbound_lot_id: true, lot_hold: { where: { released_at: null }, select: { reason_code: true } } },
  });
  const arrivalRequests = (stockTransferId: number) => prisma.inspection_request.findMany({
    where: { stock_transfer_id: BigInt(stockTransferId) }, include: { inspection_request_lot: { orderBy: { lot_id: 'asc' } } },
  });
  /** 받는 공장 창고의 LOT 을 통째로 보낸 공장으로 되보낸다 — 정상이고 보류가 없어야 나간다(피킹 · 생산 투입 출고와 같은 조건). */
  const sendBack = async (lot: { lotId: number }, status: number) => {
    const far = await fx.otherPlant();
    return fx.session(request(app.getHttpServer()).post('/api/logistics/stock-transfers')).set('X-Worker-No', `${PREFIX}-W1`).send({
      transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(fx.ids.unit), toBusinessUnitId: Number(fx.ids.unit),
      fromWarehouseId: Number(far.warehouseId), toWarehouseId: Number(fx.ids.normal), businessDate: fx.day, occurredAt: new Date().toISOString(),
      lines: [{ itemId: Number(fx.ids.item), lotId: lot.lotId, requestedQty: 10, uomId: Number(fx.ids.ea), fromLocationId: Number(far.locationId), toLocationId: Number(fx.ids.normalLocation) }],
    }).expect(status);
  };

  describe('도착 확정', () => {
    it('⭐ 도착 처리하면 품목마다 수입검사 의뢰가 하나 서고 LOT 이 검사 대기로 묶인다', async () => {
      const { inbound, stockTransferId } = await fx.sentToOtherPlant(2);
      const far = await fx.otherPlant();
      const lotIds = inbound.lots.map((lot) => lot.lotId);

      const arrived = await fx.arrive(stockTransferId);

      const requests = await arrivalRequests(stockTransferId);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        inspection_type_code: 'IQC', target_type_code: 'TRANSFER_ARRIVAL', target_id: BigInt(stockTransferId), status_code: 'REQUESTED',
        item_id: fx.ids.item, inbound_lot_id: null, lot_id: null,
      });
      expect(requests[0].inspection_plan_version_id).not.toBeNull();
      expect(requests[0].target_qty.toNumber()).toBe(20);
      expect(requests[0].inspection_request_lot.map((row) => Number(row.lot_id))).toEqual(lotIds);
      expect(arrived.body.inspectionRequests).toEqual([{
        inspectionRequestId: Number(requests[0].inspection_request_id), inspectionRequestNo: requests[0].inspection_request_no,
        itemId: Number(fx.ids.item), lotCount: 2,
      }]);
      // 재고는 도착 창고에 들어와 있고, LOT 은 받는 공장 소속 · 검사 대기 · 수입검사 대기 보류다. 원래 입하 LOT 연결은 그대로다.
      expect(await fx.stockOf(lotIds[0])).toEqual([['far', 'NORMAL', 10]]);
      for (const lot of await lotRows(lotIds)) {
        expect(lot).toMatchObject({ plant_id: far.plantId, status_code: 'INSPECTION_PENDING', inbound_lot_id: BigInt(inbound.inboundLotId) });
        expect(lot.lot_hold).toEqual([{ reason_code: 'INCOMING_INSPECTION_WAIT' }]);
      }
      // 받는 공장의 IQC 담당자에게 도착 한 건에 한 번 알린다.
      expect(await prisma.notification_event.count({
        where: { event_type_code: 'IQC_INSPECTION_REQUESTED', aggregate_type_code: 'STOCK_TRANSFER', aggregate_id: BigInt(stockTransferId) },
      })).toBe(1);
    });

    it('검사 대기인 도착 LOT 은 보류에 걸려 내보낼 수 없다', async () => {
      const { inbound, stockTransferId } = await fx.sentToOtherPlant(1);
      await fx.arrive(stockTransferId);

      const refused = await sendBack(inbound.lots[0], 400);

      expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'STATE_LOCKED' })]);
      expect(await fx.stockOf(inbound.lots[0].lotId)).toEqual([['far', 'NORMAL', 10]]);
    });

    it('안 받은 LOT 은 의뢰에 들어가지 않고 보낸 공장 소속 그대로다', async () => {
      const { inbound, stockTransferId } = await fx.sentToOtherPlant(2);
      const far = await fx.otherPlant();

      await fx.arrive(stockTransferId, [10, 0]);

      const [request] = await arrivalRequests(stockTransferId);
      expect(request.inspection_request_lot.map((row) => Number(row.lot_id))).toEqual([inbound.lots[0].lotId]);
      expect(request.target_qty.toNumber()).toBe(10);
      const [got, left] = await lotRows(inbound.lots.map((lot) => lot.lotId));
      expect(got).toMatchObject({ plant_id: far.plantId, status_code: 'INSPECTION_PENDING' });
      expect(left).toMatchObject({ plant_id: fx.ids.plant, status_code: 'NORMAL', lot_hold: [] });
    });

    it('수입검사 대상이 아닌 품목은 의뢰 없이 바로 쓴다', async () => {
      const { inbound, stockTransferId } = await fx.sentToOtherPlant(1);
      await prisma.item.update({ where: { item_id: fx.ids.item }, data: { inspection_required: false } });
      try {
        const arrived = await fx.arrive(stockTransferId);

        expect(arrived.body.inspectionRequests).toEqual([]);
        expect(await arrivalRequests(stockTransferId)).toEqual([]);
        expect((await lotRows([inbound.lots[0].lotId]))[0]).toMatchObject({ status_code: 'NORMAL', lot_hold: [] });
        await sendBack(inbound.lots[0], 201);
      } finally {
        await prisma.item.update({ where: { item_id: fx.ids.item }, data: { inspection_required: true } });
      }
    });

    it('같은 이동을 다시 도착 처리하면 400 이고 의뢰가 둘 서지 않는다', async () => {
      const { stockTransferId } = await fx.sentToOtherPlant(1);
      await fx.arrive(stockTransferId);

      await fx.arrive(stockTransferId, undefined, 400);

      expect(await arrivalRequests(stockTransferId)).toHaveLength(1);
    });

    it('보낸 공장의 입하 LOT 은 최종 마감 그대로이고 그 수입검사 의뢰도 그대로다', async () => {
      const { inbound, stockTransferId } = await fx.sentToOtherPlant(1);

      await fx.arrive(stockTransferId);

      const inboundLot = await prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(inbound.inboundLotId) } });
      expect(inboundLot).toMatchObject({ status_code: 'FINALIZED', plant_id: fx.ids.plant });
      const original = await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(inbound.requestId) } });
      expect(original).toMatchObject({ status_code: 'COMPLETED', overall_judgment_code: 'ACCEPTED', stock_transfer_id: null });
    });

    it('같은 공장 안의 이동은 의뢰를 세우지 않는다', async () => {
      const inbound = await fx.closedInbound(1);
      await fx.judge(inbound, 'ACCEPTED');
      await fx.putaway(inbound.lots[0].lotId, fx.ids.normalLocation);
      const moved = await fx.sendWithinPlant(inbound.lots);

      const arrived = await fx.arrive(moved.body.stockTransfer.stockTransferId);

      expect(arrived.body.inspectionRequests).toBeUndefined();
      expect(await arrivalRequests(moved.body.stockTransfer.stockTransferId)).toEqual([]);
      expect((await lotRows([inbound.lots[0].lotId]))[0]).toMatchObject({ status_code: 'NORMAL', lot_hold: [] });
    });
  });
});
