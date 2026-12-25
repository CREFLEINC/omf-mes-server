/**
 * 외부 공급사 입하의 IQC 불합격 뒤 처리 — 반품 처분과 공급사 반품 출고를 실제 API 로 끝까지 돈다(사용자 결정 2026-12-25).
 * 처분 없이 반품하면 부적합이 열린 채 남아 입하 LOT 최종 마감이 막히던 결함(12-25 점검 1·2·3)을 지킨다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture, RejectedInbound } from './support/iqc-fail-fixture';

describe('IQC 불합격 뒤 반품 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, 'IQFR');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  /** 불합격 LOT 을 모두 불량창고에 넣는다. */
  async function inDefectWarehouse(lotCount: number): Promise<RejectedInbound> {
    const rejected = await fx.rejected(lotCount);
    for (const lot of rejected.lots) await fx.putaway(lot.lotId, fx.ids.defectLocation);
    return rejected;
  }
  async function returnDecision(rejected: RejectedInbound): Promise<number> {
    const decided = await fx.decide(rejected.nonconformanceId, 'RETURN', rejected.lots.length * 10);
    return decided.body.dispositionDecisionId as number;
  }
  const followUp = async (decisionId: number): Promise<[string, number]> => {
    const row = (await fx.http.get(`/api/quality/disposition-decisions/${String(decisionId)}`).set('Cookie', fx.cookie).expect(200)).body;
    return [row.followUpStatusCode as string, row.followUpQty as number];
  };
  const messages = (response: { body: unknown }): string => JSON.stringify(response.body);

  it('⭐ 반품 처분을 원천으로 한 반품 출고 — 나눠 내도 되고, 불량창고 재고가 나가며 처분의 후속 수량이 찬다. 처분 수량을 넘으면 400', async () => {
    const rejected = await inDefectWarehouse(2);
    const decisionId = await returnDecision(rejected);
    const [first, second] = rejected.lots;
    expect(await followUp(decisionId)).toEqual(['NOT_STARTED', 0]);

    await fx.supplierReturn(rejected, [[first, 10]], { decisionId });
    await fx.supplierReturn(rejected, [[second, 4]], { decisionId });
    expect(await followUp(decisionId)).toEqual(['PARTIAL', 14]);

    const over = await fx.supplierReturn(rejected, [[second, 7]], { decisionId }, 400);
    expect(messages(over)).toContain('반품 처분 수량을 넘습니다(처분 20 · 이미 낸 양 14)');
    expect(await fx.stockOf(second.lotId)).toEqual([['defect', 'DEFECTIVE', 6]]);

    await fx.supplierReturn(rejected, [[second, 6]], { decisionId });
    expect(await followUp(decisionId)).toEqual(['COMPLETED', 20]);
    expect([await fx.stockOf(first.lotId), await fx.stockOf(second.lotId)]).toEqual([[], []]);
  });

  it('⭐ 판정 대기 부적합의 LOT 을 처분 없이 반품하면 400 — 재고와 부적합은 그대로다. 반품 처분 뒤에도 입고 전표 원천은 400', async () => {
    const rejected = await inDefectWarehouse(1);
    const [lot] = rejected.lots;
    const goodsReceiptId = await fx.goodsReceiptIdOf(lot.lotId);

    const undecided = await fx.supplierReturn(rejected, [[lot, 10]], { goodsReceiptId }, 400);
    expect(messages(undecided)).toContain('판정 대기 중인 부적합의 LOT 입니다. 먼저 부적합에서 반품 처분을 하세요.');
    expect(await fx.stockOf(lot.lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
    expect((await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: rejected.nonconformanceId } })).status_code).toBe('PENDING_DECISION');

    await returnDecision(rejected);
    const unlinked = await fx.supplierReturn(rejected, [[lot, 10]], { goodsReceiptId }, 400);
    expect(messages(unlinked)).toContain('반품 처분이 있는 LOT 입니다. 그 처분으로 반품 출고하세요.');
  });

  it('폐기 처분으로는 공급사 반품을 못 하고, 반품 처분으로는 폐기 출고를 못 한다 — 다른 처분의 LOT 을 끼워도 400', async () => {
    const scrapped = await inDefectWarehouse(1);
    const scrap = (await fx.decide(scrapped.nonconformanceId, 'SCRAP', 10)).body.dispositionDecisionId as number;
    const byScrap = await fx.supplierReturn(scrapped, [[scrapped.lots[0], 10]], { decisionId: scrap }, 400);
    expect(messages(byScrap)).toContain('반품 처분이 아닌 판정으로는 공급사 반품 출고를 할 수 없습니다.');

    const returned = await inDefectWarehouse(1);
    const decisionId = await returnDecision(returned);
    const disposal = await fx.issue(
      { issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: decisionId, reasonCode: 'IQC_FAIL' }, [[returned.lots[0], 10]], 400,
    );
    expect(messages(disposal)).toContain('반품 처분은 공급사 반품 출고로만 내보냅니다.');
    const foreign = await fx.supplierReturn(returned, [[scrapped.lots[0], 10]], { decisionId }, 400);
    expect(messages(foreign)).toContain('이 반품 처분의 LOT 이 아닙니다.');
    expect(await fx.stockOf(scrapped.lots[0].lotId)).toEqual([['defect', 'DEFECTIVE', 10]]);
  });

  it('등록만 한 반품 출고의 줄을 고쳐 처분 수량을 넘기면 400 — 줄은 그대로다', async () => {
    const rejected = await inDefectWarehouse(1);
    const decisionId = await returnDecision(rejected);
    const [lot] = rejected.lots;
    const registered = (await fx.issue({
      issueTypeCode: 'SUPPLIER_RETURN', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: decisionId, postImmediately: false,
    }, [[lot, 4]])).body.goodsIssue as { goodsIssueId: number };
    const line = await prisma.goods_issue_line.findFirstOrThrow({ where: { goods_issue_id: BigInt(registered.goodsIssueId) } });
    const replace = async (issueQty: number, status: number) => {
      const { version_no: version } = await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: BigInt(registered.goodsIssueId) } });
      return fx.session(fx.http.put(`/api/logistics/goods-issues/${String(registered.goodsIssueId)}/lines`)).set('If-Match', `W/"${String(version)}"`)
        .send({ items: [{ goodsIssueLineId: Number(line.goods_issue_line_id), itemId: Number(fx.ids.item), lotId: lot.lotId, issueQty, uomId: Number(fx.ids.ea), sourceLocationId: Number(fx.ids.defectLocation) }] })
        .expect(status);
    };

    expect(messages(await replace(11, 400))).toContain('반품 처분 수량을 넘습니다(처분 10 · 이미 낸 양 0)');
    expect((await prisma.goods_issue_line.findUniqueOrThrow({ where: { goods_issue_line_id: line.goods_issue_line_id } })).issue_qty.toNumber()).toBe(4);
    await replace(10, 200);
  });

  describe('입하 LOT 최종 마감', () => {
    const blockers = async (inboundLotId: number) => {
      const detail = await fx.inboundLotDetail(inboundLotId);
      return { finalizable: detail.finalizable, blockers: (detail.finalizeBlockers as { code: string }[]).map((row) => row.code), progress: detail.lotProgress };
    };

    it('⭐ 반품 처분만 했거나 일부만 내보내면 DISPOSITION_IN_PROGRESS 로 막히고, 전량 반품 출고 뒤 최종 마감된다', async () => {
      const rejected = await inDefectWarehouse(2);
      const [first, second] = rejected.lots;
      const decisionId = await returnDecision(rejected);
      expect(await blockers(rejected.inboundLotId)).toMatchObject({ finalizable: false, blockers: ['DISPOSITION_IN_PROGRESS'], progress: { inDisposition: 2, returned: 0 } });

      await fx.supplierReturn(rejected, [[first, 10], [second, 4]], { decisionId });
      // 둘째 LOT 은 6 이 남았다 — 반품이 끝난 LOT 은 하나뿐이다.
      expect(await blockers(rejected.inboundLotId)).toMatchObject({ finalizable: false, blockers: ['DISPOSITION_IN_PROGRESS'], progress: { inDisposition: 1, returned: 1 } });
      expect((await fx.finalize(rejected.inboundLotId, 409)).body.blockers).toEqual([{ code: 'DISPOSITION_IN_PROGRESS', lotNos: [second.lotNo] }]);

      await fx.supplierReturn(rejected, [[second, 6]], { decisionId });
      expect(await blockers(rejected.inboundLotId)).toMatchObject({ finalizable: true, blockers: [], progress: { inDisposition: 0, returned: 2 } });
      await fx.finalize(rejected.inboundLotId);
      expect((await prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(rejected.inboundLotId) } })).status_code).toBe('FINALIZED');
    });

    it('폐기 처분 뒤 불량창고에 재고가 남으면 막히고, 폐기 출고 뒤 풀린다 — 창고에 넣기 전에 폐기한 LOT 은 바로 끝난다', async () => {
      const stocked = await inDefectWarehouse(1);
      const scrap = (await fx.decide(stocked.nonconformanceId, 'SCRAP', 10)).body.dispositionDecisionId as number;
      expect(await blockers(stocked.inboundLotId)).toMatchObject({ finalizable: false, blockers: ['DISPOSITION_IN_PROGRESS'], progress: { disposed: 0 } });
      await fx.finalize(stocked.inboundLotId, 409);

      await fx.issue({ issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: scrap, reasonCode: 'IQC_FAIL' }, [[stocked.lots[0], 10]]);
      expect(await blockers(stocked.inboundLotId)).toMatchObject({ finalizable: true, blockers: [], progress: { disposed: 1 } });

      const atDock = await fx.rejected(1);
      await fx.decide(atDock.nonconformanceId, 'SCRAP', 10);
      expect(await blockers(atDock.inboundLotId)).toMatchObject({ finalizable: true, blockers: [], progress: { disposed: 1 } });
    });
  });

  it('합격해 입고한 자재의 반품(입고 후 하자)은 처분 없이 지금처럼 된다', async () => {
    const inbound = await fx.closedInbound(1);
    await fx.judge(inbound, 'ACCEPTED');
    const [lot] = inbound.lots;
    await fx.putaway(lot.lotId, fx.ids.normalLocation);

    await fx.issue({
      issueTypeCode: 'SUPPLIER_RETURN', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: await fx.goodsReceiptIdOf(lot.lotId),
      destinationTypeCode: 'PARTNER', destinationId: Number(inbound.supplierId), reasonCode: 'DEFECT_AFTER_RECEIPT',
    }, [[lot, 4]], 201, { warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation });
    expect(await fx.stockOf(lot.lotId)).toEqual([['normal', 'NORMAL', 6]]);
  });
});
