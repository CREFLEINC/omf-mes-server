/**
 * 통째 지시서 — 레진 재생재(신재 코드 + S)가 신재 요청 줄을 대신한다(사용자 결정 2026-12-15·16).
 * 요청은 신재 한 줄 · 피킹 때 재생재 LOT 을 집을 수 있다 · 재생재는 신재 요청의 90% 까지(넘으면 409).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `WLR${randomUUID().slice(0, 6)}`;

describe('생산 창고 LOT 통째 — 재생재가 신재를 대신한다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;
  let xs: bigint;
  let ys: bigint;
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
    // Y 의 재생재 코드지만 기본 단위가 다르다 — 짝이 아니다.
    const otherUom = await prisma.uom.findFirstOrThrow({ where: { uom_id: { not: fx.ids.uom } }, orderBy: { uom_id: 'asc' } });
    ys = (await prisma.item.create({
      data: { item_code: `${PREFIX}-YS`, item_name: 'YS', item_type_code: 'RAW_MATERIAL', base_uom_id: otherUom.uom_id, fifo_policy_code: 'FIFO' },
    })).item_id;
  });

  afterAll(async () => {
    await app.close();
  });

  /** 픽스처의 품목 키 밖 품목(재생재) LOT 하나. */
  async function lotOf(itemId: bigint, at: Place, qty: number): Promise<{ lotId: bigint; lotNo: string }> {
    const warehouse = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: at.warehouseId } });
    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: itemId } });
    const lot = await prisma.lot.create({
      data: {
        lot_no: `${PREFIX}-R${++seq}`, item_id: itemId, lot_type_code: 'MATERIAL', plant_id: warehouse.plant_id,
        initial_qty: qty, uom_id: item.base_uom_id, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', created_at: new Date('2026-10-01T00:00:00Z'),
      },
    });
    await prisma.inventory_balance.create({
      data: {
        legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: warehouse.plant_id, warehouse_id: at.warehouseId, location_id: at.locationId,
        item_id: itemId, lot_id: lot.lot_id, quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED',
        on_hand_qty: qty, uom_id: item.base_uom_id,
      },
    });
    return { lotId: lot.lot_id, lotNo: lot.lot_no };
  }

  /** 신재 X 요청 100(상한 90). */
  async function order() {
    const s = await fx.scene();
    const { orderId, request } = await fx.released(s.lineId, 'X50', 2);
    return { s, orderId, requestId: request.material_issue_request_id };
  }

  it('① 신재 요청 줄에 재생재 LOT 을 집는다 — 피킹 줄은 재생재 품목 · 신재 요청 줄을 가리킨다 · 품목 요약은 신재 한 줄', async () => {
    const { s, orderId, requestId } = await order();
    await fx.lot(s.l2, 'X', 60);
    const r = await lotOf(xs, s.l1, 40);
    const res = await fx.pickLot(orderId, r.lotNo).expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ itemId: Number(fx.items.X), requestedQty: 100, pickedQty: 40, remainingQty: 60, fullyPicked: false });
    const [line] = await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId } });
    expect((await fx.lines(orderId)).map((l) => [l.item_id, l.lot_id, l.picked_qty.toNumber(), l.material_issue_request_line_id]))
      .toEqual([[xs, r.lotId, 40, line.material_issue_request_line_id]]);
  });

  it('② 재생재 집은 합 + 이 LOT 이 90 을 넘으면 409 REGRIND_OVER_LIMIT — 그 LOT 은 집지 않는다', async () => {
    const { s, orderId } = await order();
    await fx.pickLot(orderId, (await lotOf(xs, s.l1, 60)).lotNo).expect(200);
    const over = await lotOf(xs, s.l2, 31);
    const res = await fx.pickLot(orderId, over.lotNo).expect(409);
    expect(res.body).toMatchObject({ code: 'REGRIND_OVER_LIMIT', meta: { limitQty: 90, pickedQty: 60, lotQty: 31 } });
    expect((await fx.balance(over.lotId)).map((row) => row.picked_qty.toNumber())).toEqual([0]);
    // 딱 90 은 된다.
    await fx.pickLot(orderId, (await lotOf(xs, s.l2, 30)).lotNo).expect(200);
  });

  it('③ 재생재 피킹이 신재 남은 양을 줄인다 — 둘을 합쳐 다 집으면 신재도 더 못 집는다 · 미리보기 막힘 없음', async () => {
    const { s, orderId } = await order();
    await fx.pickLot(orderId, (await lotOf(xs, s.l1, 60)).lotNo).expect(200);
    await fx.pickLot(orderId, (await fx.lot(s.l1, 'X', 50)).lotNo).expect(200);
    const late = await fx.lot(s.l2, 'X', 30);
    expect((await fx.pickLot(orderId, late.lotNo).expect(409)).body.code).toBe('NO_REMAINING_NEED');
    const preview = (await fx.preview(orderId).expect(200)).body;
    expect(preview.blockers).toEqual([]);
    expect(preview.items).toEqual([expect.objectContaining({ itemId: Number(fx.items.X), requestedQty: 100, issueQty: 110, excessQty: 10 })]);
  });

  it('④ 짝이 아닌 재생재 코드(단위가 다름)와 요청에 없는 신재의 재생재는 ITEM_NOT_REQUIRED', async () => {
    const { s, orderId } = await order();
    expect((await fx.pickLot(orderId, (await lotOf(ys, s.l1, 10)).lotNo).expect(409)).body.code).toBe('ITEM_NOT_REQUIRED');
    const s2 = await fx.scene();
    const { orderId: xyz } = await fx.released(s2.lineId, 'XYZ');
    expect((await fx.pickLot(xyz, (await lotOf(ys, s2.l1, 10)).lotNo).expect(409)).body.code).toBe('ITEM_NOT_REQUIRED');
  });

  it('⑤ 신재 LOT 이 없으면 재생재가 남아도 「집을 LOT 없음」 — 재생재는 완료를 막지 않는다', async () => {
    const { s, orderId } = await order();
    await lotOf(xs, s.l2, 30);
    const res = await fx.pickLot(orderId, (await lotOf(xs, s.l1, 40)).lotNo).expect(200);
    expect(res.body.items[0]).toMatchObject({ remainingQty: 60, fullyPicked: true, noLotLeft: true });
    expect((await fx.preview(orderId).expect(200)).body.blockers).toEqual([]);
  });

  it('⑥ 완료 — 재생재·신재 LOT 이 출고되고 신재 요청 줄 출고량에 함께 더해진다', async () => {
    const { s, orderId, requestId } = await order();
    const r = await lotOf(xs, s.l1, 40);
    const v = await fx.lot(s.l2, 'X', 60);
    await fx.pickLot(orderId, r.lotNo).expect(200);
    await fx.pickLot(orderId, v.lotNo).expect(200);
    const preview = (await fx.preview(orderId).expect(200)).body;
    expect((await fx.complete(orderId, { token: preview.token })).status).toBe(200);
    const issued = await prisma.goods_issue_line.findMany({
      where: { goods_issue: { source_document_type_code: 'PICKING_ORDER', source_document_id: orderId } }, orderBy: { line_no: 'asc' },
    });
    expect(issued.map((l) => [l.item_id, l.lot_id, l.issue_qty.toNumber()])).toEqual([[xs, r.lotId, 40], [fx.items.X, v.lotId, 60]]);
    const [line] = await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId } });
    expect(line.issued_qty.toNumber()).toBe(100);
  });
});
