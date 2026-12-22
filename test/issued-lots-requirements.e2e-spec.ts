/**
 * W/O 출고 LOT 조회의 품목별 소요(requirements · 사용자 결정 2026-12-22) — POP 투입 「투입할 자재」 표가 잔량을 소요 − 투입으로 보인다.
 * 소요 = BOM 구성 소요량 × 지시 수량 ÷ 기준 수량(재고 단위) — 출고·투입·실적과 상관없다.
 * 픽스처: 품목 X(공정 x_10 · BOM 자재 A 개당 1 · 기준 수량 1).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const P = 'IREQ22';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

type Requirement = { itemId: number; itemCode: string; itemName: string; requiredQty: number | null; uomId: number; uomCode: string };

describe('W/O 출고 LOT — 품목별 소요 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let regrind: bigint;
  /** 품목 B 의 기본 단위(EA)와 환산이 없는 단위. */
  let bag: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, P);
    await fx.setup();
    const code = `${(await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } })).item_code}S`;
    regrind = ((await prisma.item.findFirst({ where: { item_code: code } }))
      ?? await prisma.item.create({ data: { item_code: code, item_name: code, item_type_code: 'RAW_MATERIAL', base_uom_id: fx.uom, lot_controlled: true } })).item_id;
    bag = ((await prisma.uom.findFirst({ where: { uom_code: `${P}-BAG` } }))
      ?? await prisma.uom.create({ data: { uom_code: `${P}-BAG`, uom_name: `${P} 봉지` } })).uom_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const read = async (workOrderId: bigint): Promise<Requirement[]> => {
    const response = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/issued-lots')(response.body)).toBe(true);
    return (response.body as { requirements: Requirement[] }).requirements;
  };
  const brief = (rows: Requirement[]) => rows.map((row) => [row.itemId, row.requiredQty, row.uomCode]);

  /** X 공정 W/O 를 새 BOM 으로 — 계획을 따로 세워 픽스처 BOM 을 건드리지 않는다. 배포하지 않는다(소요는 배포와 상관없다). */
  async function onBom(
    baseQty: number, components: { itemId: bigint; qty: number; uomId: bigint }[], orderQty: number, typeCode = 'NORMAL',
  ): Promise<bigint> {
    const planX = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: fx.wip.ids.planX } });
    const tag = `${P}-${fx.run}-${fx.wip.next()}`;
    const bom = await prisma.bom.create({ data: {
      parent_item_id: fx.wip.ids.itemX, bom_code: `${tag}-BOM`, bom_version: 1, status_code: 'CONFIRMED',
      effective_from: new Date('2026-01-01T00:00:00.000Z'), base_qty: baseQty, base_uom_id: fx.uom,
      bom_component: { create: components.map((c, i) => ({
        component_item_id: c.itemId, required_qty: c.qty, routing_operation_id: fx.wip.operations.x_10, uom_id: c.uomId, sequence_no: i + 1,
      })) },
    } });
    const plan = await prisma.production_plan.create({ data: {
      production_order_id: planX.production_order_id, plan_no: `${tag}-PP`, plan_date: planX.plan_date, planned_qty: orderQty, uom_id: fx.uom,
      bom_id: bom.bom_id, routing_id: planX.routing_id, status_code: 'CONFIRMED',
    } });
    return (await prisma.work_order.create({ data: {
      work_order_no: `${tag}-WO`, production_plan_id: plan.production_plan_id, routing_operation_id: fx.wip.operations.x_10, item_id: fx.wip.ids.itemX,
      order_qty: orderQty, uom_id: fx.uom, status_code: 'PLANNED', work_order_type_code: typeCode, production_line_id: fx.wip.ids.line,
    } })).work_order_id;
  }

  it('① 소요는 지시 수량 × 구성 소요량 ÷ 기준 수량(재고 단위) — 출고·투입·실적이 생겨도 그대로다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const item = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } });
    const expected = [{ itemId: Number(fx.itemA), itemCode: item.item_code, itemName: item.item_name, requiredQty: 200, uomId: Number(fx.uom), uomCode: 'EA' }];
    expect(await read(workOrderId)).toEqual(expected);

    const a = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    await fx.consume(workOrderId, a, 50, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 50, AT(2)).expect(201);
    expect(await read(workOrderId)).toEqual(expected);
  });

  it('② 같은 품목 BOM 두 줄은 하나로 합치고(25 + 50), 재고 단위로 바꿀 환산이 없는 품목은 requiredQty 가 null — BOM 순', async () => {
    const workOrderId = await onBom(4, [
      { itemId: fx.itemA, qty: 1, uomId: fx.uom }, { itemId: fx.ids.itemB, qty: 2, uomId: bag }, { itemId: fx.itemA, qty: 2, uomId: fx.uom },
    ], 100);
    expect(brief(await read(workOrderId))).toEqual([[Number(fx.itemA), 75, 'EA'], [Number(fx.ids.itemB), null, 'EA']]);
  });

  it('③ 긴급·재작업 W/O 와 계획이 없는 W/O 는 빈 목록', async () => {
    const component = [{ itemId: fx.itemA, qty: 1, uomId: fx.uom }];
    expect(await read(await onBom(1, component, 100))).toHaveLength(1);
    expect(await read(await onBom(1, component, 100, 'EMERGENCY'))).toEqual([]);
    expect(await read(await onBom(1, component, 100, 'REWORK'))).toEqual([]);
    const noPlan = await prisma.work_order.create({ data: {
      work_order_no: `${P}-${fx.run}-NP${fx.wip.next()}`, routing_operation_id: fx.wip.operations.x_10, item_id: fx.wip.ids.itemX,
      order_qty: 100, uom_id: fx.uom, status_code: 'PLANNED', production_line_id: fx.wip.ids.line,
    } });
    expect(await read(noPlan.work_order_id)).toEqual([]);
  });

  it('④ 재생재를 가진 W/O 는 신재 소요를 가진 양 비율로 나눈다 — 신재 100 · 재생재 140 → 200 을 83.333333 · 116.666667', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    await fx.issuedLot(workOrderId, 100, AT(0, 10));
    const lot = await prisma.lot.create({ data: {
      lot_no: `${P}-${fx.run}-R${fx.wip.next()}`, item_id: regrind, lot_type_code: 'MATERIAL', plant_id: fx.wip.ids.plant,
      initial_qty: 1000, uom_id: fx.uom, source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL', lifecycle_status_code: 'ACTIVE',
    } });
    await fx.issue(lot.lot_id, 140, workOrderId, AT(0, 20));
    expect(brief(await read(workOrderId))).toEqual([[Number(fx.itemA), 83.333333, 'EA'], [Number(regrind), 116.666667, 'EA']]);
  });
});
