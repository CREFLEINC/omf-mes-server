/**
 * 공급사 교환 · 공급처 재작업(사용자 결정 2026-12-25) — 반품할 때 구분을 적어 두면 다시 들어온 물건을 「지난번 반품의 교환품」으로 잇는다.
 * 실제 API 로 입하 → 불합격 → 반품 처분 → 반품 출고 → 다시 입하까지 돈다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { removeRoute, seedRouteIfAbsent } from './approval-request.fixture';
import { IqcFailFixture, RejectedInbound } from './support/iqc-fail-fixture';

describe('공급사 교환 · 공급처 재작업 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;
  let cancelRoute: bigint | null = null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, 'SRRP');
    await fx.setup();
    // 출고 취소는 결재를 거친다 — 자기 결재 한 단계.
    cancelRoute = await seedRouteIfAbsent(prisma, 'GOODS_ISSUE_CANCEL', [fx.ids.user]);
  }, 120_000);

  afterAll(async () => {
    await removeRoute(prisma, cancelRoute);
    await fx.cleanup();
    await app.close();
  });

  const inDefectWarehouse = (lotCount: number, orders?: readonly number[]) => fx.rejectedInDefectWarehouse(lotCount, { orders });
  const issueIdOf = (response: { body: unknown }) => (response.body as { goodsIssue: { goodsIssueId: number } }).goodsIssue.goodsIssueId;
  /** 입하 LOT 에 이어진 교환품 표시 — [반품 출고, 수량, 자동]. */
  const linksOf = async (inboundLotId: number) =>
    (await prisma.inbound_lot_replacement.findMany({ where: { inbound_lot_id: BigInt(inboundLotId) }, orderBy: { inbound_lot_replacement_id: 'asc' } }))
      .map((row) => [Number(row.goods_issue_id), row.replaced_qty.toNumber(), row.linked_automatically]);

  /** 발주 20 가운데 10 을 받아 최종 마감(ERP 구매입고 10)한 뒤, 하자가 나와 4 를 「교환 예정」으로 반품했다. */
  async function returnedAfterFinalize(): Promise<{ inbound: Omit<RejectedInbound, 'nonconformanceId'>; issued: number }> {
    const inbound = await fx.closedInbound(1, { orders: [20] });
    await fx.judge(inbound, 'ACCEPTED');
    const [lot] = inbound.lots;
    await fx.putaway(lot.lotId, fx.ids.normalLocation);
    await fx.finalize(inbound.inboundLotId);
    const issued = issueIdOf(await fx.issue({
      issueTypeCode: 'SUPPLIER_RETURN', sourceDocumentTypeCode: 'GOODS_RECEIPT', sourceDocumentId: await fx.goodsReceiptIdOf(lot.lotId),
      destinationTypeCode: 'PARTNER', destinationId: Number(inbound.supplierId), reasonCode: 'DEFECT_AFTER_RECEIPT', replacementExpected: true,
    }, [[lot, 4]], 201, { warehouseId: fx.ids.normal, locationId: fx.ids.normalLocation }));
    return { inbound, issued };
  }
  /** 반품 처분 — `plan` 을 비우면 구분을 적지 않는다. */
  async function returnDecision(rejected: RejectedInbound, plan?: string): Promise<number> {
    const decided = await fx.decide(rejected.nonconformanceId, 'RETURN', rejected.lots.length * 10, 201, plan === undefined ? {} : { returnPlanCode: plan });
    expect(decided.body.returnPlanCode).toBe(plan ?? null);
    return decided.body.dispositionDecisionId as number;
  }
  const expected = (response: { body: unknown }): boolean | null => (response.body as { goodsIssue: { replacementExpected: boolean | null } }).goodsIssue.replacementExpected;

  describe('반품 구분', () => {
    it('⭐ 반품 처분에 교환 구분을 적으면 반품 출고에 교환 예정이 선다 — 창고 화면이 보낸 값으로 뒤집히지 않는다', async () => {
      for (const [plan, awaits] of [['EXCHANGE', true], ['SUPPLIER_REWORK', true], ['RETURN_ONLY', false]] as const) {
        const rejected = await inDefectWarehouse(1);
        const decisionId = await returnDecision(rejected, plan);

        const issued = await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId }, 201, { replacementExpected: !awaits });
        expect([plan, expected(issued)]).toEqual([plan, awaits]);
      }
    });

    it('구분을 적지 않은 반품 처분은 반품 출고가 보낸 교환 예정 그대로다', async () => {
      const rejected = await inDefectWarehouse(2);
      const decisionId = await returnDecision(rejected);

      expect(expected(await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId }, 201, { replacementExpected: true }))).toBe(true);
      expect(expected(await fx.supplierReturn(rejected, [[rejected.lots[1], 10]], { decisionId }))).toBeNull();
    });

    it('반품이 아닌 처분에 구분을 실으면 400 이다', async () => {
      const rejected = await fx.rejected(1);
      const scrap = await fx.decide(rejected.nonconformanceId, 'SCRAP', 10, 400, { returnPlanCode: 'EXCHANGE' });
      expect(scrap.body.errors).toEqual([expect.objectContaining({ field: 'returnPlanCode', message: '반품 구분은 반품 처분에만 적습니다.' })]);
      expect(await prisma.disposition_decision.count({ where: { nonconformance_id: rejected.nonconformanceId } })).toBe(0);
    });
  });

  describe('반품하면 P/O 받은 수량을 되돌린다', () => {
    const allocationsOf = async (inboundLotId: number) =>
      ((await fx.inboundLotDetail(inboundLotId)).poAllocations as { purchaseOrderLineId: number; qty: number }[]).map((row) => [BigInt(row.purchaseOrderLineId), row.qty]);
    const releasesOf = async (response: { body: unknown }) => {
      const goodsIssueId = BigInt((response.body as { goodsIssue: { goodsIssueId: number } }).goodsIssue.goodsIssueId);
      const rows = await prisma.supplier_return_po_release.findMany({ where: { goods_issue_id: goodsIssueId }, orderBy: { supplier_return_po_release_id: 'asc' } });
      return rows.map((row) => [row.purchase_order_line_id, row.released_qty.toNumber()]);
    };

    it('⭐ 불합격분을 반품하면 P/O 받은 수량이 반품한 만큼 줄어든다 — 나눠 내면 낸 만큼씩', async () => {
      const rejected = await inDefectWarehouse(2);
      const [order] = rejected.orderLineIds;
      const decisionId = await returnDecision(rejected, 'EXCHANGE');
      expect(await fx.poReceived([order])).toEqual([20]);
      const before = await fx.inboundLotDetail(rejected.inboundLotId);

      const first = await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });
      expect(await fx.poReceived([order])).toEqual([10]);
      expect(await releasesOf(first)).toEqual([[order, 10]]);
      const after = await fx.inboundLotDetail(rejected.inboundLotId);
      // 반품해 나간 수량은 「P/O 없음」이 아니다. 배정이 바뀌어 판 번호가 오른다.
      expect(after).toMatchObject({ receivedQty: 20, returnedQty: 10, unallocatedQty: 0, versionNo: (before.versionNo as number) + 1 });
      expect(await allocationsOf(rejected.inboundLotId)).toEqual([[order, 10]]);

      await fx.supplierReturn(rejected, [[rejected.lots[1], 4]], { decisionId });
      expect(await fx.poReceived([order])).toEqual([6]);
      expect(await prisma.inbound_lot_event.count({ where: { inbound_lot_id: BigInt(rejected.inboundLotId), event_type_code: 'RETURN_RELEASED' } })).toBe(2);
    });

    it('P/O 가 둘이면 최근 발주부터 줄인다', async () => {
      const rejected = await inDefectWarehouse(2, [10, 10]);
      const [older, newer] = rejected.orderLineIds;
      const decisionId = await returnDecision(rejected);
      expect(await fx.poReceived([older, newer])).toEqual([10, 10]);

      const issued = await fx.supplierReturn(rejected, [[rejected.lots[0], 6]], { decisionId });
      expect(await fx.poReceived([older, newer])).toEqual([10, 4]);

      const rest = await fx.supplierReturn(rejected, [[rejected.lots[0], 4], [rejected.lots[1], 3]], { decisionId });
      expect(await fx.poReceived([older, newer])).toEqual([7, 0]);
      expect([await releasesOf(issued), await releasesOf(rest)]).toEqual([[[newer, 6]], [[newer, 4], [older, 3]]]);
      expect(await allocationsOf(rejected.inboundLotId)).toEqual([[older, 7]]);
    });

    it('처음부터 P/O 없음이던 몫이 나가면 줄이지 않는다', async () => {
      // 20 을 받았는데 발주는 10 — 10 은 「P/O 없음」이다.
      const rejected = await inDefectWarehouse(2, [10]);
      const [order] = rejected.orderLineIds;
      const decisionId = await returnDecision(rejected);
      expect((await fx.inboundLotDetail(rejected.inboundLotId)).unallocatedQty).toBe(10);

      const first = await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });
      expect([await fx.poReceived([order]), await releasesOf(first)]).toEqual([[10], []]);
      expect(await fx.inboundLotDetail(rejected.inboundLotId)).toMatchObject({ returnedQty: 10, unallocatedQty: 0 });

      await fx.supplierReturn(rejected, [[rejected.lots[1], 10]], { decisionId });
      expect(await fx.poReceived([order])).toEqual([0]);
    });

    it('이전 데이터 입하 LOT 의 반품은 P/O 를 줄이지 않는다', async () => {
      const rejected = await inDefectWarehouse(1);
      const decisionId = await returnDecision(rejected);
      // 입고마다 ERP 로 보내던 때의 입하 LOT — 입고 마감 화면이 배정을 고치지 않는 자료다.
      await prisma.inbound_lot.update({ where: { inbound_lot_id: BigInt(rejected.inboundLotId) }, data: { erp_send_mode_code: 'PER_RECEIPT' } });

      await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });
      expect(await fx.poReceived(rejected.orderLineIds)).toEqual([10]);
      expect(await fx.inboundLotDetail(rejected.inboundLotId)).toMatchObject({ returnedQty: 0, unallocatedQty: 0 });
    });

    it('배정 수정으로 반품해 나간 수량을 다시 P/O 에 올리지 못한다', async () => {
      const rejected = await inDefectWarehouse(2);
      const [order] = rejected.orderLineIds;
      const decisionId = await returnDecision(rejected);
      await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });

      const refused = await fx.allocate(rejected.inboundLotId, [[order, 20]], 400);
      expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'allocations', message: '배정 합(20)이 입하 수량(20)에서 반품한 수량(10)을 뺀 값을 넘습니다.' })]);
      await fx.allocate(rejected.inboundLotId, [[order, 10]]);
      expect(await fx.poReceived([order])).toEqual([10]);
    });

    it('다 반품한 입하 LOT 은 P/O 없음 확인 없이 최종 마감된다', async () => {
      const rejected = await inDefectWarehouse(1);
      const decisionId = await returnDecision(rejected);
      await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });

      await fx.finalize(rejected.inboundLotId, 200, false);
      expect(await fx.poReceived(rejected.orderLineIds)).toEqual([0]);
    });
  });

  describe('반품 출고를 취소하면 P/O 받은 수량이 돌아온다', () => {
    const releaseCount = (goodsIssueId: number) => prisma.supplier_return_po_release.count({ where: { goods_issue_id: BigInt(goodsIssueId) } });

    it('⭐ 취소하면 줄였던 발주 줄로 그대로 돌아오고, 다시 반품하면 다시 줄어든다', async () => {
      const rejected = await inDefectWarehouse(2, [10, 10]);
      const [older, newer] = rejected.orderLineIds;
      const decisionId = await returnDecision(rejected);
      const issued = issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[0], 10], [rejected.lots[1], 4]], { decisionId }));
      expect(await fx.poReceived([older, newer])).toEqual([6, 0]);
      const { versionNo } = await fx.inboundLotDetail(rejected.inboundLotId);

      await fx.cancelIssue(issued);

      expect(await fx.poReceived([older, newer])).toEqual([10, 10]);
      expect(await fx.inboundLotDetail(rejected.inboundLotId)).toMatchObject({ returnedQty: 0, unallocatedQty: 0, versionNo: (versionNo as number) + 1 });
      expect(await releaseCount(issued)).toBe(0);
      expect(await prisma.inbound_lot_event.count({ where: { inbound_lot_id: BigInt(rejected.inboundLotId), event_type_code: 'RETURN_RESTORED' } })).toBe(1);

      await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId });
      expect(await fx.poReceived([older, newer])).toEqual([10, 0]);
    });

    it('취소를 요청만 한 반품 출고는 아직 나가 있는 것이다', async () => {
      const rejected = await inDefectWarehouse(1);
      const decisionId = await returnDecision(rejected);
      const issued = issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId }));

      await fx.cancelIssue(issued, 'request', 202);

      expect(await fx.poReceived(rejected.orderLineIds)).toEqual([0]);
      expect(await fx.inboundLotDetail(rejected.inboundLotId)).toMatchObject({ returnedQty: 10, unallocatedQty: 0 });
    });

    it('그사이 다른 입하가 발주 자리를 채웠으면 들어갈 수 있는 만큼만 돌아온다', async () => {
      const rejected = await inDefectWarehouse(1);
      const [order] = rejected.orderLineIds;
      const decisionId = await returnDecision(rejected);
      const issued = issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId }));
      // 같은 공급사가 6 을 다시 보냈다 — 비운 자리 10 가운데 6 을 채운다.
      await fx.closedInbound(1, { supplierId: rejected.supplierId, lotQty: 6 });
      expect(await fx.poReceived([order])).toEqual([6]);

      await fx.cancelIssue(issued);

      expect(await fx.poReceived([order])).toEqual([10]);
      // 못 들어간 6 은 「P/O 없음」으로 남는다 — 입고 마감 화면에서 사람이 정한다.
      expect(await fx.inboundLotDetail(rejected.inboundLotId)).toMatchObject({ returnedQty: 0, unallocatedQty: 6 });
    });

    it('최종 마감한 입하 LOT 은 반품을 취소해도 배정이 그대로다', async () => {
      const rejected = await inDefectWarehouse(1);
      const decisionId = await returnDecision(rejected);
      const issued = issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId }));
      await fx.finalize(rejected.inboundLotId, 200, false);
      const { versionNo } = await fx.inboundLotDetail(rejected.inboundLotId);

      await fx.cancelIssue(issued);

      expect(await fx.poReceived(rejected.orderLineIds)).toEqual([0]);
      expect(await fx.inboundLotDetail(rejected.inboundLotId)).toMatchObject({ poAllocations: [], versionNo });
      expect(await releaseCount(issued)).toBe(0);
    });
  });

  describe('다시 들어온 교환품을 지난번 반품에 잇는다', () => {
    /** 불합격 LOT 하나를 구분을 정해 반품한다. */
    async function returned(plan: string | undefined, orders?: readonly number[]): Promise<{ rejected: RejectedInbound; issued: number }> {
      const rejected = await inDefectWarehouse(1, orders);
      const decisionId = await returnDecision(rejected, plan);
      return { rejected, issued: issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId })) };
    }

    it('⭐ 교환품을 입하 마감하면 지난번 반품의 교환품으로 표시되고 비운 P/O 자리에 배정된다', async () => {
      const { rejected, issued } = await returned('EXCHANGE');
      expect(await fx.poReceived(rejected.orderLineIds)).toEqual([0]);

      const again = await fx.closedInbound(1, { supplierId: rejected.supplierId });

      expect(await linksOf(again.inboundLotId)).toEqual([[issued, 10, true]]);
      expect(await fx.poReceived(rejected.orderLineIds)).toEqual([10]);
      expect(await fx.inboundLotDetail(again.inboundLotId)).toMatchObject({ receivedQty: 10, unallocatedQty: 0 });
    });

    it('다른 공급사가 보낸 입하 · 반품만으로 처분한 건 · 취소를 요청한 반품에는 잇지 않는다', async () => {
      const waiting = await returned('EXCHANGE');
      expect(await linksOf((await fx.closedInbound(1)).inboundLotId)).toEqual([]);
      expect(await linksOf((await fx.closedInbound(1, { supplierId: waiting.rejected.supplierId })).inboundLotId)).toEqual([[waiting.issued, 10, true]]);

      const only = await returned('RETURN_ONLY');
      expect(await linksOf((await fx.closedInbound(1, { supplierId: only.rejected.supplierId })).inboundLotId)).toEqual([]);

      const cancelling = await returned('EXCHANGE');
      await fx.cancelIssue(cancelling.issued, 'request', 202);
      expect(await linksOf((await fx.closedInbound(1, { supplierId: cancelling.rejected.supplierId })).inboundLotId)).toEqual([]);
    });

    it('오래된 반품부터 잇고, 반품보다 많이 온 양은 평소 입하로 배정된다', async () => {
      const rejected = await inDefectWarehouse(2, [40]);
      const decisionId = await returnDecision(rejected, 'SUPPLIER_REWORK');
      const older = issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[0], 10]], { decisionId }));
      const newer = issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[1], 10]], { decisionId }));

      const first = await fx.closedInbound(1, { supplierId: rejected.supplierId, lotQty: 15 });
      expect(await linksOf(first.inboundLotId)).toEqual([[older, 10, true], [newer, 5, true]]);

      const second = await fx.closedInbound(1, { supplierId: rejected.supplierId, lotQty: 9 });
      expect(await linksOf(second.inboundLotId)).toEqual([[newer, 5, true]]);
      // 남은 4 는 표시 없이 평소 입하다 — 표시가 있든 없든 발주 자리에 배정된다.
      expect(await fx.poReceived(rejected.orderLineIds)).toEqual([24]);
      expect((await fx.inboundLotDetail(second.inboundLotId)).unallocatedQty).toBe(0);
    });

    it('입고 마감 뒤 반품의 교환품은 P/O 배정 없이 받는다', async () => {
      const { inbound, issued } = await returnedAfterFinalize();
      expect(await fx.poReceived(inbound.orderLineIds)).toEqual([10]);

      const again = await fx.closedInbound(1, { supplierId: inbound.supplierId, lotQty: 6 });

      expect(await linksOf(again.inboundLotId)).toEqual([[issued, 4, true]]);
      // 교환품 4 는 ERP 가 이미 받은 것으로 아는 수량이다 — 발주에는 새로 온 2 만 올라간다.
      expect(await fx.poReceived(inbound.orderLineIds)).toEqual([12]);
      expect(await fx.inboundLotDetail(again.inboundLotId)).toMatchObject({ receivedQty: 6, unallocatedQty: 0 });
      const refused = await fx.allocate(again.inboundLotId, [[inbound.orderLineIds[0], 6]], 400);
      expect(refused.body.errors).toEqual([expect.objectContaining({ message: '배정 합(6)이 입하 수량(6)에서 P/O 없이 받는 교환 수량(4)을 뺀 값을 넘습니다.' })]);

      // 최종 마감하면 「P/O 없음」 확인 없이 닫히고, ERP 구매입고로는 새로 온 2 만 간다.
      await fx.judge(again, 'ACCEPTED');
      await fx.putaway(again.lots[0].lotId, fx.ids.normalLocation);
      const mark = await fx.erpMark();
      await fx.finalize(again.inboundLotId, 200, false);
      expect(await fx.erpRowsSince(mark)).toEqual([['GR', 2]]);
    });

    it('교환품이 이어진 반품 출고는 취소하지 못하고, 입하 마감을 취소하면 표시가 지워진다', async () => {
      const { rejected, issued } = await returned('EXCHANGE');
      const again = await fx.closedInbound(1, { supplierId: rejected.supplierId });
      expect(await linksOf(again.inboundLotId)).toEqual([[issued, 10, true]]);

      const refused = await fx.cancelIssue(issued, 'request', 400);
      expect(refused.body.errors).toEqual([expect.objectContaining({ code: 'STATE_LOCKED', message: '교환품이 들어와 이어진 반품 출고입니다. 입고 마감 화면에서 교환품 표시를 먼저 빼세요.' })]);

      await fx.reopen(again.inboundLotId);
      expect(await linksOf(again.inboundLotId)).toEqual([]);
      expect(await fx.poReceived(rejected.orderLineIds)).toEqual([0]);
      await fx.cancelIssue(issued, 'request', 202);
    });
  });

  describe('교환품 표시를 사람이 고친다', () => {
    it('후보에는 반품만으로 처분한 건도 나오고, 다른 입하에 이어진 수량은 남은 수량에서 빠진다', async () => {
      // 첫 입하를 「교환」으로 반품했고(A), 교환품으로 온 둘째 입하도 불합격이라 「반품만」으로 돌려보냈다(B).
      const first = await inDefectWarehouse(1, [40]);
      const exchanged = issueIdOf(await fx.supplierReturn(first, [[first.lots[0], 10]], { decisionId: await returnDecision(first, 'EXCHANGE') }));
      const second = await fx.rejectedInDefectWarehouse(1, { supplierId: first.supplierId });
      const returnedOnly = issueIdOf(await fx.supplierReturn(second, [[second.lots[0], 10]], { decisionId: await returnDecision(second, 'RETURN_ONLY') }));
      const third = await fx.closedInbound(1, { supplierId: first.supplierId });
      expect(await linksOf(third.inboundLotId)).toEqual([]);

      expect(await fx.replacementCandidates(third.inboundLotId)).toEqual([
        expect.objectContaining({ goodsIssueId: exchanged, returnPlanCode: 'EXCHANGE', replacementExpected: true, returnedQty: 10, thisLotQty: 0, maxQty: 0, withoutPo: false, nonconformanceId: Number(first.nonconformanceId) }),
        expect.objectContaining({ goodsIssueId: returnedOnly, returnPlanCode: 'RETURN_ONLY', replacementExpected: false, returnedQty: 10, thisLotQty: 0, maxQty: 10, withoutPo: false }),
      ]);
      // 자기에게서 나간 반품은 후보가 아니다.
      expect(await fx.replacementCandidates(second.inboundLotId)).toEqual([expect.objectContaining({ goodsIssueId: exchanged, thisLotQty: 10, maxQty: 10 })]);
    });

    it('⭐ 자동으로 안 이어진 반품에 손으로 잇고, 남은 수량보다 많이 이으면 400', async () => {
      const first = await inDefectWarehouse(1, [40]);
      const exchanged = issueIdOf(await fx.supplierReturn(first, [[first.lots[0], 10]], { decisionId: await returnDecision(first, 'EXCHANGE') }));
      const second = await fx.rejectedInDefectWarehouse(1, { supplierId: first.supplierId });
      const returnedOnly = issueIdOf(await fx.supplierReturn(second, [[second.lots[0], 10]], { decisionId: await returnDecision(second, 'RETURN_ONLY') }));
      const third = await fx.closedInbound(1, { supplierId: first.supplierId });
      const other = await returnedAfterFinalize();
      const { versionNo } = await fx.inboundLotDetail(third.inboundLotId);

      // 교환(A)은 둘째 입하가 다 채웠다 — 셋째 입하에 더 이을 수량이 없다.
      const over = await fx.setReplacements(third.inboundLotId, [[exchanged, 1]], 400);
      expect(over.body.errors).toEqual([expect.objectContaining({ field: 'replacements[0].qty', code: 'RANGE', message: '0 보다 크고 이 반품의 남은 수량(0) 이하여야 합니다.' })]);
      const foreign = await fx.setReplacements(third.inboundLotId, [[other.issued, 1]], 400);
      expect(foreign.body.errors).toEqual([expect.objectContaining({ field: 'replacements[0].goodsIssueId', code: 'INVALID' })]);
      const tooMany = await fx.setReplacements(second.inboundLotId, [[exchanged, 10], [exchanged, 1]], 400);
      expect(tooMany.body.errors).toEqual([expect.objectContaining({ field: 'replacements[1].goodsIssueId', code: 'INVALID' })]);

      await fx.setReplacements(third.inboundLotId, [[returnedOnly, 10]]);
      expect(await linksOf(third.inboundLotId)).toEqual([[returnedOnly, 10, false]]);
      expect((await fx.inboundLotDetail(third.inboundLotId)).versionNo).toBe((versionNo as number) + 1);
      expect(await prisma.inbound_lot_event.count({ where: { inbound_lot_id: BigInt(third.inboundLotId), event_type_code: 'REPLACEMENT_EDITED' } })).toBe(1);

      // 수량을 그대로 다시 보내면 자동 표시는 자동인 채로 남고, 줄이면 사람이 고친 표시가 된다.
      await fx.setReplacements(second.inboundLotId, [[exchanged, 10]]);
      expect(await linksOf(second.inboundLotId)).toEqual([[exchanged, 10, true]]);
      await fx.setReplacements(second.inboundLotId, [[exchanged, 7]]);
      expect(await linksOf(second.inboundLotId)).toEqual([[exchanged, 7, false]]);
    });

    it('⭐ 잘못 이어진 표시를 빼면 그 수량이 P/O 배정으로 돌아갈 수 있다 — 다시 이으려면 배정을 먼저 줄인다', async () => {
      const { inbound, issued } = await returnedAfterFinalize();
      const [order] = inbound.orderLineIds;
      const again = await fx.closedInbound(1, { supplierId: inbound.supplierId, lotQty: 6 });
      expect(await linksOf(again.inboundLotId)).toEqual([[issued, 4, true]]);
      await fx.allocate(again.inboundLotId, [[order, 6]], 400);

      // 교환품이 아니라 새로 주문한 물건이었다 — 표시를 뺀다.
      await fx.setReplacements(again.inboundLotId, []);
      expect(await fx.inboundLotDetail(again.inboundLotId)).toMatchObject({ unallocatedQty: 4 });
      expect(await fx.poReceived([order])).toEqual([12]);
      await fx.allocate(again.inboundLotId, [[order, 6]]);
      expect(await fx.poReceived([order])).toEqual([16]);

      const refused = await fx.setReplacements(again.inboundLotId, [[issued, 4]], 400);
      expect(refused.body.errors).toEqual([expect.objectContaining({
        field: 'replacements', code: 'RANGE',
        message: 'P/O 없이 받는 교환 수량이 4 이 되면 P/O 에 올릴 수 있는 수량은 2 인데 지금 배정이 6 입니다. P/O 배정을 먼저 줄이세요.',
      })]);
      await fx.allocate(again.inboundLotId, [[order, 2]]);
      await fx.setReplacements(again.inboundLotId, [[issued, 4]]);
      expect(await fx.inboundLotDetail(again.inboundLotId)).toMatchObject({ unallocatedQty: 0 });
    });

    it('입하 수량보다 많이 잇지 못하고, 최종 마감한 입하 LOT 의 표시는 고치지 못한다', async () => {
      const rejected = await inDefectWarehouse(2, [40]);
      const issued = issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[0], 10], [rejected.lots[1], 10]], { decisionId: await returnDecision(rejected) }));
      const again = await fx.closedInbound(1, { supplierId: rejected.supplierId });

      const over = await fx.setReplacements(again.inboundLotId, [[issued, 11]], 400);
      expect(over.body.errors).toEqual([expect.objectContaining({ field: 'replacements', code: 'RANGE', message: '교환품 수량 합(11)이 입하 수량(10)을 넘습니다.' })]);

      await fx.judge(again, 'ACCEPTED');
      await fx.putaway(again.lots[0].lotId, fx.ids.normalLocation);
      await fx.finalize(again.inboundLotId);
      const locked = await fx.setReplacements(again.inboundLotId, [[issued, 10]], 409);
      expect(locked.body.errors).toEqual([expect.objectContaining({ code: 'INBOUND_LOT_FINALIZED' })]);
    });
  });

  describe('조회', () => {
    const get = async (path: string) => (await fx.http.get(`/api${path}`).set('Cookie', fx.cookie).expect(200)).body as Record<string, unknown>;

    it('⭐ 교환이 다 돌아오면 반품 처분 · 반품 출고 · 교환품 입하에 돌아온 수량이 보인다', async () => {
      // 다른 반품 처분의 교환품이 이미 들어와 있다 — 이 처분의 수량에 섞이지 않는다.
      const other = await inDefectWarehouse(1);
      await fx.supplierReturn(other, [[other.lots[0], 10]], { decisionId: await returnDecision(other, 'EXCHANGE') });
      await fx.closedInbound(1, { supplierId: other.supplierId });

      const rejected = await inDefectWarehouse(2, [40]);
      const decisionId = await returnDecision(rejected, 'EXCHANGE');
      const issued = issueIdOf(await fx.supplierReturn(rejected, [[rejected.lots[0], 10], [rejected.lots[1], 10]], { decisionId }));
      expect(await get(`/quality/disposition-decisions/${String(decisionId)}`)).toMatchObject({ returnPlanCode: 'EXCHANGE', replacedQty: 0 });

      const part = await fx.closedInbound(1, { supplierId: rejected.supplierId, lotQty: 12 });
      expect(await get(`/quality/disposition-decisions/${String(decisionId)}`)).toMatchObject({ replacedQty: 12 });
      const rest = await fx.closedInbound(1, { supplierId: rejected.supplierId, lotQty: 8 });

      expect(await get(`/quality/disposition-decisions/${String(decisionId)}`)).toMatchObject({ decisionQty: 20, replacedQty: 20 });
      expect((await get(`/logistics/goods-issues/${String(issued)}`)).goodsIssue).toMatchObject({ returnPlanCode: 'EXCHANGE', replacementExpected: true, replacedQty: 20 });
      const listed = (await get(`/logistics/goods-issues?issueTypeCode=SUPPLIER_RETURN&size=200`)).items as { goodsIssueId: number; replacedQty: number }[];
      expect(listed.find((row) => row.goodsIssueId === issued)).toMatchObject({ returnPlanCode: 'EXCHANGE', replacedQty: 20 });
      const nonconformance = await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: rejected.nonconformanceId } });
      const goodsIssueNo = (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: BigInt(issued) } })).goods_issue_no;
      const link = { goodsIssueId: issued, goodsIssueNo, returnPlanCode: 'EXCHANGE', nonconformanceId: Number(rejected.nonconformanceId), nonconformanceNo: nonconformance.nonconformance_no, auto: true, withoutPo: false };
      expect((await fx.inboundLotDetail(part.inboundLotId)).replacements).toEqual([{ ...link, qty: 12 }]);
      expect((await fx.inboundLotDetail(rest.inboundLotId)).replacements).toEqual([{ ...link, qty: 8 }]);
      // 교환품이 아닌 입하 · 반품이 아닌 출고에는 빈 값이 실린다.
      expect((await fx.inboundLotDetail(rejected.inboundLotId)).replacements).toEqual([]);
    });

    it('처분 없이 낸 반품의 교환품은 구분 · 부적합이 비고 P/O 없이 받는 표시로 나온다', async () => {
      const { inbound, issued } = await returnedAfterFinalize();
      const again = await fx.closedInbound(1, { supplierId: inbound.supplierId, lotQty: 6 });

      expect((await fx.inboundLotDetail(again.inboundLotId)).replacements).toEqual([
        expect.objectContaining({ goodsIssueId: issued, returnPlanCode: null, nonconformanceId: null, nonconformanceNo: null, qty: 4, auto: true, withoutPo: true }),
      ]);
      expect((await get(`/logistics/goods-issues/${String(issued)}`)).goodsIssue).toMatchObject({ returnPlanCode: null, replacedQty: 4 });
    });
  });

  it('P/O 를 안 이은 수량이 남은 입하 LOT 만 고른다 — 반품한 수량과 P/O 없이 받는 교환 수량은 남은 것이 아니다', async () => {
    type Listed = { inboundLotId: number; receivedQty: number; returnedQty: number; unallocatedQty: number; poAllocations: { qty: number }[]; replacements: { withoutPo: boolean }[] };
    const listed = async (query: string): Promise<{ items: Listed[]; total: number }> => {
      const { body } = await fx.http.get(`/api/logistics/inbound-lots?plantId=${String(fx.ids.plant)}&size=200${query}`).set('Cookie', fx.cookie).expect(200);
      return { items: body.items as Listed[], total: body.page.total as number };
    };
    const { inbound } = await returnedAfterFinalize();
    await fx.closedInbound(1, { supplierId: inbound.supplierId, lotQty: 4 });
    await fx.closedInbound(1);
    const all = await listed('');
    const [open, settled] = [await listed('&hasUnallocated=true'), await listed('&hasUnallocated=false')];
    expect(open.items).toEqual(all.items.filter((row) => row.unallocatedQty > 0));
    expect(settled.items).toEqual(all.items.filter((row) => row.unallocatedQty <= 0));
    expect([open.total, settled.total]).toEqual([open.items.length, settled.items.length]);
    expect(open.items.length).toBeGreaterThan(0);
    // 배정이 덜 됐지만 반품 · 교환으로 다 설명되는 LOT 이 실제로 섞여 있어야 뜻이 있다.
    const short = settled.items.filter((row) => row.poAllocations.reduce((sum, each) => sum + each.qty, 0) < row.receivedQty);
    expect(short.some((row) => row.returnedQty > 0)).toBe(true);
    expect(short.some((row) => row.returnedQty === 0 && row.replacements.some((each) => each.withoutPo))).toBe(true);
  });
});
