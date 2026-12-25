/**
 * 수입검사 불합격이었다가 살아난 자재(정상 처분 · 재검 합격한 재작업)의 ERP 송신 — 최종 마감 구매입고가 일반 창고에 들어온 양을 싣는다
 * (사용자 결정 2026-12-25 · 12-25 점검 7). 그 재고는 구매입고가 나간 적이 없어 재등록 이동(T01)과 폐기(I96)는 보내지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

describe('IQC 불합격 뒤 처리의 ERP 송신 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;
  let mark = 0n;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, 'IQFE');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  beforeEach(async () => {
    mark = await fx.erpMark();
  });

  const blockers = async (inboundLotId: number) => (await fx.finalize(inboundLotId, 409)).body.blockers as { code: string; lotNos: string[] }[];

  it('⭐ 정상 처분한 불합격 자재 — 불량창고에 있는 동안은 최종 마감이 NOT_RECEIVED 로 막히고, 재등록 뒤 구매입고로 전량 간다. 재등록 이동은 ERP 로 안 간다', async () => {
    const rejected = await fx.rejected(1);
    const [lot] = rejected.lots;
    await fx.putaway(lot.lotId, fx.ids.defectLocation);
    const decisionId = (await fx.decide(rejected.nonconformanceId, 'NORMAL', 10)).body.dispositionDecisionId as number;
    expect(await blockers(rejected.inboundLotId)).toEqual([{ code: 'NOT_RECEIVED', lotNos: [lot.lotNo] }]);

    await fx.reinstate(lot.lotId, decisionId, 10, 201, 'RETEST_PASS');
    await fx.finalize(rejected.inboundLotId);
    expect(await fx.erpRowsSince(mark)).toEqual([['GR', 10]]);
  });

  it('⭐ 재검 합격한 재작업 — 일부만 재등록하면 남은 LOT 이름으로 막히고, 다 꺼낸 뒤 구매입고는 살아난 전량이다', async () => {
    const rejected = await fx.rejected(2);
    const [first, second] = rejected.lots;
    await fx.putaway(first.lotId, fx.ids.defectLocation);
    await fx.putaway(second.lotId, fx.ids.defectLocation);
    const decisionId = (await fx.decide(rejected.nonconformanceId, 'REWORK', 20)).body.dispositionDecisionId as number;
    await fx.judge(rejected, 'ACCEPTED', true);

    await fx.reinstate(first.lotId, decisionId, 10);
    expect(await blockers(rejected.inboundLotId)).toEqual([{ code: 'NOT_RECEIVED', lotNos: [second.lotNo] }]);
    await fx.reinstate(second.lotId, decisionId, 10);
    await fx.finalize(rejected.inboundLotId);
    expect(await fx.erpRowsSince(mark)).toEqual([['GR', 20]]);
  });

  it('불합격 자재를 불량창고에서 폐기하면 ERP 로 아무것도 안 간다 — 구매입고가 나간 적 없는 재고라 폐기(I96)도 없다', async () => {
    const rejected = await fx.rejected(1);
    const [lot] = rejected.lots;
    await fx.putaway(lot.lotId, fx.ids.defectLocation);
    const decisionId = (await fx.decide(rejected.nonconformanceId, 'SCRAP', 10)).body.dispositionDecisionId as number;
    await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: decisionId, reasonCode: 'IQC_FAIL' }, [[lot, 10]]);
    await fx.finalize(rejected.inboundLotId);
    expect(await fx.erpRowsSince(mark)).toEqual([]);
    // 묶음은 선다 — 최종 마감했는데 왜 안 갔는지를 연동 이력에서 본다.
    expect(await prisma.integration_message.count({ where: { integration_message_id: { gt: mark }, target_type_code: 'INBOUND_LOT' } })).toBe(1);
  });

  it('합격해 일반 창고로 받은 자재는 그대로다 — 구매입고 전량, 그 자재를 폐기하면 I96', async () => {
    const inbound = await fx.closedInbound(1);
    await fx.judge(inbound, 'ACCEPTED');
    const [lot] = inbound.lots;
    await fx.putaway(lot.lotId, fx.ids.normalLocation);
    await fx.finalize(inbound.inboundLotId);
    await fx.issue(
      { issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: await fx.goodsReceiptIdOf(lot.lotId), reasonCode: 'IQC_FAIL' },
      [[lot, 3]], 201, { warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation },
    );
    expect(await fx.erpRowsSince(mark)).toEqual([['GR', 10], ['I96', 3]]);
  });
});
