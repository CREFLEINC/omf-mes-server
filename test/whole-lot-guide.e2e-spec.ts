/**
 * 품목 단위 피킹 1단계 ② — 통째 지시서 위치 안내 · 집기 전 출고 예정 · 집을 재고 있음(PDA 홈 배지)(사용자 결정 2026-12-14).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WLG${randomUUID().slice(0, 6)}`;

type Item = { plannedIssueQty: number; remainingQty: number; locations: { locationId: number; locationCode: string; locationAlias: string | null; qty: number }[] };

describe('통째 지시서 위치 안내·집을 재고 있음 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  const item = async (orderId: number): Promise<Item> => (await fx.detail(orderId).expect(200)).body.items[0] as Item;

  it('위치 안내는 남은 양만큼 오래된 LOT 의 위치를 합쳐 보이고 LOT 번호는 없다 — 집기 전 출고 예정은 완료 미리보기와 같다', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 100, '2026-10-01T00:00:00Z');
    await fx.lot(s.l1, 'X', 30, '2026-10-02T00:00:00Z');
    await fx.lot(s.l2, 'X', 100, '2026-10-03T00:00:00Z');
    await fx.lot(s.l2, 'X', 100, '2026-10-04T00:00:00Z');
    await prisma.location.update({ where: { location_id: s.l1.locationId }, data: { alias_name: '안내A열' } });
    const { orderId } = await fx.released(s.lineId, 'X50', 3);

    const before = await item(orderId);
    expect(before.locations).toEqual([
      { locationId: Number(s.l1.locationId), locationCode: expect.any(String), locationAlias: '안내A열', qty: 130 },
      { locationId: Number(s.l2.locationId), locationCode: expect.any(String), locationAlias: null, qty: 100 },
    ]);
    const preview = (await fx.preview(orderId).expect(200)).body;
    expect(before.plannedIssueQty).toBe(230);
    expect(preview.items[0].issueQty).toBe(230);

    await fx.pickLot(orderId, a.lotNo).expect(200);
    const after = await item(orderId);
    expect([after.remainingQty, after.plannedIssueQty]).toEqual([50, 100]);
    expect(after.locations.map((l) => [l.locationId, l.qty])).toEqual([[Number(s.l1.locationId), 30], [Number(s.l2.locationId), 100]]);
  });

  it('배포 뒤 들어온 LOT 도 위치 안내와 집기 전 출고 예정에 든다', async () => {
    const s = await fx.scene();
    await fx.lot(s.l1, 'X', 30, '2026-10-01T00:00:00Z');
    const { orderId } = await fx.released(s.lineId, 'X50');
    await fx.lot(s.l2, 'X', 100, '2026-10-02T00:00:00Z');

    const now = await item(orderId);
    expect(now.plannedIssueQty).toBe(130);
    expect(now.locations.map((l) => [l.locationId, l.qty])).toEqual([[Number(s.l1.locationId), 30], [Number(s.l2.locationId), 100]]);
  });

  it('다른 지시서가 집은 LOT 의 위치는 안내에 없다', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 50, '2026-10-01T00:00:00Z');
    await fx.lot(s.l2, 'X', 50, '2026-10-02T00:00:00Z');
    const mine = await fx.released(s.lineId, 'X50');
    const other = await fx.released(await fx.lineBeside(s.lineId), 'X50');
    expect((await item(mine.orderId)).locations.map((l) => l.locationId)).toEqual([Number(s.l1.locationId)]);

    await fx.pickLot(other.orderId, a.lotNo).expect(200);
    // 집힌 LOT 이 다른 자리에 더 들어와도 그 LOT 은 다른 지시서 몫이다(완료 미리보기와 같다).
    await fx.more(a.lotId, s.l2, 'X', 20);
    expect((await item(mine.orderId)).locations.map((l) => [l.locationId, l.qty])).toEqual([[Number(s.l2.locationId), 50]]);
  });

  it('집을 재고가 없는 통째 지시서는 목록에는 있고 홈 배지에는 세지 않는다', async () => {
    const s = await fx.scene();
    const a = await fx.lot(s.l1, 'X', 50);
    const mine = await fx.released(s.lineId, 'X50');
    const other = await fx.released(await fx.lineBeside(s.lineId), 'X50');
    const pda = await fx.terminal('MOBILE', s.wh);
    const badge = async () => (await fx.as(fx.http().get('/api/app/terminal-work-counts'), pda).expect(200)).body.productionIssue as number;
    expect(await badge()).toBe(2);

    // 하나뿐인 LOT 을 다른 W/O 가 집었다 — 그 LOT 이 더 들어와도 다른 지시서 몫이라 내 지시서는 집을 것이 없다.
    await fx.pickLot(other.orderId, a.lotNo, pda).expect(200);
    await fx.more(a.lotId, s.l2, 'X', 20);
    const list = (await fx.orders({ wholeLot: 'true', statusCode: 'REGISTERED' }, pda).expect(200)).body.items as { pickingOrderId: number; stockAvailable: boolean }[];
    expect(list.map((row) => [row.pickingOrderId, row.stockAvailable]).sort()).toEqual([[mine.orderId, false], [other.orderId, true]].sort());
    expect((await fx.detail(mine.orderId, pda).expect(200)).body.pickingOrder.stockAvailable).toBe(false);
    expect(await badge()).toBe(1);
  });
});
