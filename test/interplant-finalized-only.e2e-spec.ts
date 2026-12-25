/**
 * 공장을 넘기는 자재는 보낸 공장의 입고 마감(입하 LOT 최종 마감)이 끝난 것만이다(사용자 결정 2026-12-25) —
 * 받는 공장의 도착 검사가 보낸 공장의 입고 마감 · 구매입고를 막지 않게.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'IPFO';

describe('공장간 이동 — 입고 마감이 끝난 자재만 (e2e)', () => {
  let app: INestApplication;
  let fx: IqcFailFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    fx = new IqcFailFixture(app, app.get(PrismaService), PREFIX);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  it('⭐ 입고 마감 전인 입하 LOT 의 자재는 400 이고, 마감하면 넘어간다', async () => {
    const inbound = await fx.closedInbound(1);
    await fx.judge(inbound, 'ACCEPTED');
    await fx.putaway(inbound.lots[0].lotId, fx.ids.normalLocation);

    const refused = await fx.sendToOtherPlant(inbound.lots, 400);
    expect(refused.body.errors).toEqual([expect.objectContaining({ field: 'lines[0].lotId', code: 'STATE_LOCKED' })]);
    expect(await fx.stockOf(inbound.lots[0].lotId)).toEqual([['normal', 'NORMAL', 10]]);

    await fx.finalize(inbound.inboundLotId);
    const sent = await fx.sendToOtherPlant(inbound.lots);
    expect(sent.body.stockTransfer.interPlant).toBe(true);
  });
});
