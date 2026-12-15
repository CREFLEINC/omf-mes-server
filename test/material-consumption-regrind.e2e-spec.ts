/**
 * 자재 투입 — 레진 재생재(신재 코드 + S)가 신재 BOM 줄을 대신한다(사용자 결정 2026-12-15·16).
 * 기록 품목은 재생재 그대로, BOM 줄은 신재 · 재생재 투입 합은 W/O 수량 기준 신재 필요량의 90% 까지(넘으면 400).
 * 픽스처: 품목 X(공정 x_10 · BOM 자재 A 개당 1). W/O 200 → A 필요량 200 → 재생재 상한 180.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number, minute = 0) => `2026-12-08T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('자재 투입 — 재생재가 신재를 대신한다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let regrind: bigint;
  let unpaired: bigint;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'RGI1216');
    await fx.setup();
    const itemOf = async (code: string) => (await prisma.item.findFirst({ where: { item_code: code } }))
      ?? prisma.item.create({ data: { item_code: code, item_name: code, item_type_code: 'RAW_MATERIAL', base_uom_id: fx.uom, lot_controlled: true } });
    const a = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } });
    const x = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.wip.ids.itemX } });
    regrind = (await itemOf(`${a.item_code}S`)).item_id;
    // 제품 X 의 「재생재 코드」 — X 는 BOM 자재가 아니라 짝이 없다.
    unpaired = (await itemOf(`${x.item_code}S`)).item_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 그 품목의 자재 LOT 을 W/O 로 출고해 둔다. */
  async function issued(workOrderId: bigint, itemId: bigint, qty: number) {
    const lot = await prisma.lot.create({ data: {
      lot_no: `RGI1216-${fx.run}-R${++seq}`, item_id: itemId, lot_type_code: 'MATERIAL', plant_id: fx.wip.ids.plant,
      initial_qty: 1000, uom_id: fx.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    await fx.issue(lot.lot_id, qty, workOrderId, AT(0, 10));
    return { lotId: lot.lot_id, itemId };
  }
  /** 그 W/O 계획 BOM 의 신재 A 줄. */
  const virginComponent = async (workOrderId: bigint) => {
    const wo = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, select: { production_plan: { select: { bom_id: true } } } });
    return (await prisma.bom_component.findFirstOrThrow({ where: { bom_id: wo.production_plan?.bom_id, component_item_id: fx.itemA } })).bom_component_id;
  };

  it('① 재생재 LOT 투입이 신재 BOM 줄로 기록된다 — 품목은 재생재 그대로', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await issued(workOrderId, regrind, 50);
    const res = await fx.wip.consumeOnly(workOrderId, lot, 50, AT(1)).expect(201);
    const row = await prisma.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: BigInt(res.body.materialConsumptionId) } });
    expect([row.item_id, row.lot_id, row.bom_component_id]).toEqual([regrind, lot.lotId, await virginComponent(workOrderId)]);
  });

  it('② 재생재 투입 합이 180 을 넘으면 400 REGRIND_OVER_LIMIT — 딱 180 은 된다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await issued(workOrderId, regrind, 200);
    await fx.wip.consumeOnly(workOrderId, lot, 150, AT(1)).expect(201);
    const over = await fx.wip.consumeOnly(workOrderId, lot, 31, AT(2)).expect(400);
    expect(over.body.errors[0]).toMatchObject({ field: 'inputQty', code: 'REGRIND_OVER_LIMIT' });
    await fx.wip.consumeOnly(workOrderId, lot, 30, AT(3)).expect(201);
  });

  it('③ 취소한 재생재 투입은 상한에서 빠진다 · 신재 투입은 상한과 상관없다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await issued(workOrderId, regrind, 300);
    const first = await fx.wip.consumeOnly(workOrderId, lot, 180, AT(1)).expect(201);
    await fx.wip.consumeOnly(workOrderId, await issued(workOrderId, fx.itemA, 200), 200, AT(1, 30)).expect(201);
    await prisma.material_consumption.update({ where: { material_consumption_id: BigInt(first.body.materialConsumptionId) }, data: { status_code: 'CANCELLED' } });
    await fx.wip.consumeOnly(workOrderId, lot, 100, AT(2)).expect(201);
  });

  it('④ 재생재를 재고 단위가 아닌 단위로 보내면 400', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await issued(workOrderId, regrind, 50);
    const other = await prisma.uom.findFirstOrThrow({ where: { uom_id: { not: fx.uom } } });
    const res = await fx.http().post('/api/production/material-consumptions').set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ workOrderId: Number(workOrderId), itemId: Number(regrind), lotId: Number(lot.lotId), inputQty: 10, uomId: Number(other.uom_id), occurredAt: AT(1) })
      .expect(400);
    expect(res.body.errors[0]).toMatchObject({ field: 'uomId', message: '재생재는 재고 단위로 투입합니다.' });
  });

  it('⑤ BOM 자재가 아닌 품목의 「S」 품목은 여전히 자재 명세에 없는 품목이다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await issued(workOrderId, unpaired, 10);
    const res = await fx.wip.consumeOnly(workOrderId, lot, 10, AT(1)).expect(400);
    expect(res.body.errors[0]).toMatchObject({ field: 'itemId', message: '자재 명세에 없는 품목입니다.' });
  });
});
