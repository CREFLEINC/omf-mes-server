/**
 * 공장간 반송(사용자 결정 2026-12-25) — 다른 공장에서 받아 도착 검사에서 불합격한 자재를 「반품」 처분으로 보낸 공장의 불량창고에 돌려보낸다.
 * 준비물의 `plant` 가 보낸 공장, `otherPlant()` 가 받는(도착 검사를 한) 공장이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'IPRT';

describe('공장간 반송 (e2e)', () => {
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

  const returnsOf = (decisionId: number) => prisma.stock_transfer.findMany({ where: { return_decision_id: BigInt(decisionId) }, include: { stock_transfer_line: true } });

  describe('반송 반출', () => {
    it('⭐ 반품 처분의 LOT 을 보낸 공장 불량창고로 반송한다', async () => {
      const { arrival, decisionId } = await fx.returnDecided(2);
      const far = await fx.otherPlant();
      const mark = await fx.erpMark();

      const sent = await fx.returnToSender(decisionId, arrival.lots);

      const [transfer] = await returnsOf(decisionId);
      expect(sent.body.stockTransfer).toEqual(expect.objectContaining({ stockTransferId: Number(transfer.stock_transfer_id), transferTypeCode: 'INTERPLANT_RETURN' }));
      expect(transfer.stock_transfer_line.map((line) => Number(line.lot_id)).sort()).toEqual(arrival.lots.map((lot) => lot.lotId).sort());
      // 반출 때도 도착 때도 ERP 로 보내지 않는다 — 하루 합산이 줍는 표시도 없다.
      expect(transfer.erp_move_daily).toBe(false);
      expect(await fx.erpRowsSince(mark)).toEqual([]);
      for (const lot of arrival.lots) {
        // 받는 공장 창고에서 빠져 보낸 공장 불량창고에 「이동 중」으로 서 있다. 도착 전이라 LOT 은 아직 받는 공장 소속이고 불량 그대로다.
        const balances = await prisma.inventory_balance.findMany({ where: { lot_id: BigInt(lot.lotId), on_hand_qty: { gt: 0 } } });
        expect(balances.map((row) => [row.warehouse_id, row.inventory_status_code, row.on_hand_qty.toNumber()])).toEqual([[fx.ids.defect, 'IN_TRANSIT', 10]]);
        expect(await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(lot.lotId) }, select: { plant_id: true, status_code: true } }))
          .toEqual({ plant_id: far.plantId, status_code: 'DEFECTIVE' });
      }
    });

    it('다른 부적합의 LOT 이나 일부 수량은 400 이다', async () => {
      const mine = await fx.returnDecided(1);
      const other = await fx.returnDecided(1);

      const foreign = await fx.returnToSender(mine.decisionId, other.arrival.lots, 400);
      const partial = await fx.returnToSender(mine.decisionId, mine.arrival.lots, 400, {}, 4);

      expect(foreign.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', message: '이 반품 처분의 LOT 이 아닙니다.' })]);
      expect(partial.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].requestedQty', code: 'INVALID' })]);
      expect(await returnsOf(mine.decisionId)).toEqual([]);
    });

    it('받는 곳이 보낸 공장의 불량창고가 아니면 400 이다', async () => {
      const { arrival, decisionId } = await fx.returnDecided(1);

      // 보낸 공장의 일반 창고 — 불합격 자재가 쓸 수 있는 재고 자리에 선다.
      const toNormal = await fx.returnToSender(decisionId, arrival.lots, 400, { toWarehouseId: Number(fx.ids.normal), toLocationId: fx.ids.normalLocation });

      expect(toNormal.body.errors).toEqual([expect.objectContaining({ field: 'toWarehouseId', message: '반송은 보낸 공장의 불량창고로만 보냅니다.' })]);
      expect(await returnsOf(decisionId)).toEqual([]);
    });

    it('반품 처분 없이는 반송하지 못하고, 반송이 아닌 이동에는 반품 처분을 싣지 못한다', async () => {
      const { arrival, decisionId } = await fx.returnDecided(1);
      // 외부 공급사 입하의 반품 처분 — 돌려보낼 곳이 공급사다.
      const supplier = await fx.rejected(1);
      const supplierReturn = (await fx.decide(supplier.nonconformanceId, 'RETURN', 10)).body.dispositionDecisionId as number;

      const missing = await fx.returnToSender(null, arrival.lots, 400);
      const wrongKind = await fx.returnToSender(supplierReturn, arrival.lots, 400);
      const notReturn = await fx.returnToSender(decisionId, arrival.lots, 400, { transferTypeCode: 'NORMAL' });

      expect(missing.body.errors).toEqual([expect.objectContaining({ field: 'returnDecisionId', code: 'REQUIRED' })]);
      expect(wrongKind.body.errors).toEqual([expect.objectContaining({ field: 'returnDecisionId', message: '공장간 이동 도착 검사의 반품 처분이 아닙니다.' })]);
      expect(notReturn.body.errors).toEqual([expect.objectContaining({ field: 'returnDecisionId', message: '반송이 아닌 이동에는 반품 처분을 싣지 않습니다.' })]);
      expect(await returnsOf(decisionId)).toEqual([]);
    });

    it('같은 LOT 을 두 번 반송하지 못한다', async () => {
      const { arrival, decisionId } = await fx.returnDecided(2);
      await fx.returnToSender(decisionId, [arrival.lots[0]]);

      const again = await fx.returnToSender(decisionId, [arrival.lots[0]], 400);
      // 같은 처분의 남은 LOT 은 따로 보낼 수 있다.
      await fx.returnToSender(decisionId, [arrival.lots[1]]);

      expect(again.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', message: '이미 반송한 LOT 입니다.' })]);
      expect(await returnsOf(decisionId)).toHaveLength(2);
    });
  });
});
