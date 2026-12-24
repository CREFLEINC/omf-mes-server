/**
 * 투입 · 이관 · 반납 · 폐기 · 퍼지 · 피킹 · 실적 · 마감과 그 취소를 아무 순서로 불러도 장부가 맞는지 본다. 취소 뒤에 다시 하거나 두 W/O 가 봉지를
 * 주고받은 뒤에만 나타나는 어긋남은 동작마다 따로 만든 시험이 잡지 못했다. 실패하면 부른 순서를 그대로 보인다.
 * 더 많은 순서로 돌리기: `FLOW_SEEDS=1,2,3 FLOW_STEPS=60 pnpm test:e2e test/flow-random-order.e2e-spec.ts`.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { finalConsumptionRows } from '../src/integration/erp/send/work-order-consumption';
import { PrismaService } from '../src/prisma/prisma.service';
import { removeRoute, seedRouteIfAbsent } from './approval-request.fixture';
import { FinalCloseFixture } from './support/final-close-fixture';
import { FlowBag } from './support/flow-ledger';
import { FlowDeps, FlowRunner, FlowWorkOrder } from './support/flow-runner';

const SEEDS = (process.env.FLOW_SEEDS ?? '11,316,407,416').split(',').map(Number);
const STEPS = Number(process.env.FLOW_STEPS ?? 60);

describe('자재·실적 동작을 아무 순서로 불러도 장부가 맞는다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let deps: FlowDeps;
  let routeId: bigint | null = null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `FLW${randomUUID().slice(0, 4).toUpperCase()}`, ['W-02-05', 'P-02-06', 'W-02-06']);
    await fx.setup();
    const pop = await fx.pop('F', { can_start_work: true, can_input_material: true, can_input_result: true, can_close_work_order: true, can_return_material: true });
    const { plant } = fx.wip.ids;
    const pda = await prisma.terminal.create({ data: { terminal_code: `${fx.prefix}-PDA`, plant_id: plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING' } });
    const token = app.get(JwtService).sign({ sub: Number(pda.terminal_id), typ: 'terminal', tv: pda.token_version, terminalCode: pda.terminal_code, plantId: Number(plant) });
    const reason = async (group: string) => (await prisma.code_value.findFirstOrThrow({ where: { code_group: { group_code: group } }, orderBy: { code: 'asc' } })).code;
    deps = {
      app, prisma, fx, pop, pda: { terminalId: pda.terminal_id, workerNo: fx.wip.workerNo, token },
      reasons: { purge: await reason('PURGE_REASON'), cancel: await reason('WORK_ORDER_CANCEL_REASON') },
    };
    routeId = await seedRouteIfAbsent(prisma, 'GOODS_ISSUE_CANCEL', [fx.wip.ids.userId]);
  }, 180_000);

  afterAll(async () => {
    await removeRoute(prisma, routeId);
    await app.close();
  });

  it.each(SEEDS)('순서 %i — 부를 때마다 장부가 맞고, 최종 마감까지 가면 ERP 소모도 나간 양과 같다', async (seed) => {
    const workOrders: FlowWorkOrder[] = [];
    for (let i = 0; i < 3; i += 1) {
      const { workOrderId, slots } = await fx.released('x_10', 30, 2);
      await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'RELEASED' } });
      workOrders.push({ id: workOrderId, slots: slots.map((slot) => slot.lot_id) });
    }
    const bags: FlowBag[] = [];
    for (const qty of [20, 20, 30, 30, 25, 40, 60]) {
      const lot = await fx.materialLot('A', qty);
      await fx.stock(lot.lotId, qty);
      bags.push({ ...lot, qty });
    }
    const flow = new FlowRunner(deps, seed, workOrders, bags);
    await flow.run(STEPS);
    if (!(await flow.settle())) return;

    // ERP W/O 번호가 있어야 소모를 보낸다.
    const ids = workOrders.map((row) => row.id);
    for (const { production_order_id: id } of await prisma.production_order.findMany({ where: { production_plan: { some: { work_order: { some: { work_order_id: { in: ids } } } } }, erp_order_no: null } })) {
      await prisma.production_order.update({ where: { production_order_id: id }, data: { erp_order_no: `FLW${id}` } });
    }
    const closed = await prisma.work_order_final_close.findMany({ where: { work_order_id: { in: ids } } });
    const sent = (await Promise.all(closed.map((row) => finalConsumptionRows(prisma, row.work_order_id)))).flat().reduce((sum, row) => sum + Number(row.values.ISSUE_QTY), 0);
    const lots = { lot_id: { in: bags.map((bag) => bag.lotId) } };
    const { _sum: { on_hand_qty: onHand } } = await prisma.inventory_balance.aggregate({ where: lots, _sum: { on_hand_qty: true } });
    const { _sum: { qty: filled } } = await prisma.work_order_close_adjustment.aggregate({ where: { ...lots, kind_code: 'FILL', stock_posted: true, cancelled_at: null }, _sum: { qty: true } });
    const total = bags.reduce((sum, bag) => sum + bag.qty, 0);
    if (sent + Number(onHand) + Number(filled ?? 0) !== total) flow.fail(`ERP 소모가 안 맞음: 소모 ${sent} + 창고 ${onHand} + 채움 ${filled ?? 0} ≠ ${total}`);
  }, 120_000);
});
