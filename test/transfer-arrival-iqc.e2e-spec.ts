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

  describe('판정 확정', () => {
    it('⭐ 합격 확정하면 보류가 풀리고 LOT 을 쓸 수 있다', async () => {
      const { arrival } = await fx.arrivedAtOtherPlant(2);

      await fx.judge(arrival, 'ACCEPTED');

      const request = await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });
      expect(request).toMatchObject({ status_code: 'COMPLETED', overall_judgment_code: 'ACCEPTED' });
      expect(request.confirmed_at).not.toBeNull();
      for (const lot of await lotRows(arrival.lots.map((each) => each.lotId))) expect(lot).toMatchObject({ status_code: 'NORMAL', lot_hold: [] });
      await sendBack(arrival.lots[0], 201);
    });

    it('⭐ 불합격 확정하면 도착한 LOT 만 불량이 되고 부적합이 LOT 마다 선다 — 보낸 공장에 남은 같은 입하 LOT 의 LOT 은 그대로다', async () => {
      const { inbound, arrival } = await fx.arrivedAtOtherPlant(3, 2);

      await fx.judge(arrival, 'REJECTED');

      const [first, second, stayed] = await lotRows(inbound.lots.map((lot) => lot.lotId));
      expect(first.status_code).toBe('DEFECTIVE');
      expect(second.status_code).toBe('DEFECTIVE');
      expect(stayed).toMatchObject({ status_code: 'NORMAL', plant_id: fx.ids.plant, lot_hold: [] });
      const nc = await prisma.nonconformance.findFirstOrThrow({
        where: { inspection_request_id: BigInt(arrival.requestId) }, include: { nonconformance_lot: { orderBy: { lot_id: 'asc' } } },
      });
      expect(nc.status_code).toBe('PENDING_DECISION');
      expect(nc.nonconformance_lot.map((row) => [Number(row.lot_id), row.affected_qty.toNumber()])).toEqual(arrival.lots.map((lot) => [lot.lotId, 10]));
      await sendBack(arrival.lots[0], 400);
    });

    it('⭐ 쓰다 남은 LOT 이 넘어와 불합격하면 부적합 수량은 도착한 수량이다 — 그만큼 반송하면 끝난다', async () => {
      const inbound = await fx.closedInbound(1);
      await fx.judge(inbound, 'ACCEPTED');
      const [lot] = inbound.lots;
      await fx.putaway(lot.lotId, fx.ids.normalLocation);
      await fx.finalize(inbound.inboundLotId);
      // 10 가운데 3 을 보낸 공장에서 쓰고 남은 7 을 넘긴다.
      await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: await fx.goodsReceiptIdOf(lot.lotId), reasonCode: 'IQC_FAIL' }, [[lot, 3]], 201, { warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation });
      const sent = (await fx.sendToOtherPlant([lot], 201, 7)).body as { stockTransfer: { stockTransferId: number } };
      const arrived = (await fx.arrive(sent.stockTransfer.stockTransferId)).body as { inspectionRequests: { inspectionRequestId: number }[] };

      await fx.judge({ requestId: arrived.inspectionRequests[0].inspectionRequestId, lots: [lot] }, 'REJECTED', false, 7);

      const nc = await prisma.nonconformance.findFirstOrThrow({
        where: { inspection_request_id: BigInt(arrived.inspectionRequests[0].inspectionRequestId) }, include: { nonconformance_lot: true },
      });
      expect(nc.nonconformance_lot.map((row) => [Number(row.lot_id), row.affected_qty.toNumber()])).toEqual([[lot.lotId, 7]]);
      // 처분은 도착한 7 이 전부이고, 7 을 반송해 도착하면 남는 것이 없다.
      await fx.decide(nc.nonconformance_id, 'RETURN', 10, 409);
      const decided = (await fx.decide(nc.nonconformance_id, 'RETURN', 7)).body as { dispositionDecisionId: number };
      const returned = (await fx.returnToSender(decided.dispositionDecisionId, [lot], 201, {}, 7)).body as { stockTransfer: { stockTransferId: number } };
      await fx.arrive(returned.stockTransfer.stockTransferId);
      const listed = (await fx.session(request(app.getHttpServer()).get('/api/quality/incoming-rejections')).query({ itemId: Number(fx.ids.item), size: 100 }).expect(200)).body as
        { items: { nonconformanceId: number; rejectedQty: number; stageCode: string }[] };
      expect(listed.items.find((row) => row.nonconformanceId === Number(nc.nonconformance_id))).toMatchObject({ rejectedQty: 7, sentOutQty: 7, stageCode: 'DONE' });
    });

    it('보류 확정하면 LOT 은 검사 대기 그대로다', async () => {
      const { arrival } = await fx.arrivedAtOtherPlant(1);

      await fx.judge(arrival, 'HELD');

      expect(await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } }))
        .toMatchObject({ status_code: 'COMPLETED', overall_judgment_code: 'HELD' });
      const [lot] = await lotRows([arrival.lots[0].lotId]);
      expect(lot).toMatchObject({ status_code: 'INSPECTION_PENDING', lot_hold: [{ reason_code: 'INCOMING_INSPECTION_WAIT' }] });
    });

    it('보낸 공장에 남은 LOT 은 도착 검사 결과에 매칭할 수 없다', async () => {
      const { inbound, arrival } = await fx.arrivedAtOtherPlant(2, 1);

      const refused = await fx.session(request(app.getHttpServer()).post('/api/quality/inspection-results')).send({
        inspectionRequestId: arrival.requestId, heldQty: 0, uomId: Number(fx.ids.ea), inspectedAt: new Date().toISOString(), statusCode: 'DRAFT',
        inspectedQty: 10, acceptedQty: 0, rejectedQty: 10, overallJudgmentCode: 'REJECTED', matchedLotIds: [inbound.lots[1].lotId],
      }).expect(400);

      expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'matchedLotIds', code: 'INVALID' })]);
    });

    it('도착 검사를 결과 단위로 확정하려 하면 409 이고 아무것도 바뀌지 않는다', async () => {
      const { arrival } = await fx.arrivedAtOtherPlant(1);
      await fx.session(request(app.getHttpServer()).post('/api/quality/inspection-results')).send({
        inspectionRequestId: arrival.requestId, heldQty: 0, uomId: Number(fx.ids.ea), inspectedAt: new Date().toISOString(), statusCode: 'DRAFT',
        inspectedQty: 10, acceptedQty: 10, rejectedQty: 0, overallJudgmentCode: 'ACCEPTED', matchedLotIds: [arrival.lots[0].lotId],
      }).expect(201);
      const { inspection_result_id: resultId, version_no: version } = await prisma.inspection_result.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });

      await fx.session(request(app.getHttpServer()).post(`/api/quality/inspection-results/${String(resultId)}:confirm`)).set('If-Match', `W/"${String(version)}"`)
        .send({ overallJudgmentCode: 'ACCEPTED' }).expect(409);

      expect(await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } }))
        .toMatchObject({ overall_judgment_code: null, confirmed_at: null });
      expect((await lotRows([arrival.lots[0].lotId]))[0].status_code).toBe('INSPECTION_PENDING');
    });
  });

  describe('판정 확정 취소', () => {
    const requestRow = (requestId: number) => prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(requestId) } });

    it('⭐ 불합격 확정을 취소하면 LOT 이 검사 대기로 돌아가고 부적합이 취소된다', async () => {
      const { arrival } = await fx.arrivedAtOtherPlant(2);
      await fx.judge(arrival, 'REJECTED');

      await fx.cancelConfirm(arrival.requestId);

      expect(await requestRow(arrival.requestId)).toMatchObject({ status_code: 'IN_PROGRESS', overall_judgment_code: null, confirmed_at: null });
      for (const lot of await lotRows(arrival.lots.map((each) => each.lotId))) {
        expect(lot).toMatchObject({ status_code: 'INSPECTION_PENDING', lot_hold: [{ reason_code: 'INCOMING_INSPECTION_WAIT' }] });
      }
      const nc = await prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });
      expect(nc.status_code).toBe('CANCELLED');
    });

    it('합격 확정을 취소하면 보류가 다시 걸려 LOT 을 내보낼 수 없다', async () => {
      const { arrival } = await fx.arrivedAtOtherPlant(1);
      await fx.judge(arrival, 'ACCEPTED');

      await fx.cancelConfirm(arrival.requestId);

      const [lot] = await lotRows([arrival.lots[0].lotId]);
      expect(lot).toMatchObject({ status_code: 'INSPECTION_PENDING', lot_hold: [{ reason_code: 'INCOMING_INSPECTION_WAIT' }] });
      await sendBack(arrival.lots[0], 400);
    });

    it('⭐ 합격 뒤 LOT 의 재고가 움직였으면 409 STOCK_MOVED 이고 확정은 그대로다', async () => {
      const { arrival } = await fx.arrivedAtOtherPlant(2);
      await fx.judge(arrival, 'ACCEPTED');
      await sendBack(arrival.lots[1], 201);

      const refused = await fx.cancelConfirm(arrival.requestId, 409);

      const lotNo = (await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(arrival.lots[1].lotId) } })).lot_no;
      expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'STOCK_MOVED', lotNos: [lotNo] })]);
      expect(await requestRow(arrival.requestId)).toMatchObject({ status_code: 'COMPLETED', overall_judgment_code: 'ACCEPTED' });
    });
  });

  describe('도착 검사에서 막는 것', () => {
    it('도착 검사 부적합은 선별할 수 없고, 일부 수량만 처분할 수도 없다', async () => {
      const { arrival } = await fx.arrivedAtOtherPlant(2);
      await fx.judge(arrival, 'REJECTED');
      const nc = await prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });

      const sorted = await fx.session(request(app.getHttpServer()).post(`/api/quality/nonconformances/${String(nc.nonconformance_id)}/disposition-decisions`))
        .set('If-Match', `W/"${String(nc.version_no)}"`).send({ dispositionTypeCode: 'SORT', lotIds: [arrival.lots[0].lotId], goodQty: 8, defectQty: 2, reason: '선별' }).expect(400);
      const partial = await fx.decide(nc.nonconformance_id, 'RETURN', 10, 400);

      expect(sorted.body.errors).toEqual([expect.objectContaining({ field: 'dispositionTypeCode', message: '공장간 이동 도착 검사의 부적합은 선별할 수 없습니다.' })]);
      expect(partial.body.errors).toEqual([expect.objectContaining({ field: 'decisionQty', code: 'INVALID' })]);
      expect(await prisma.disposition_decision.count({ where: { nonconformance_id: nc.nonconformance_id } })).toBe(0);
      for (const lot of await lotRows(arrival.lots.map((each) => each.lotId))) expect(lot.status_code).toBe('DEFECTIVE');
    });

    it('도착 검사 부적합에 재작업 · 폐기 처분은 400 이다', async () => {
      const { arrival } = await fx.arrivedAtOtherPlant(2);
      await fx.judge(arrival, 'REJECTED');
      const nc = await prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });

      const refused = [await fx.decide(nc.nonconformance_id, 'REWORK', 20, 400), await fx.decide(nc.nonconformance_id, 'SCRAP', 20, 400)];

      for (const res of refused) {
        expect(res.body.errors).toEqual([expect.objectContaining({ field: 'dispositionTypeCode', message: '다른 공장에서 받은 자재의 부적합은 반품, 정상, 특채로만 처분합니다.' })]);
      }
      // 재작업이 저장되면 검사 의뢰가 다시 열리지 않아 LOT 이 검사 대기에 갇힌다 — 아무것도 바뀌지 않아야 한다.
      expect(await prisma.disposition_decision.count({ where: { nonconformance_id: nc.nonconformance_id } })).toBe(0);
      for (const lot of await lotRows(arrival.lots.map((each) => each.lotId))) expect(lot.status_code).toBe('DEFECTIVE');
    });

    it('도착 검사 반품 처분을 원천으로 한 공급사 반품 출고는 400 이다', async () => {
      const { inbound, arrival } = await fx.arrivedAtOtherPlant(2);
      await fx.judge(arrival, 'REJECTED');
      const nc = await prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });
      const decision = await fx.decide(nc.nonconformance_id, 'RETURN', 20);
      const there = await fx.otherPlant();

      const res = await fx.issue({
        issueTypeCode: 'SUPPLIER_RETURN', destinationTypeCode: 'PARTNER', destinationId: Number(inbound.supplierId), reasonCode: 'IQC_FAIL',
        sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: decision.body.dispositionDecisionId,
      }, arrival.lots.map((lot) => [lot, 10] as const), 400, there);

      expect(res.body.errors).toEqual([expect.objectContaining({ field: 'sourceDocumentId', message: '공장간 이동으로 받은 자재는 보낸 공장으로 반송합니다.' })]);
      expect(await prisma.goods_issue.count({ where: { source_document_type_code: 'DISPOSITION_DECISION', source_document_id: BigInt(decision.body.dispositionDecisionId) } })).toBe(0);
    });
  });
});
