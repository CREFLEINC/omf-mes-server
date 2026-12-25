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
});
