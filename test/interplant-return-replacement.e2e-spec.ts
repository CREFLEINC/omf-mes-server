/**
 * 공장간 교환 · 재작업(사용자 결정 2026-12-25) — 도착 검사에서 불합격해 보낸 공장으로 반송한 자재를, 보낸 공장이 다른 것으로 바꿔 보내거나
 * 손봐서 다시 보낸다. 준비물의 `plant` 가 보낸 공장, `otherPlant()` 가 받는(도착 검사를 한) 공장이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'IPRP';

describe('공장간 교환 · 재작업 (e2e)', () => {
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

  const transferIdOf = (response: { body: unknown }) => (response.body as { stockTransfer: { stockTransferId: number } }).stockTransfer.stockTransferId;
  /** 구분을 적어 반송 반출까지 끝낸 상태 — 돌려주는 것은 반송 전표 id 다. */
  const returned = async (lotCount: number, plan?: string) => {
    const decided = await fx.returnDecided(lotCount, plan);
    const sent = await fx.returnToSender(decided.decisionId, decided.arrival.lots);
    return { ...decided, returnTransferId: transferIdOf(sent) };
  };
  /** 보낸 공장이 새 LOT 을 다시 보내 받는 공장에 도착한 상태 — 돌려주는 것은 그 이동 전표 id 다. */
  const resent = async (lotCount: number) => {
    const { stockTransferId } = await fx.sentToOtherPlant(lotCount);
    await fx.arrive(stockTransferId);
    return stockTransferId;
  };
  const linksOf = async (stockTransferId: number) => (await prisma.stock_transfer_replacement.findMany({
    where: { stock_transfer_id: BigInt(stockTransferId) }, orderBy: { stock_transfer_replacement_id: 'asc' },
  })).map((row) => [Number(row.return_stock_transfer_id), row.replaced_qty.toNumber(), row.linked_automatically]);
  /** 앞 시험이 남긴 교환 대기 반송을 치운다 — 남아 있으면 다음 시험의 도착이 그것부터 잇는다. */
  const settleEarlierReturns = () => prisma.$executeRaw`
    UPDATE quality.disposition_decision d SET return_plan_code = 'RETURN_ONLY'
     WHERE d.return_plan_code <> 'RETURN_ONLY'
       AND d.disposition_decision_id IN (SELECT rt.return_decision_id FROM logistics.stock_transfer rt WHERE rt.stock_transfer_no IS NOT NULL AND rt.return_decision_id IS NOT NULL)
       AND d.nonconformance_id IN (SELECT nc.nonconformance_id FROM quality.nonconformance nc WHERE nc.item_id = ${fx.ids.item})`;

  describe('반품 구분', () => {
    it.each(['RETURN_ONLY', 'EXCHANGE', 'SUPPLIER_REWORK'])('도착 검사 불합격의 반품 처분에 %s 를 적고 그대로 반송한다', async (plan) => {
      const { arrival, decisionId } = await fx.returnDecided(1, plan);

      const decision = await fx.session(fx.http.get(`/api/quality/disposition-decisions/${String(decisionId)}`)).expect(200);
      expect(decision.body).toMatchObject({ returnPlanCode: plan, returnMethodCode: 'INTERPLANT_RETURN' });
      // 구분은 이름표다 — 반송 반출은 구분과 무관하게 같다.
      const sent = await fx.returnToSender(decisionId, arrival.lots);
      expect(sent.body.stockTransfer).toMatchObject({ transferTypeCode: 'INTERPLANT_RETURN', returnDecisionId: decisionId });
    });
  });

  describe('교환품 잇기', () => {
    beforeEach(settleEarlierReturns);

    it.each(['EXCHANGE', 'SUPPLIER_REWORK'])('⭐ %s 로 반송한 뒤 같은 품목이 다시 도착하면 그 반송의 교환품으로 표시된다', async (plan) => {
      const { returnTransferId } = await returned(1, plan);

      // 반송한 것은 10 인데 20 이 왔다 — 반송한 양까지만 교환품이고 나머지는 평소 이동이다.
      const again = await resent(2);

      expect(await linksOf(again)).toEqual([[returnTransferId, 10, true]]);
      // 표시는 이름표다 — 다시 온 것도 평소처럼 도착 검사를 받는다.
      expect(await prisma.inspection_request.count({ where: { stock_transfer_id: BigInt(again), target_type_code: 'TRANSFER_ARRIVAL' } })).toBe(1);
    });

    it('「반품만」으로 반송했거나 구분을 안 적은 반송에는 잇지 않는다', async () => {
      await returned(1, 'RETURN_ONLY');
      await returned(1);

      expect(await linksOf(await resent(1))).toEqual([]);
    });

    it('반송이 여럿이면 오래된 것부터 잇고, 이미 이어진 양은 다음 도착이 다시 잇지 않는다', async () => {
      // 처분을 둘 다 낸 뒤에 반송한다 — 반송이 나간 뒤의 도착은 무엇이든 그 반송의 교환품으로 이어진다(둘째 건의 처음 도착도).
      const one = await fx.returnDecided(1, 'EXCHANGE');
      const two = await fx.returnDecided(2, 'SUPPLIER_REWORK');
      const older = transferIdOf(await fx.returnToSender(one.decisionId, one.arrival.lots));
      const newer = transferIdOf(await fx.returnToSender(two.decisionId, two.arrival.lots));

      const first = await resent(2);
      const second = await resent(2);

      // 처음 20: 오래된 반송 10 을 채우고 남은 10 을 새 반송에. 다음 20: 새 반송의 남은 10 만 — 반송은 다 찼다.
      expect(await linksOf(first)).toEqual([[older, 10, true], [newer, 10, true]]);
      expect(await linksOf(second)).toEqual([[newer, 10, true]]);
      expect(await linksOf(await resent(1))).toEqual([]);
    });

    it('반대 방향으로 온 이동 · 같은 공장 안 이동 · 반송의 도착에는 잇지 않는다', async () => {
      // 받는 공장이 합격해 둔 자재 — 반송이 나가기 전에 받아 둔다(반송 뒤의 도착은 교환품으로 이어진다).
      const { arrival } = await fx.arrivedAtOtherPlant(1);
      await fx.judge(arrival, 'ACCEPTED');
      const { returnTransferId } = await returned(1, 'EXCHANGE');

      // 반송이 보낸 공장에 도착 — 반송 자신은 교환품이 아니다.
      await fx.arrive(returnTransferId);
      // 받는 공장이 합격한 자재를 보낸 공장으로 보통 이동으로 보낸다 — 반송과 같은 방향이라 그 반송의 교환품일 수 없다.
      const sameWay = await fx.returnToSender(null, arrival.lots, 201, { transferTypeCode: 'NORMAL', toWarehouseId: Number(fx.ids.normal), toLocationId: fx.ids.normalLocation });
      const sameWayId = transferIdOf(sameWay);
      await fx.arrive(sameWayId);
      // 보낸 공장 안에서 창고만 옮긴다.
      const inbound = await fx.closedInbound(1);
      await fx.judge(inbound, 'ACCEPTED');
      await fx.putaway(inbound.lots[0].lotId, fx.ids.normalLocation);
      const withinId = transferIdOf(await fx.sendWithinPlant(inbound.lots));
      await fx.arrive(withinId);

      expect(await prisma.stock_transfer_replacement.count({
        where: { stock_transfer_id: { in: [BigInt(returnTransferId), BigInt(sameWayId), BigInt(withinId)] } },
      })).toBe(0);
      // 기다리던 반송은 그대로 남아 다음에 제대로 온 것이 잇는다.
      expect(await linksOf(await resent(1))).toEqual([[returnTransferId, 10, true]]);
    });
  });

  describe('후보 · 표시 수정', () => {
    beforeEach(settleEarlierReturns);

    it('⭐ 후보에는 「반품만」 반송도 나오고, 남은 수량은 다른 이동에 이어진 만큼 준다', async () => {
      const one = await fx.returnDecided(1, 'EXCHANGE');
      const two = await fx.returnDecided(2, 'RETURN_ONLY');
      const exchanged = transferIdOf(await fx.returnToSender(one.decisionId, one.arrival.lots));
      const returnedOnly = transferIdOf(await fx.returnToSender(two.decisionId, two.arrival.lots));
      const earlier = await resent(1);

      const again = await resent(1);

      const mine = (await fx.transferReplacementCandidates(again)).filter((row) => [exchanged, returnedOnly].includes(row.returnStockTransferId as number));
      const no = async (id: bigint) => (await prisma.nonconformance.findUniqueOrThrow({ where: { nonconformance_id: id } })).nonconformance_no;
      expect(mine).toEqual([
        // 앞 이동이 교환 반송 10 을 다 채웠다 — 더 이을 자리가 없다.
        expect.objectContaining({
          returnStockTransferId: exchanged, itemId: Number(fx.ids.item), returnPlanCode: 'EXCHANGE', nonconformanceId: Number(one.nonconformanceId),
          nonconformanceNo: await no(one.nonconformanceId), returnedQty: 10, thisTransferQty: 0, maxQty: 0,
        }),
        expect.objectContaining({ returnStockTransferId: returnedOnly, returnPlanCode: 'RETURN_ONLY', returnedQty: 20, thisTransferQty: 0, maxQty: 20 }),
      ]);
      expect((await fx.transferReplacementCandidates(earlier)).find((row) => row.returnStockTransferId === exchanged))
        .toMatchObject({ thisTransferQty: 10, maxQty: 10 });
      // 도착 전의 이동 · 반송 전표에는 후보가 없다.
      const { stockTransferId: onTheWay } = await fx.sentToOtherPlant(1);
      expect(await fx.transferReplacementCandidates(onTheWay)).toEqual([]);
      expect(await fx.transferReplacementCandidates(exchanged)).toEqual([]);
      await fx.session(fx.http.get('/api/logistics/stock-transfers/999999999/replacement-candidates')).expect(404);
    });

    it('⭐ 자동 표시를 빼고 「반품만」 반송에 손으로 잇는다', async () => {
      const one = await fx.returnDecided(1, 'EXCHANGE');
      const two = await fx.returnDecided(1, 'RETURN_ONLY');
      const exchanged = transferIdOf(await fx.returnToSender(one.decisionId, one.arrival.lots));
      const returnedOnly = transferIdOf(await fx.returnToSender(two.decisionId, two.arrival.lots));
      const again = await resent(2);
      expect(await linksOf(again)).toEqual([[exchanged, 10, true]]);
      const version = async () => (await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: BigInt(again) } })).version_no;
      const before = await version();

      // 수량이 그대로인 표시는 자동 그대로 두고, 새로 이은 것만 사람이 한 것으로 남는다.
      const added = await fx.setTransferReplacements(again, [[exchanged, 10], [returnedOnly, 10]]);
      expect(await linksOf(again)).toEqual([[exchanged, 10, true], [returnedOnly, 10, false]]);
      expect((added.body.items as { returnStockTransferId: number; thisTransferQty: number }[]).filter((row) => [exchanged, returnedOnly].includes(row.returnStockTransferId))
        .map((row) => row.thisTransferQty)).toEqual([10, 10]);

      await fx.setTransferReplacements(again, [[returnedOnly, 10]]);
      expect(await linksOf(again)).toEqual([[returnedOnly, 10, false]]);
      await fx.setTransferReplacements(again, []);
      expect(await linksOf(again)).toEqual([]);
      // 표시는 이름표다 — 전표의 판 번호를 올리지 않는다.
      expect(await version()).toBe(before);
      // 빼 둔 교환 반송은 다음에 온 이동이 다시 잇는다.
      expect(await linksOf(await resent(1))).toEqual([[exchanged, 10, true]]);
    });

    it('후보가 아니거나 수량이 넘으면 400 이고 표시는 그대로다', async () => {
      const one = await fx.returnDecided(2, 'EXCHANGE');
      const exchanged = transferIdOf(await fx.returnToSender(one.decisionId, one.arrival.lots));
      const again = await resent(1);
      const other = await resent(1);
      const errorsOf = async (replacements: readonly (readonly [number, number])[]) =>
        ((await fx.setTransferReplacements(again, replacements, 400)).body.errors as { field: string; code: string }[]).map((error) => [error.field, error.code]);

      // 반송이 아닌 전표 · 같은 반송 두 번.
      expect(await errorsOf([[other, 5]])).toEqual([['replacements[0].returnStockTransferId', 'INVALID']]);
      expect(await errorsOf([[exchanged, 5], [exchanged, 5]])).toEqual([['replacements[1].returnStockTransferId', 'INVALID']]);
      // 0 이하 · 그 반송의 남은 수량(20 − 다른 이동 10 = 10) 초과.
      expect(await errorsOf([[exchanged, 0]])).toEqual([['replacements[0].qty', 'RANGE']]);
      expect(await errorsOf([[exchanged, 11]])).toEqual([['replacements[0].qty', 'RANGE']]);
      expect(await linksOf(again)).toEqual([[exchanged, 10, true]]);
    });

    it('받은 수량을 넘겨 잇지 못한다', async () => {
      const one = await fx.returnDecided(1, 'RETURN_ONLY');
      const two = await fx.returnDecided(1, 'RETURN_ONLY');
      const first = transferIdOf(await fx.returnToSender(one.decisionId, one.arrival.lots));
      const second = transferIdOf(await fx.returnToSender(two.decisionId, two.arrival.lots));
      const again = await resent(1);

      // 반송마다 남은 수량은 10 씩이지만 이 이동이 받은 것이 10 이다.
      const refused = await fx.setTransferReplacements(again, [[first, 10], [second, 10]], 400);

      expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'replacements', code: 'RANGE' })]);
      expect(await linksOf(again)).toEqual([]);
    });

    it('도착 전의 이동 · 공장간 반송 · 같은 공장 안의 이동에는 표시를 붙이지 못한다', async () => {
      const { returnTransferId } = await returned(1, 'RETURN_ONLY');
      // 반송도 보낸 공장에 도착 확정까지 했다 — 그래도 반송 자신은 교환품이 될 수 없다.
      await fx.arrive(returnTransferId);
      const { stockTransferId: onTheWay } = await fx.sentToOtherPlant(1);
      const inbound = await fx.closedInbound(1);
      await fx.judge(inbound, 'ACCEPTED');
      await fx.putaway(inbound.lots[0].lotId, fx.ids.normalLocation);
      const withinId = transferIdOf(await fx.sendWithinPlant(inbound.lots));
      await fx.arrive(withinId);

      for (const id of [onTheWay, returnTransferId, withinId]) {
        const refused = await fx.setTransferReplacements(id, [[returnTransferId, 10]], 400);
        expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'stockTransferId', code: 'STATE_LOCKED' })]);
      }
      await fx.setTransferReplacements(999999999, [], 404);
      expect(await prisma.stock_transfer_replacement.count({ where: { return_stock_transfer_id: BigInt(returnTransferId) } })).toBe(0);
    });
  });

  describe('조회 칸', () => {
    beforeEach(settleEarlierReturns);

    it('⭐ 다시 온 이동 · 반송 전표 · 반품 처분이 교환품이 얼마나 돌아왔는지 보여 준다', async () => {
      const one = await fx.returnDecided(2, 'EXCHANGE');
      const returnId = transferIdOf(await fx.returnToSender(one.decisionId, one.arrival.lots));
      const returnNo = (await prisma.stock_transfer.findUniqueOrThrow({ where: { stock_transfer_id: BigInt(returnId) } })).stock_transfer_no;
      const transferOf = async (id: number) =>
        (await fx.session(fx.http.get(`/api/logistics/stock-transfers/${String(id)}`)).expect(200)).body.stockTransfer as Record<string, unknown>;
      const decisionOf = async () =>
        (await fx.session(fx.http.get(`/api/quality/disposition-decisions/${String(one.decisionId)}`)).expect(200)).body as Record<string, unknown>;
      expect(await transferOf(returnId)).toMatchObject({ returnPlanCode: 'EXCHANGE', replacedQty: 0, replacements: [] });
      expect(await decisionOf()).toMatchObject({ returnMethodCode: 'INTERPLANT_RETURN', replacedQty: 0 });

      // 20 을 돌려보냈고 10 만 다시 왔다 — 도착 확정 응답이 방금 붙은 표시를 싣는다.
      const { stockTransferId: again } = await fx.sentToOtherPlant(1);
      const arrived = (await fx.arrive(again)).body.stockTransfer as Record<string, unknown>;

      const link = { returnStockTransferId: returnId, returnStockTransferNo: returnNo, qty: 10, auto: true };
      expect(arrived).toMatchObject({ returnPlanCode: null, replacedQty: 0, replacements: [link] });
      expect(await transferOf(again)).toMatchObject({ replacements: [link] });
      expect(await transferOf(returnId)).toMatchObject({ replacedQty: 10, replacements: [] });
      expect(await decisionOf()).toMatchObject({ replacedQty: 10 });
      const listed = (await fx.session(fx.http.get('/api/logistics/stock-transfers').query({ size: 100 })).expect(200)).body.items as Record<string, unknown>[];
      expect(listed.find((row) => row.stockTransferId === again)).toMatchObject({ replacements: [link] });
      expect(listed.find((row) => row.stockTransferId === returnId)).toMatchObject({ returnPlanCode: 'EXCHANGE', replacedQty: 10 });

      // 나머지 10 이 마저 오면 반송한 양을 다 채운다. 사람이 고친 표시는 auto = false 로 보인다.
      const rest = await resent(1);
      expect(await transferOf(returnId)).toMatchObject({ replacedQty: 20 });
      expect(await decisionOf()).toMatchObject({ decisionQty: 20, replacedQty: 20 });
      await fx.setTransferReplacements(rest, [[returnId, 5]]);
      expect(await transferOf(rest)).toMatchObject({ replacements: [{ ...link, qty: 5, auto: false }] });
      expect(await decisionOf()).toMatchObject({ replacedQty: 15 });
    });
  });
});
