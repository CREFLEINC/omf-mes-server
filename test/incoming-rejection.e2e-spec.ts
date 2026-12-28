/**
 * 「불합격 처리 이력」(사용자 결정 2026-12-25) — 수입검사에서 불합격한 건 하나가 한 줄이고, 처분 · 반품(반송) · 교환이 어디까지 갔는지를 본다.
 * 준비물의 `plant` 가 공급사에서 자재를 받는 공장, `otherPlant()` 가 그 자재를 넘겨받는 공장이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'INRJ';

describe('불합격 처리 이력 (e2e)', () => {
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

  type Row = Record<string, unknown> & { nonconformanceId: number; stageCode: string };
  const list = async (query: Record<string, unknown> = {}) =>
    (await fx.session(fx.http.get('/api/quality/incoming-rejections')).query({ itemId: Number(fx.ids.item), size: 100, ...query }).expect(200)).body as { items: Row[]; page: { total: number } };
  const rowOf = async (nonconformanceId: bigint | number): Promise<Row> => {
    const found = (await list()).items.find((row) => row.nonconformanceId === Number(nonconformanceId));
    if (found === undefined) throw new Error('목록에 없는 건');
    return found;
  };
  const idOf = (response: { body: unknown }, key: string) => (response.body as Record<string, number>)[key];
  const transferIdOf = (response: { body: unknown }) => (response.body as { stockTransfer: { stockTransferId: number } }).stockTransfer.stockTransferId;

  it('⭐ 공급사 입하 · 공장간 도착 · 돌아온 불량이 한 목록에 나오고 서로 이어져 보인다', async () => {
    const far = await fx.otherPlant();
    const supplied = await fx.rejectedInDefectWarehouse(1);
    const moved = await fx.returnDecided(1);
    const returnId = transferIdOf(await fx.returnToSender(moved.decisionId, moved.arrival.lots));
    await fx.arrive(returnId);
    const home = await prisma.nonconformance.findFirstOrThrow({ where: { return_stock_transfer_id: BigInt(returnId) } });
    const original = await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: moved.nonconformanceId } });
    // 수입검사와 무관한 부적합은 이 목록에 없다.
    const unrelated = await prisma.nonconformance.create({
      data: { nonconformance_no: `${PREFIX}-NC-ETC`, item_id: fx.ids.item, severity_code: 'MAJOR', description: '공정 부적합', status_code: 'PENDING_DECISION', opened_at: new Date() },
    });

    expect(await rowOf(supplied.nonconformanceId)).toMatchObject({
      originCode: 'SUPPLIER', plantId: Number(fx.ids.plant), supplierId: Number(supplied.supplierId), inboundLotId: supplied.inboundLotId,
      fromPlantId: null, stockTransferId: null, itemId: Number(fx.ids.item), rejectedQty: 10, decidedQty: 0, dispositions: [], linked: [],
    });
    expect(await rowOf(moved.nonconformanceId)).toMatchObject({
      originCode: 'TRANSFER', plantId: Number(far.plantId), fromPlantId: Number(fx.ids.plant), supplierId: null, inboundLotId: null, rejectedQty: 10,
      dispositions: [expect.objectContaining({ dispositionDecisionId: moved.decisionId, dispositionTypeCode: 'RETURN', returnMethodCode: 'INTERPLANT_RETURN', decisionQty: 10 })],
      linked: [{ relationCode: 'RETURNED_AS', nonconformanceId: Number(home.nonconformance_id), nonconformanceNo: home.nonconformance_no }],
    });
    expect((await rowOf(moved.nonconformanceId)).stockTransferId).not.toBe(returnId);
    expect(await rowOf(home.nonconformance_id)).toMatchObject({
      originCode: 'RETURNED', plantId: Number(fx.ids.plant), fromPlantId: Number(far.plantId), stockTransferId: returnId, supplierId: null, rejectedQty: 10,
      linked: [{ relationCode: 'RETURNED_FROM', nonconformanceId: Number(original.nonconformance_id), nonconformanceNo: original.nonconformance_no }],
    });
    expect((await list()).items.map((row) => row.nonconformanceId)).not.toContain(Number(unrelated.nonconformance_id));
  });

  it('⭐ 공급사 교환 — 처분 대기 → 처리 대기 → 교환 대기 → 끝', async () => {
    const rejected = await fx.rejectedInDefectWarehouse(1);
    const stage = async () => { const row = await rowOf(rejected.nonconformanceId); return [row.stageCode, row.sentOutQty, row.replacedQty]; };
    expect(await stage()).toEqual(['AWAITING_DISPOSITION', 0, 0]);

    const decisionId = idOf(await fx.decide(rejected.nonconformanceId, 'RETURN', 10, 201, { returnPlanCode: 'EXCHANGE' }), 'dispositionDecisionId');
    expect(await stage()).toEqual(['AWAITING_EXECUTION', 0, 0]);

    await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });
    expect(await stage()).toEqual(['AWAITING_REPLACEMENT', 10, 0]);

    // 같은 공급사의 다음 입하가 마감되면 교환품으로 이어진다.
    await fx.closedInbound(1, { supplierId: rejected.supplierId });
    expect(await stage()).toEqual(['DONE', 10, 10]);
    expect((await rowOf(rejected.nonconformanceId)).dispositions).toEqual([
      { dispositionDecisionId: decisionId, dispositionTypeCode: 'RETURN', decisionQty: 10, returnPlanCode: 'EXCHANGE', returnMethodCode: 'SUPPLIER_RETURN', sentQty: 10, replacedQty: 10 },
    ]);
  });

  it('「반품만」은 다 내보내면 끝이다 — 일부만 나갔으면 처리 대기다', async () => {
    const rejected = await fx.rejectedInDefectWarehouse(2);
    const decisionId = idOf(await fx.decide(rejected.nonconformanceId, 'RETURN', 20, 201, { returnPlanCode: 'RETURN_ONLY' }), 'dispositionDecisionId');
    await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });
    expect(await rowOf(rejected.nonconformanceId)).toMatchObject({ stageCode: 'AWAITING_EXECUTION', rejectedQty: 20, decidedQty: 20, sentOutQty: 10 });

    await fx.supplierReturn(rejected, [[rejected.lots[1], 10]], { decisionId });
    expect(await rowOf(rejected.nonconformanceId)).toMatchObject({ stageCode: 'DONE', sentOutQty: 20, replacedQty: 0 });

    // 등록만 하고 전기하지 않은 반품 출고는 아직 나간 것이 아니다.
    const waiting = await fx.rejectedInDefectWarehouse(1);
    const pending = idOf(await fx.decide(waiting.nonconformanceId, 'RETURN', 10, 201, { returnPlanCode: 'RETURN_ONLY' }), 'dispositionDecisionId');
    await fx.supplierReturn(waiting, [[waiting.lots[0], 10]], { decisionId: pending }, 201, { postImmediately: false });
    expect(await rowOf(waiting.nonconformanceId)).toMatchObject({ stageCode: 'AWAITING_EXECUTION', sentOutQty: 0 });
  });

  it('폐기는 폐기 출고까지, 정상은 재고 재등록까지 가야 끝이다 — 폐기는 내보낸 수량에 세지 않는다', async () => {
    const scrapped = await fx.rejectedInDefectWarehouse(1);
    const scrap = idOf(await fx.decide(scrapped.nonconformanceId, 'SCRAP', 10), 'dispositionDecisionId');
    expect((await rowOf(scrapped.nonconformanceId)).stageCode).toBe('AWAITING_EXECUTION');
    await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL' }, [[scrapped.lots[0], 10]]);
    expect(await rowOf(scrapped.nonconformanceId)).toMatchObject({ stageCode: 'DONE', sentOutQty: 0 });

    const kept = await fx.rejectedInDefectWarehouse(1);
    const normal = idOf(await fx.decide(kept.nonconformanceId, 'NORMAL', 10), 'dispositionDecisionId');
    expect((await rowOf(kept.nonconformanceId)).stageCode).toBe('AWAITING_EXECUTION');
    await fx.reinstate(kept.lots[0].lotId, normal, 10, 201, 'RETEST_PASS');
    expect((await rowOf(kept.nonconformanceId)).stageCode).toBe('DONE');
  });

  it('창고에 넣지 않고 폐기한 LOT 은 처분만으로 끝이다 — 넣은 LOT 의 폐기 출고만 기다린다(omf-all-around#530)', async () => {
    const rejectedWith = async (putaway: number) => {
      const inbound = await fx.closedInbound(2);
      await fx.judge(inbound, 'REJECTED');
      for (const lot of inbound.lots.slice(0, putaway)) await fx.putaway(lot.lotId, fx.ids.defectLocation);
      const nc = await prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(inbound.requestId) } });
      return { lots: inbound.lots, nonconformanceId: nc.nonconformance_id };
    };
    const pendingOf = async (nonconformanceId: bigint) =>
      ((await fx.session(fx.http.get('/api/quality/disposition-decisions')).query({ itemId: Number(fx.ids.item), actionPending: true, size: 100 }).expect(200))
        .body as { items: { nonconformanceId: number }[] }).items.some((row) => row.nonconformanceId === Number(nonconformanceId));
    const none = await rejectedWith(0);
    await fx.decide(none.nonconformanceId, 'SCRAP', 20);
    expect((await rowOf(none.nonconformanceId)).stageCode).toBe('DONE');
    expect(await pendingOf(none.nonconformanceId)).toBe(false);

    const one = await rejectedWith(1);
    const scrap = idOf(await fx.decide(one.nonconformanceId, 'SCRAP', 20), 'dispositionDecisionId');
    expect((await rowOf(one.nonconformanceId)).stageCode).toBe('AWAITING_EXECUTION');
    expect(await pendingOf(one.nonconformanceId)).toBe(true);
    await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL' }, [[one.lots[0], 10]]);
    expect((await rowOf(one.nonconformanceId)).stageCode).toBe('DONE');
    expect(await pendingOf(one.nonconformanceId)).toBe(false);
  });

  it('⭐ 공장간 교환 — 반송해야 교환 대기가 되고, 보낸 공장에서 다시 와야 끝이다', async () => {
    const moved = await fx.returnDecided(1, 'EXCHANGE');
    const stage = async () => { const row = await rowOf(moved.nonconformanceId); return [row.stageCode, row.sentOutQty, row.replacedQty]; };
    expect(await stage()).toEqual(['AWAITING_EXECUTION', 0, 0]);

    await fx.returnToSender(moved.decisionId, moved.arrival.lots);
    expect(await stage()).toEqual(['AWAITING_REPLACEMENT', 10, 0]);

    const { stockTransferId } = await fx.sentToOtherPlant(1);
    await fx.arrive(stockTransferId);
    expect(await stage()).toEqual(['DONE', 10, 10]);
  });

  describe('한 건의 이력', () => {
    type Event = { eventCode: string; documentTypeCode: string; documentId: number; documentNo: string | null; detailCode: string | null; occurredAt: string; qty: number; byName: string | null };
    const detailOf = async (nonconformanceId: bigint | number) =>
      (await fx.session(fx.http.get(`/api/quality/incoming-rejections/${String(nonconformanceId)}`)).expect(200)).body as { rejection: Row; events: Event[] };
    const brief = (events: Event[]) => events.map((event) => [event.eventCode, event.documentTypeCode, event.qty]);

    it('⭐ 공급사 교환 — 불합격 · 처분 · 반품 출고 · 교환품 도착이 차례로 보인다', async () => {
      const rejected = await fx.rejectedInDefectWarehouse(1);
      const decisionId = idOf(await fx.decide(rejected.nonconformanceId, 'RETURN', 10, 201, { returnPlanCode: 'EXCHANGE' }), 'dispositionDecisionId');
      const issued = await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });
      const issueId = (issued.body as { goodsIssue: { goodsIssueId: number } }).goodsIssue.goodsIssueId;
      const again = await fx.closedInbound(1, { supplierId: rejected.supplierId });

      const { rejection, events } = await detailOf(rejected.nonconformanceId);

      expect(rejection).toMatchObject({ nonconformanceId: Number(rejected.nonconformanceId), stageCode: 'DONE', replacedQty: 10 });
      expect(brief(events)).toEqual([
        ['REJECTED', 'INSPECTION_REQUEST', 10], ['DISPOSITION_DECIDED', 'DISPOSITION_DECISION', 10], ['SUPPLIER_RETURN_ISSUED', 'GOODS_ISSUE', 10], ['REPLACEMENT_RECEIVED', 'INBOUND_LOT', 10],
      ]);
      expect(events.map((event) => event.documentId)).toEqual([rejected.requestId, decisionId, issueId, again.inboundLotId]);
      expect(events[1]).toMatchObject({ detailCode: 'RETURN:EXCHANGE', documentNo: null, byName: expect.any(String) });
      expect(events[2].documentNo).toEqual(expect.any(String));

      // 교환품 표시를 고쳐도 「교환품 도착」 일시는 그 입하를 마감한 때 그대로다 — 수량만 바뀐다.
      const closedAt = (await prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(again.inboundLotId) } })).received_closed_at;
      expect(events[3].occurredAt).toBe(closedAt?.toISOString());
      await fx.setReplacements(again.inboundLotId, [[issueId, 4]]);
      expect((await detailOf(rejected.nonconformanceId)).events[3]).toMatchObject({ eventCode: 'REPLACEMENT_RECEIVED', qty: 4, occurredAt: events[3].occurredAt, byName: events[3].byName });
    });

    it('⭐ 공장간 교환 — 받는 공장 건에는 반송 · 반송 도착 · 교환품 도착이, 돌아온 불량 건에는 돌아옴 · 처분 · 재등록이 보인다', async () => {
      const moved = await fx.returnDecided(1, 'SUPPLIER_REWORK');
      const returnId = transferIdOf(await fx.returnToSender(moved.decisionId, moved.arrival.lots));
      // 반송이 아직 길 위에 있다 — 도착은 없다.
      expect((await detailOf(moved.nonconformanceId)).events.map((event) => event.eventCode)).toEqual(['REJECTED', 'DISPOSITION_DECIDED', 'RETURN_SHIPPED']);
      await fx.arrive(returnId);
      const home = await prisma.nonconformance.findFirstOrThrow({ where: { return_stock_transfer_id: BigInt(returnId) } });
      const normal = idOf(await fx.decide(home.nonconformance_id, 'NORMAL', 10), 'dispositionDecisionId');
      await fx.reinstate(moved.arrival.lots[0].lotId, normal, 10, 201, 'RETEST_PASS');
      const { stockTransferId: again } = await fx.sentToOtherPlant(1);
      await fx.arrive(again);

      const there = (await detailOf(moved.nonconformanceId)).events;
      expect(brief(there)).toEqual([
        ['REJECTED', 'INSPECTION_REQUEST', 10], ['DISPOSITION_DECIDED', 'DISPOSITION_DECISION', 10],
        ['RETURN_SHIPPED', 'STOCK_TRANSFER', 10], ['RETURN_ARRIVED', 'STOCK_TRANSFER', 10], ['REPLACEMENT_RECEIVED', 'STOCK_TRANSFER', 10],
      ]);
      expect(there.map((event) => event.documentId).slice(2)).toEqual([returnId, returnId, again]);
      expect(there[1].detailCode).toBe('RETURN:SUPPLIER_REWORK');
      // 교환품 표시를 고쳐도 「교환품 도착」 일시는 그 이동이 도착한 때 그대로다.
      const receivedAt = (await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: BigInt(again) } })).received_at;
      expect(there[4].occurredAt).toBe(receivedAt?.toISOString());
      await fx.setTransferReplacements(again, [[returnId, 6]]);
      expect((await detailOf(moved.nonconformanceId)).events[4]).toMatchObject({ eventCode: 'REPLACEMENT_RECEIVED', qty: 6, occurredAt: there[4].occurredAt, byName: there[4].byName });
      const here = (await detailOf(home.nonconformance_id)).events;
      expect(brief(here)).toEqual([['RETURNED', 'STOCK_TRANSFER', 10], ['DISPOSITION_DECIDED', 'DISPOSITION_DECISION', 10], ['REINSTATED', 'STOCK_TRANSFER', 10]]);
      expect(here[0].documentId).toBe(returnId);
      expect(here[1].detailCode).toBe('NORMAL');
    });

    it('폐기 출고는 전기된 것만 보이고, 수입검사와 무관한 부적합은 404 다', async () => {
      const scrapped = await fx.rejectedInDefectWarehouse(1);
      const scrap = idOf(await fx.decide(scrapped.nonconformanceId, 'SCRAP', 10), 'dispositionDecisionId');
      await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL' }, [[scrapped.lots[0], 10]]);
      expect(brief((await detailOf(scrapped.nonconformanceId)).events).slice(2)).toEqual([['SCRAP_ISSUED', 'GOODS_ISSUE', 10]]);

      // 등록만 하고 전기하지 않은 반품 출고는 이력에 없다.
      const waiting = await fx.rejectedInDefectWarehouse(1);
      const pending = idOf(await fx.decide(waiting.nonconformanceId, 'RETURN', 10), 'dispositionDecisionId');
      await fx.supplierReturn(waiting, [[waiting.lots[0], 10]], { decisionId: pending }, 201, { postImmediately: false });
      expect(brief((await detailOf(waiting.nonconformanceId)).events).map(([code]) => code)).toEqual(['REJECTED', 'DISPOSITION_DECIDED']);
      const unrelated = await prisma.nonconformance.create({
        data: { nonconformance_no: `${PREFIX}-NC-ETC2`, item_id: fx.ids.item, severity_code: 'MAJOR', description: '공정 부적합', status_code: 'PENDING_DECISION', opened_at: new Date() },
      });
      await fx.session(fx.http.get(`/api/quality/incoming-rejections/${String(unrelated.nonconformance_id)}`)).expect(404);
      await fx.session(fx.http.get('/api/quality/incoming-rejections/999999999')).expect(404);
    });
  });

  it('공장 · 출처 · 상태 · 공급사 · 기간으로 거르고, 전체 건수는 거른 결과를 센다', async () => {
    const far = await fx.otherPlant();
    const rejected = await fx.rejectedInDefectWarehouse(1);
    const moved = await fx.returnDecided(1);
    const idsOf = async (query: Record<string, unknown>) => (await list(query)).items.map((row) => row.nonconformanceId);
    const [mine, theirs] = [Number(rejected.nonconformanceId), Number(moved.nonconformanceId)];

    expect(await idsOf({ originCode: 'SUPPLIER' })).toEqual(expect.arrayContaining([mine]));
    expect(await idsOf({ originCode: 'SUPPLIER' })).not.toContain(theirs);
    expect(await idsOf({ originCode: 'TRANSFER' })).not.toContain(mine);
    expect(await idsOf({ plantId: Number(far.plantId) })).toContain(theirs);
    expect(await idsOf({ plantId: Number(far.plantId) })).not.toContain(mine);
    expect(await idsOf({ stageCode: 'AWAITING_DISPOSITION' })).toContain(mine);
    expect(await idsOf({ stageCode: 'AWAITING_DISPOSITION' })).not.toContain(theirs);
    expect(await idsOf({ stageCode: 'AWAITING_EXECUTION' })).toContain(theirs);
    expect(await idsOf({ supplierId: Number(rejected.supplierId) })).toContain(mine);
    expect(await idsOf({ supplierId: Number(rejected.supplierId) })).not.toContain(theirs);
    const opened = (await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: rejected.nonconformanceId } })).opened_at;
    // 끝 경계는 «미만»이다.
    expect(await idsOf({ openedFrom: opened.toISOString(), openedTo: new Date(opened.getTime() + 1).toISOString() })).toContain(mine);
    expect(await idsOf({ openedFrom: new Date(opened.getTime() - 60_000).toISOString(), openedTo: opened.toISOString() })).not.toContain(mine);

    const paged = await list({ stageCode: 'AWAITING_DISPOSITION', size: 1 });
    expect(paged.items).toHaveLength(1);
    expect(paged.page.total).toBe((await idsOf({ stageCode: 'AWAITING_DISPOSITION' })).length);
  });
});
