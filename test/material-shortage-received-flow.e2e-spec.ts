/**
 * 모자란 양에서 받은 LOT 빼기 — 실제 입하 · IQC · 적치 API 로 만든 LOT 으로 본다(클라이언트 3110 확인 2026-12-26).
 * 검사 대상은 받을 때 수입검사 대기 보류가 저절로 걸린다. LOT 행을 직접 만드는 `material-shortage` e2e 는 그 보류를 놓쳤다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { weeklyWorkingDays } from '../src/app/policy/working-days';
import { issueWorkDate } from '../src/core/calendar/issue-work-date';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { IqcFailFixture } from './support/iqc-fail-fixture';

const PREFIX = 'MSRF';
const PRODUCTION_DATE = '2027-03-10';

describe('생산에 모자란 자재 — 실제로 받은 LOT (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: IqcFailFixture;
  let due: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new IqcFailFixture(app, prisma, PREFIX);
    await clearDemand();
    await fx.setup();
    await demand(35);
    due = issueWorkDate(PRODUCTION_DATE, await weeklyWorkingDays(prisma, fx.ids.plant, localDate(new Date(), 'Asia/Ho_Chi_Minh')), 2);
  }, 120_000);

  afterAll(async () => {
    await clearDemand();
    await fx.cleanup();
    await app.close();
  });

  /** 배포된 W/O 하나가 자재를 `qty` 만큼 기다린다. */
  async function demand(qty: number): Promise<void> {
    const { ids } = fx;
    const warehouse = await prisma.warehouse.create({
      data: { plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: `${PREFIX}-WHP`, warehouse_name: '생산 창고', warehouse_type_code: 'PRODUCTION', management_level_code: 'WAREHOUSE' },
    });
    const product = await prisma.item.create({ data: { item_code: `${PREFIX}-FG`, item_name: '완제품', item_type_code: 'FINISHED_GOOD', base_uom_id: ids.ea, lot_controlled: true } });
    const process = await prisma.process.create({ data: { plant_id: ids.plant, process_code: `${PREFIX}-PR`, process_name: '조립', process_type_code: 'ASSEMBLY' } });
    const routing = await prisma.routing.create({
      data: { item_id: product.item_id, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'CONFIRMED', effective_from: new Date('2026-01-01'),
        routing_operation: { create: [{ operation_seq: 10, process_id: process.process_id, operation_name: '조립' }] } },
      include: { routing_operation: true },
    });
    const workOrder = await prisma.work_order.create({
      data: { work_order_no: `${PREFIX}-WO`, routing_operation_id: routing.routing_operation[0].routing_operation_id, item_id: product.item_id, order_qty: 1, uom_id: ids.ea,
        status_code: 'RELEASED', planned_start_at: new Date(`${PRODUCTION_DATE}T03:00:00.000Z`) },
    });
    await prisma.material_issue_request.create({
      data: { issue_request_no: `${PREFIX}-MIR`, work_order_id: workOrder.work_order_id, status_code: 'WAITING', source_warehouse_id: warehouse.warehouse_id,
        material_issue_request_line: { create: [{ line_no: 1, item_id: ids.item, requested_qty: qty, uom_id: ids.ea }] } },
    });
  }

  async function clearDemand(): Promise<void> {
    const request = { issue_request_no: { startsWith: PREFIX } };
    const routing = { routing_code: { startsWith: PREFIX } };
    await prisma.material_issue_request_line.deleteMany({ where: { material_issue_request: request } });
    await prisma.material_issue_request.deleteMany({ where: request });
    await prisma.work_order.deleteMany({ where: { work_order_no: { startsWith: PREFIX } } });
    await prisma.routing_operation.deleteMany({ where: { routing } });
    await prisma.routing.deleteMany({ where: routing });
  }

  /** 라벨 발행 · 입하 두 목록과 입하 품목 합계의 모자란 양 — 품목이 하나라 모든 줄이 같은 값이다. */
  async function shortage(): Promise<[number, string | null]> {
    const rows: { shortageQty: number; shortageDate: string | null }[] = [];
    // 처음 만든 발주(1000)만 본다 — 라벨 발행 목록은 발주를 골라야 하고, 다 받은 발주는 줄이 없다.
    const { purchase_order_id: orderId, supplier_id: supplierId } = await prisma.purchase_order.findFirstOrThrow({ where: { plant_id: fx.ids.plant }, orderBy: { purchase_order_id: 'asc' } });
    for (const path of ['material-lot-purchase-order-lines', 'purchase-order-lines', 'purchase-order-lines:remaining-items']) {
      const supplier = path.endsWith(':remaining-items') ? `&supplierId=${String(supplierId)}` : '';
      const { items } = (await fx.http.get(`/api/logistics/${path}?plantId=${String(fx.ids.plant)}&purchaseOrderId=${String(orderId)}${supplier}`).set('Cookie', fx.cookie).expect(200)).body as { items: typeof rows };
      expect(items.length).toBeGreaterThan(0);
      rows.push(...items);
    }
    const values = [...new Set(rows.map((row) => JSON.stringify([row.shortageQty, row.shortageDate])))];
    expect(values).toHaveLength(1);
    return JSON.parse(values[0]) as [number, string | null];
  }

  it('입하 중 · IQC 대기 · 합격 LOT 은 빼고, IQC 보류 · 불합격이 나오면 다시 모자라며, 적치하면 재고로만 센다', async () => {
    const receiving = await fx.closedInbound(1, { orders: [1000] });
    const lotId = BigInt(receiving.lots[0].lotId);
    expect(await prisma.lot_hold.findMany({ where: { lot_id: lotId, released_at: null }, select: { reason_code: true } })).toEqual([{ reason_code: 'INCOMING_INSPECTION_WAIT' }]);
    expect(await shortage()).toEqual([25, due]);
    await fx.reopen(receiving.inboundLotId);
    expect(await shortage()).toEqual([25, due]);

    const held = await fx.closedInbound(1);
    expect(await shortage()).toEqual([15, due]);
    await fx.judge(held, 'HELD');
    expect(await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(held.lots[0].lotId) } })).toMatchObject({ status_code: 'INSPECTION_PENDING' });
    expect(await shortage()).toEqual([25, due]);
    await fx.cancelConfirm(held.requestId);
    expect(await shortage()).toEqual([15, due]);

    const rejected = await fx.closedInbound(1);
    expect(await shortage()).toEqual([5, due]);
    await fx.judge(rejected, 'REJECTED');
    expect(await shortage()).toEqual([15, due]);

    const accepted = await fx.closedInbound(1);
    await fx.judge(accepted, 'ACCEPTED');
    expect(await shortage()).toEqual([5, due]);
    await fx.putaway(accepted.lots[0].lotId, fx.ids.normalLocation);
    expect(await shortage()).toEqual([5, due]);

    // 검사 대기 보류 말고 사람이 건 보류가 하나라도 있으면 쓸 수 없는 LOT 이다.
    await prisma.lot_hold.create({ data: { lot_id: lotId, reason_code: 'OTHER', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });
    expect(await shortage()).toEqual([15, due]);
  }, 60_000);
});
