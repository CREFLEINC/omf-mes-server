/**
 * 최종 마감 대조 — 재생재가 섞인 W/O 는 실적 기준 기대 소모를 그 W/O 가 가진 신재:재생재 비율로 나눠 품목마다 대조한다
 * (사용자 결정 2026-12-16). 반납 여지와 W/O 자재 넘김도 같은 몫·같은 짝을 쓴다.
 * 픽스처: 품목 X(공정 x_10 · BOM 자재 A 개당 1) · 실적 100 + 100 → 기대 A 200.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('최종 마감 대조 — 재생재 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let regrind: bigint;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCRG16');
    await fx.setup();
    const code = `${(await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } })).item_code}S`;
    regrind = ((await prisma.item.findFirst({ where: { item_code: code } }))
      ?? await prisma.item.create({ data: { item_code: code, item_name: code, item_type_code: 'RAW_MATERIAL', base_uom_id: fx.uom, lot_controlled: true } })).item_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  async function issuedRegrind(workOrderId: bigint, qty: number) {
    const lot = await prisma.lot.create({ data: {
      lot_no: `FCRG16-${fx.run}-R${++seq}`, item_id: regrind, lot_type_code: 'MATERIAL', plant_id: fx.wip.ids.plant,
      initial_qty: 1000, uom_id: fx.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    await fx.issue(lot.lot_id, qty, workOrderId, AT(0, 20));
    return { lotId: lot.lot_id, itemId: regrind, lotNo: lot.lot_no };
  }

  /** X W/O — 신재 A `virgin` · 재생재 `regrindQty` 를 출고·투입하고 실적 200, 마감. */
  async function mixed(virgin: number, regrindQty: number) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const a = await fx.issuedLot(workOrderId, virgin, AT(0, 10));
    await fx.consume(workOrderId, a, virgin, AT(1)).expect(201);
    const r = await issuedRegrind(workOrderId, regrindQty);
    await fx.wip.consumeOnly(workOrderId, r, regrindQty, AT(1, 30)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, a, r };
  }
  const rowsOf = (body: { materials: { itemId: number; expectedQty: number; actualQty: number; judgement: string }[] }) =>
    body.materials.map((m) => [m.itemId, m.expectedQty, m.actualQty, m.judgement]);

  it('① 신재 80 · 재생재 120 → 기대 200 을 80 · 120 으로 나눠 둘 다 맞음 · 최종 마감 200', async () => {
    const { workOrderId } = await mixed(80, 120);
    const preview = (await fx.preview(workOrderId).expect(200)).body;
    expect(rowsOf(preview)).toEqual([[Number(fx.itemA), 80, 80, 'MATCH'], [Number(regrind), 120, 120, 'MATCH']]);
    expect(preview.blockers).toEqual([]);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
  });

  it('② 신재 100 · 재생재 140 → 기대 200 을 가진 양 비율 100:140 으로 나눠(83.333333 · 116.666667) 둘 다 남음 · 마감 막힘', async () => {
    const { workOrderId } = await mixed(100, 140);
    const preview = (await fx.preview(workOrderId).expect(200)).body;
    expect(rowsOf(preview)).toEqual([[Number(fx.itemA), 83.333333, 100, 'SURPLUS'], [Number(regrind), 116.666667, 140, 'SURPLUS']]);
    expect(preview.blockers).toEqual(['CONSUMPTION_MISMATCH']);
  });

  it('③ 반납 조회도 나눈 몫으로 센다 — 재생재 남은 양 23.333333 · 상한 +허용 10% 11.666667 을 EA 자릿수로 내려 23 · 34', async () => {
    const { r } = await mixed(100, 140);
    const res = await fx.http().get('/api/production/material-returns/lot-lookup').query({ lotNo: r.lotNo }).set('Cookie', fx.cookie).expect(200);
    expect([res.body.suggestedQty, res.body.returnableQty]).toEqual([23, 34]);
  });

  it('④ 재생재 LOT 은 신재를 쓰는 같은 라인의 다른 W/O 로 넘길 수 있다', async () => {
    const from = await fx.released('x_10', 100, 2);
    const to = await fx.released('x_10', 100, 2);
    const r = await issuedRegrind(from.workOrderId, 50);
    await fx.http().post(`/api/production/work-orders/${from.workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'TRANSFER', lotId: Number(r.lotId), qty: 20, toWorkOrderId: Number(to.workOrderId) }).expect(201);
  });
});
