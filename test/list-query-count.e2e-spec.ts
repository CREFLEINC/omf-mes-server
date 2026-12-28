/**
 * 주요 목록의 질의 수는 줄 수와 상관없다(성능 4-2) — 줄마다 DB 를 한 번씩 더 부르는 코드가 들어오면 여기서 멈춘다.
 * 같은 목록을 두 줄과 여덟 줄로 불러, 여덟 줄일 때 더 많이 나간 문장이 있는지 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { IqcFailFixture } from './support/iqc-fail-fixture';
import { QueryCounter } from './support/query-counter';
import { ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';

const FEW = 2;
const MANY = 8;
const AT = (hour: number) => `2026-11-26T${String(hour).padStart(2, '0')}:00:00.000Z`;
const TIMES = Array.from({ length: MANY }, (_, index) => index);

describe('목록의 질의 수 (e2e)', () => {
  const counter = new QueryCounter();
  const prisma: PrismaService = counter.prisma;
  let app: INestApplication;
  let inbound: IqcFailFixture;
  let production: FinalCloseFixture;
  let shipping: ShipmentSimplifiedFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PrismaService).useValue(prisma).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    inbound = new IqcFailFixture(app, prisma, 'LQCI');
    production = new FinalCloseFixture(app, prisma, 'LQCP');
    shipping = new ShipmentSimplifiedFixture(app, prisma);
    for (const fixture of [inbound, production, shipping]) await fixture.setup();
    await makeInbound();
    await makePlans();
    await makeProduction();
    await makeShipments();
  }, 120_000);

  afterAll(async () => {
    try {
      await inbound.cleanup();
    } finally {
      await app.close();
      await counter.close();
    }
  });

  /** 합격해 적치·최종 마감하고 다른 공장으로 보낸 입하와, 불합격해 보류·부적합이 선 입하. */
  async function makeInbound(): Promise<void> {
    for (const _ of TIMES) {
      await inbound.sentToOtherPlant(1);
      await inbound.rejected(1);
    }
  }

  /** 품목·ERP W/O·생산계획이 저마다 다른 줄. */
  async function makePlans(): Promise<void> {
    const sample = await prisma.production_plan.findUniqueOrThrow({ where: { production_plan_id: production.ids.planQ }, include: { production_order: true } });
    for (const n of TIMES) {
      const tail = `${production.run}-${String(n)}`;
      const item = await prisma.item.create({ data: { item_code: `LQCP-${tail}`, item_name: `목록 품목 ${tail}`, item_type_code: 'FINISHED', base_uom_id: sample.uom_id, lot_controlled: true } });
      const order = await prisma.production_order.create({ data: {
        production_order_no: `LQCP-PO-${tail}`, business_unit_id: sample.production_order.business_unit_id, plant_id: sample.production_order.plant_id,
        item_id: item.item_id, order_qty: 10, uom_id: sample.uom_id, status_code: 'RECEIVED',
      } });
      await prisma.production_plan.create({ data: {
        production_order_id: order.production_order_id, plan_no: `LQCP-PP-${tail}`, plan_date: sample.plan_date, planned_qty: 10,
        uom_id: sample.uom_id, bom_id: sample.bom_id, routing_id: sample.routing_id, status_code: 'CONFIRMED',
      } });
    }
  }

  /** 출고 → 투입 → 실적까지 간 W/O 와 그 작업 세션. */
  async function makeProduction(): Promise<void> {
    const pop = await production.pop('LQ', { can_start_work: true });
    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: pop.workerNo } });
    for (const _ of TIMES) {
      const { workOrderId, slots } = await production.released('x_10', 10, 1);
      const lot = await production.issuedLot(workOrderId, 10, AT(0));
      await production.consume(workOrderId, lot, 10, AT(1)).expect(201);
      await production.result(workOrderId, slots[0].lot_id, 10, AT(2)).expect(201);
      await prisma.work_session.create({ data: {
        work_order_id: workOrderId, session_no: 9, terminal_id: pop.terminalId, started_at: new Date(AT(1)), ended_at: new Date(AT(2)), status_code: 'ENDED',
        idempotency_key: randomUUID(), work_session_worker: { create: { worker_id: worker.worker_id, joined_at: new Date(AT(1)) } },
      } });
    }
  }

  async function makeShipments(): Promise<void> {
    for (const _ of TIMES) {
      const made = await shipping.request([{ allocated: 10, salesOrdered: 10, inspection: false }]);
      const { lotId } = await shipping.lot({ balances: [{ warehouse: 'wh1', qty: 10 }] });
      await shipping.pickLot(made, 0, { lotId }).expect(200);
      await shipping.complete(made).expect(200);
    }
  }

  const DAYS = { from: '2026-01-01', to: '2030-12-31' };
  const TIMESPAN = { from: `${DAYS.from}T00:00:00Z`, to: `${DAYS.to}T00:00:00Z` };
  const at = (key: 'plant' | 'normal') => inbound.ids[key];
  const making = () => production.wip.ids.plant;
  const LISTS: [string, () => Record<string, unknown>][] = [
    ['/production/work-orders', () => ({ plantId: making(), withProgress: true, withValidation: true, withPreIssuedLots: true })],
    ['/production/work-sessions', () => ({ includeEnded: true, withWorkers: true })],
    ['/production/production-results', () => ({})],
    ['/production/material-consumptions', () => ({})],
    ['/planning/production-orders', () => ({ plantId: making(), withLastChange: true })],
    ['/planning/production-plans', () => ({ plantId: making() })],
    ['/trace/lots', () => ({ plantId: making() })],
    ['/trace/lot-status-events', () => ({ occurredFrom: TIMESPAN.from, occurredTo: TIMESPAN.to })],
    ['/quality/lot-statuses', () => ({ plantId: at('plant') })],
    ['/quality/lot-holds', () => ({})],
    ['/quality/inspection-requests', () => ({ plantId: at('plant') })],
    ['/quality/inspection-results', () => ({ inspectedFrom: TIMESPAN.from, inspectedTo: TIMESPAN.to })],
    ['/quality/nonconformances', () => ({ openedFrom: TIMESPAN.from, openedTo: TIMESPAN.to })],
    ['/inventory/balances', () => ({ plantId: at('plant'), groupBy: 'LOT', includeZero: true })],
    ['/inventory/transactions', () => ({ businessDateFrom: DAYS.from, businessDateTo: DAYS.to })],
    ['/logistics/inbound-lots', () => ({ plantId: at('plant'), withDetail: true })],
    ['/logistics/goods-receipts', () => ({ plantId: at('plant') })],
    ['/logistics/purchase-orders', () => ({ plantId: at('plant') })],
    ['/logistics/putaway-pending-lots', () => ({ plantId: at('plant') })],
    ['/logistics/stock-transfers', () => ({ fromWarehouseId: at('normal') })],
    ['/logistics/material-issue-requests', () => ({})],
    ['/logistics/picking-orders', () => ({})],
    ['/logistics/goods-issues', () => ({ withLines: true })],
    ['/logistics/shipment-requests', () => ({ shipDateFrom: DAYS.from, shipDateTo: DAYS.to })],
    ['/logistics/shipments', () => ({ shipDateFrom: DAYS.from, shipDateTo: DAYS.to })],
    ...['INBOUND_RECEIPT', 'GOODS_RECEIPT', 'GOODS_ISSUE'].map((documentTypeCode): [string, () => Record<string, unknown>] => [
      '/logistics/document-progress', () => ({ documentTypeCode })]),
    ['/mdm/items', () => ({})],
  ];

  /** 목록 한 번 — 돌려준 줄 수와 문장별 횟수. */
  async function read(path: string, query: Record<string, unknown>, size: number): Promise<{ rows: number; counts: ReadonlyMap<string, number> }> {
    let rows = 0;
    const counts = await counter.during(async () => {
      const params = Object.fromEntries(Object.entries({ ...query, page: 1, size }).map(([key, value]) => [key, String(value)]));
      const response = await inbound.http.get(`/api${path}`).query(params).set('Cookie', inbound.cookie);
      if (response.status !== 200) throw new Error(`${path} → ${String(response.status)} ${JSON.stringify(response.body)}`);
      rows = (response.body as { items: unknown[] }).items.length;
    });
    return { rows, counts };
  }

  it.each(LISTS)('%s', async (path, query) => {
    await read(path, query(), MANY); // 로그인·운영 정책을 외우게 한다 — 처음 한 번만 나가는 질의를 비교에서 뺀다.
    const few = await read(path, query(), FEW);
    const many = await read(path, query(), MANY);
    expect([few.rows, many.rows]).toEqual([FEW, MANY]);
    const grown = [...many.counts]
      .map(([sql, times]) => ({ few: few.counts.get(sql) ?? 0, many: times, sql: sql.slice(0, 400) }))
      .filter((row) => row.many > Math.max(1, row.few));
    expect(grown).toEqual([]);
  });
});
