/**
 * 피처 017 이야기 1·2·6 — 투입·실적 단말 분리와 최종 마감 일괄 매칭(omf-all-around#363). 시험 이름 앞의 ID 는 verification.md 의 것이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number, minute = 0) => `2026-11-27T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('피처 017 최종 마감 매칭 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCM17');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  describe('US6 투입 스캔을 쓰지 않는 공정', () => {
    it('Q17·US6-4·FR-028 스캔 미사용 공정 W/O — W/O 응답 materialInputManaged=false, 투입 API 400 「이 공정은 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다」', async () => {
      const { workOrderId } = await fx.released('q_10', 100, 1);
      const detail = await fx.http().get(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).expect(200);
      expect(detail.body.materialInputManaged).toBe(false);
      const lot = await fx.materialLot('B');
      const response = await fx.consume(workOrderId, lot, 10, AT(1)).expect(400);
      expect(response.body.errors).toEqual([expect.objectContaining({
        field: 'workOrderId', code: 'STATE_LOCKED', message: '이 공정은 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다',
      })]);
      expect(await prisma.material_consumption.count({ where: { work_order_id: workOrderId } })).toBe(0);
      // 반제품 투입도 사람 투입이라 같다 — 016 ABC 공정 20 은 스캔 미사용이다.
      const abc20 = await fx.released('abc1_20', 100, 1);
      const wip = await prisma.lot.create({ data: {
        lot_no: `${fx.prefix}-${fx.run}-W${randomUUID().slice(0, 4)}`, item_id: fx.wip.ids.itemAbc, lot_type_code: 'WIP', plant_id: fx.wip.ids.plant,
        initial_qty: 100, uom_id: fx.uom, source_type_code: 'WORK_ORDER', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
      } });
      const wipInput = await fx.consume(abc20.workOrderId, { lotId: wip.lot_id, itemId: wip.item_id }, 5, AT(1, 10)).expect(400);
      expect(wipInput.body.errors[0].message).toBe('이 공정은 투입 스캔을 쓰지 않습니다 — 출고된 자재로 매칭합니다');
    });
  });
});
