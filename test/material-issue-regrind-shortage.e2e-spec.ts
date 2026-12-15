/**
 * 자재 부족 계산 — 레진 재생재(신재 코드 + S)가 신재 요청 줄을 덮는다(사용자 결정 2026-12-16).
 * 출발 창고의 재생재 여유를 요청마다 신재 요청의 90% − 이미 집은 재생재까지 신재 몫으로 본다. W/O 부족 조회는 나간 재생재를 신재 기출고에 더한다.
 * 픽스처: 신재 X 요청 100(상한 90).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `MRS${randomUUID().slice(0, 6)}`;
const REQUESTS = '/api/logistics/material-issue-requests';

describe('자재 부족 계산 — 재생재가 신재를 덮는다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;
  let xs: bigint;
  let seq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
    xs = (await prisma.item.create({
      data: { item_code: `${PREFIX}-XS`, item_name: 'XS', item_type_code: 'RAW_MATERIAL', base_uom_id: fx.ids.uom, fifo_policy_code: 'FIFO' },
    })).item_id;
  });

  afterAll(async () => {
    await app.close();
  });

  async function regrindLot(at: Place, qty: number): Promise<{ lotId: bigint; lotNo: string }> {
    const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: at.warehouseId } });
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-R${++seq}`, item_id: xs, lot_type_code: 'MATERIAL', plant_id: warehouse.plant_id,
        initial_qty: qty, uom_id: fx.ids.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', created_at: new Date('2026-10-01T00:00:00Z'),
      },
    });
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: warehouse.plant_id, warehouse_id: at.warehouseId, location_id: at.locationId,
        item_id: xs, lot_id: lot.lot_id, quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED',
        on_hand_qty: qty, uom_id: fx.ids.uom,
      },
    });
    return { lotId: lot.lot_id, lotNo: lot.lot_no };
  }

  async function order() {
    const s = await fx.scene();
    const { workOrderId, orderId, request } = await fx.released(s.lineId, 'X50', 2);
    return { s, workOrderId, orderId, requestId: request.material_issue_request_id };
  }

  /** 요청 줄 X 의 [부족(생산 창고 준비 상태), 동적 부족(그 밖 출발 창고)]. 픽스처 창고는 생산 창고다. */
  async function shortageOf(requestId: bigint): Promise<[number, number]> {
    const res = await fx.http().get(`${REQUESTS}/${requestId}`).set('Cookie', fx.cookie).expect(200);
    const line = (res.body.lines as { itemId: number; shortageQty: number; dynamicShortageQty: number }[]).find((l) => l.itemId === Number(fx.items.X));
    return [line?.shortageQty ?? -1, line?.dynamicShortageQty ?? -1];
  }

  it('① 생산 창고 줄 — 신재 30 · 재생재 50 → 부족 20(재생재가 없었다면 70)', async () => {
    const { s, requestId } = await order();
    await fx.lot(s.l1, 'X', 30);
    await regrindLot(s.l2, 50);
    expect(await shortageOf(requestId)).toEqual([20, 0]);
  });

  it('② 재생재가 넉넉해도 요청의 90% 까지만 덮는다 — 신재 없이 재생재 200 → 부족 10', async () => {
    const { s, requestId } = await order();
    await regrindLot(s.l1, 200);
    expect(await shortageOf(requestId)).toEqual([10, 0]);
  });

  it('③ 이미 집은 재생재만큼 상한이 준다 — 재생재 40 집음 · 남은 재생재 200 → 남은 60 중 50 만 덮어 부족 10', async () => {
    const { s, orderId, requestId } = await order();
    await fx.pickLot(orderId, (await regrindLot(s.l1, 40)).lotNo).expect(200);
    await regrindLot(s.l2, 200);
    expect(await shortageOf(requestId)).toEqual([10, 0]);
  });

  it('④ 생산 창고가 아닌 출발 창고의 동적 부족도 같다 — 신재 30 · 재생재 50 → 동적 부족 20', async () => {
    const { s, requestId } = await order();
    await prisma.warehouse.update({ where: { warehouse_id: s.wh }, data: { warehouse_type_code: 'GENERAL' } });
    await fx.lot(s.l1, 'X', 30);
    await regrindLot(s.l2, 50);
    expect(await shortageOf(requestId)).toEqual([0, 20]);
  });

  it('⑤ W/O 부족 조회는 나간 재생재를 신재 기출고에 더한다 — 재생재 40 출고 → X 기출고 40 · 부족 60', async () => {
    const { s, workOrderId, orderId } = await order();
    await fx.pickLot(orderId, (await regrindLot(s.l1, 40)).lotNo).expect(200);
    const preview = (await fx.preview(orderId).expect(200)).body;
    expect((await fx.complete(orderId, { token: preview.token, confirmUnpicked: true })).status).toBe(200);
    const res = await fx.http().get(`${REQUESTS}/shortage`).query({ workOrderId: Number(workOrderId) }).set('Cookie', fx.cookie).expect(200);
    expect(res.body.items.map((i: { itemId: number; requiredQty: number; issuedQty: number; shortageQty: number }) => [i.itemId, i.requiredQty, i.issuedQty, i.shortageQty]))
      .toEqual([[Number(fx.items.X), 100, 40, 60]]);
  });
});
