/**
 * 공급사 교환 · 공급처 재작업(사용자 결정 2026-12-25) — 반품할 때 구분을 적어 두면 다시 들어온 물건을 「지난번 반품의 교환품」으로 잇는다.
 * 실제 API 로 입하 → 불합격 → 반품 처분 → 반품 출고 → 다시 입하까지 돈다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture, RejectedInbound } from './support/iqc-fail-fixture';

describe('공급사 교환 · 공급처 재작업 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, 'SRRP');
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

    it('반품이 아닌 처분과 공장간 반송에 구분을 실으면 400 이다', async () => {
      const rejected = await fx.rejected(1);
      const scrap = await fx.decide(rejected.nonconformanceId, 'SCRAP', 10, 400, { returnPlanCode: 'EXCHANGE' });
      expect(scrap.body.errors).toEqual([expect.objectContaining({ field: 'returnPlanCode', message: '반품 구분은 반품 처분에만 적습니다.' })]);

      // 다른 공장에서 받아 도착 검사에서 불합격한 자재의 반품은 공급사가 아니라 보낸 공장으로 돌아간다.
      const { arrival } = await fx.arrivedAtOtherPlant(1);
      await fx.judge(arrival, 'REJECTED');
      const arrived = await prisma.nonconformance.findFirstOrThrow({ where: { inspection_request_id: BigInt(arrival.requestId) } });
      const sendBack = await fx.decide(arrived.nonconformance_id, 'RETURN', 10, 400, { returnPlanCode: 'EXCHANGE' });
      expect(sendBack.body.errors).toEqual([expect.objectContaining({ field: 'returnPlanCode', message: '공장간 반송에는 반품 구분을 적지 않습니다.' })]);

      expect(await prisma.disposition_decision.count({ where: { nonconformance_id: { in: [rejected.nonconformanceId, arrived.nonconformance_id] } } })).toBe(0);
    });
  });
});
