/**
 * 「ERP 에 안 올린 반품 · 반송」(사용자 결정 2026-12-25) — MES 재고는 움직였는데 ERP 로는 보내지 않은 전표를 모아 본다.
 * 준비물의 `plant` 가 공급사에서 자재를 받는 공장, `otherPlant()` 가 그 자재를 넘겨받는 공장이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'EURT';

describe('ERP 에 안 올린 반품 · 반송 (e2e)', () => {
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

  type Row = Record<string, unknown> & { kindCode: string; documentTypeCode: string; documentId: number; itemId: number };
  /** 이 시험의 품목 줄만 — 다른 시험이 남긴 전표와 섞이지 않게. */
  const list = async (query: Record<string, unknown> = {}) => {
    const body = (await fx.session(fx.http.get('/api/integration/erp-unsent-returns')).query({ occurredFrom: fx.at, size: 200, ...query }).expect(200)).body as { items: Row[]; page: { total: number } };
    return { ...body, items: body.items.filter((row) => row.itemId === Number(fx.ids.item)) };
  };
  const rowOf = async (documentTypeCode: string, documentId: number | bigint, query: Record<string, unknown> = {}) =>
    (await list(query)).items.find((row) => row.documentTypeCode === documentTypeCode && row.documentId === Number(documentId));
  const idOf = (response: { body: unknown }, key: string) => (response.body as Record<string, number>)[key];
  const issueIdOf = (response: { body: unknown }) => (response.body as { goodsIssue: { goodsIssueId: number } }).goodsIssue.goodsIssueId;
  const transferIdOf = (response: { body: unknown }) => (response.body as { stockTransfer: { stockTransferId: number } }).stockTransfer.stockTransferId;

  /** 받는 공장에서 불합격해 반송했고, 보낸 공장에 「돌아온 불량」 건이 섰다. */
  async function returnedHome() {
    const moved = await fx.returnDecided(1);
    const returnId = transferIdOf(await fx.returnToSender(moved.decisionId, moved.arrival.lots));
    await fx.arrive(returnId);
    const home = await prisma.nonconformance.findFirstOrThrow({ where: { return_stock_transfer_id: BigInt(returnId) } });
    return { moved, returnId, home, lot: moved.arrival.lots[0] };
  }
  /** 발주 20 가운데 10 을 받아 최종 마감(ERP 구매입고 10)한 뒤, 하자가 나와 4 를 공급사로 반품한다. */
  async function returnAfterFinalize(over: Record<string, unknown> = {}): Promise<number> {
    const inbound = await fx.closedInbound(1, { orders: [20] });
    await fx.judge(inbound, 'ACCEPTED');
    const [lot] = inbound.lots;
    await fx.putaway(lot.lotId, fx.ids.normalLocation);
    await fx.finalize(inbound.inboundLotId);
    return issueIdOf(await fx.issue({
      issueTypeCode: 'SUPPLIER_RETURN', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: await fx.goodsReceiptIdOf(lot.lotId),
      destinationTypeCode: 'PARTNER', destinationId: Number(inbound.supplierId), reasonCode: 'DEFECT_AFTER_RECEIPT', ...over,
    }, [[lot, 4]], 201, { warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation }));
  }

  it('⭐ 공장간 반송과, 돌아온 불량의 폐기 · 재등록 · 공급사 반품이 한 목록에 나온다', async () => {
    const other = await fx.otherPlant();
    const scrapped = await returnedHome();
    const scrap = idOf(await fx.decide(scrapped.home.nonconformance_id, 'SCRAP', 10), 'dispositionDecisionId');
    const scrapIssue = issueIdOf(await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL' }, [[scrapped.lot, 10]]));
    const kept = await returnedHome();
    const normal = idOf(await fx.decide(kept.home.nonconformance_id, 'NORMAL', 10), 'dispositionDecisionId');
    await fx.reinstate(kept.lot.lotId, normal, 10, 201, 'RETEST_PASS');
    const reinstated = await prisma.stock_transfer.findFirstOrThrow({ where: { disposition_decision_id: BigInt(normal) } });
    const sentBack = await returnedHome();
    const back = idOf(await fx.decide(sentBack.home.nonconformance_id, 'RETURN', 10), 'dispositionDecisionId');
    const backIssue = issueIdOf(await fx.supplierReturn(sentBack.moved.inbound, [[sentBack.lot, 10]], { decisionId: back }));

    // 반송 — 내보낸 공장(받는 공장)에서 나가 보낸 공장으로 돌아갔다. 이어진 건은 받는 공장의 불합격 건이다.
    expect(await rowOf('STOCK_TRANSFER', scrapped.returnId)).toMatchObject({
      kindCode: 'INTERPLANT_RETURN', plantId: Number(other.plantId), toPlantId: Number(fx.ids.plant), qty: 10,
      nonconformanceId: Number(scrapped.moved.nonconformanceId), documentNo: expect.any(String), itemCode: expect.any(String),
    });
    // 돌아온 불량의 뒤처리 — 보낸 공장의 전표이고, 이어진 건은 「돌아온 불량」 건이다.
    const home = (nc: { nonconformance_id: bigint; nonconformance_no: string }) =>
      ({ plantId: Number(fx.ids.plant), toPlantId: null, qty: 10, nonconformanceId: Number(nc.nonconformance_id), nonconformanceNo: nc.nonconformance_no });
    expect(await rowOf('GOODS_ISSUE', scrapIssue)).toMatchObject({ kindCode: 'RETURNED_SCRAP', ...home(scrapped.home) });
    expect(await rowOf('STOCK_TRANSFER', reinstated.stock_transfer_id)).toMatchObject({ kindCode: 'RETURNED_REINSTATE', ...home(kept.home) });
    expect(await rowOf('GOODS_ISSUE', backIssue)).toMatchObject({ kindCode: 'SUPPLIER_RETURN', ...home(sentBack.home) });

    // 반송 전에 받는 공장으로 넘긴 평소 이동은 ERP 로 올라간다 — 여기 없다.
    const kinds = (await list()).items.map((row) => row.kindCode).sort();
    expect(kinds).toEqual(['INTERPLANT_RETURN', 'INTERPLANT_RETURN', 'INTERPLANT_RETURN', 'RETURNED_REINSTATE', 'RETURNED_SCRAP', 'SUPPLIER_RETURN']);
  });

  it('⭐ 최종 마감 뒤 하자 반품은 나오고, ERP 가 받은 적 없는 불합격 자재의 반품 · 폐기 · 재등록은 나오지 않는다', async () => {
    const afterFinalize = await returnAfterFinalize();
    expect(await rowOf('GOODS_ISSUE', afterFinalize)).toMatchObject({ kindCode: 'SUPPLIER_RETURN', plantId: Number(fx.ids.plant), qty: 4, nonconformanceId: null, nonconformanceNo: null });
    // 등록만 하고 전기하지 않은 반품은 재고가 움직이지 않았다.
    expect(await rowOf('GOODS_ISSUE', await returnAfterFinalize({ postImmediately: false }))).toBeUndefined();

    // 공급사 입하 검사에서 불합격한 자재 — 구매입고가 올라간 적이 없어 ERP 와 어긋나지 않는다.
    const returned = await fx.rejectedInDefectWarehouse(1);
    const back = idOf(await fx.decide(returned.nonconformanceId, 'RETURN', 10), 'dispositionDecisionId');
    expect(await rowOf('GOODS_ISSUE', issueIdOf(await fx.supplierReturn(returned, [[returned.lots[0], 10]], { decisionId: back })))).toBeUndefined();
    const scrapped = await fx.rejectedInDefectWarehouse(1);
    const scrap = idOf(await fx.decide(scrapped.nonconformanceId, 'SCRAP', 10), 'dispositionDecisionId');
    const scrapIssue = issueIdOf(await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL' }, [[scrapped.lots[0], 10]]));
    expect(await rowOf('GOODS_ISSUE', scrapIssue)).toBeUndefined();
    const kept = await fx.rejectedInDefectWarehouse(1);
    const normal = idOf(await fx.decide(kept.nonconformanceId, 'NORMAL', 10), 'dispositionDecisionId');
    await fx.reinstate(kept.lots[0].lotId, normal, 10, 201, 'RETEST_PASS');
    const reinstated = await prisma.stock_transfer.findFirstOrThrow({ where: { disposition_decision_id: BigInt(normal) } });
    expect(await rowOf('STOCK_TRANSFER', reinstated.stock_transfer_id)).toBeUndefined();
  });

  it('공장 · 종류 · 기간으로 거르고, 반송은 두 공장 어디서나 보인다', async () => {
    const other = await fx.otherPlant();
    const { returnId, home, lot } = await returnedHome();
    const scrap = idOf(await fx.decide(home.nonconformance_id, 'SCRAP', 10), 'dispositionDecisionId');
    const scrapIssue = issueIdOf(await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL' }, [[lot, 10]]));

    expect(await rowOf('STOCK_TRANSFER', returnId, { plantId: Number(other.plantId) })).toBeDefined();
    expect(await rowOf('STOCK_TRANSFER', returnId, { plantId: Number(fx.ids.plant) })).toBeDefined();
    expect(await rowOf('GOODS_ISSUE', scrapIssue, { plantId: Number(fx.ids.plant) })).toBeDefined();
    expect(await rowOf('GOODS_ISSUE', scrapIssue, { plantId: Number(other.plantId) })).toBeUndefined();
    expect(await rowOf('GOODS_ISSUE', scrapIssue, { kindCode: 'RETURNED_SCRAP' })).toBeDefined();
    expect((await list({ kindCode: 'RETURNED_SCRAP' })).items.every((row) => row.kindCode === 'RETURNED_SCRAP')).toBe(true);

    // 끝 경계는 «미만»이다 — 폐기 출고 일시가 준비물의 `at` 이다.
    expect(await rowOf('GOODS_ISSUE', scrapIssue, { occurredTo: fx.at })).toBeUndefined();
    expect(await rowOf('GOODS_ISSUE', scrapIssue, { occurredTo: new Date(Date.parse(fx.at) + 1).toISOString() })).toBeDefined();
    const paged = await fx.session(fx.http.get('/api/integration/erp-unsent-returns')).query({ kindCode: 'RETURNED_SCRAP', occurredFrom: fx.at, size: 1 }).expect(200);
    const all = await fx.session(fx.http.get('/api/integration/erp-unsent-returns')).query({ kindCode: 'RETURNED_SCRAP', occurredFrom: fx.at, size: 200 }).expect(200);
    expect((paged.body as { items: Row[] }).items).toHaveLength(1);
    expect((paged.body as { page: { total: number } }).page.total).toBe((all.body as { items: Row[] }).items.length);
  });
});
