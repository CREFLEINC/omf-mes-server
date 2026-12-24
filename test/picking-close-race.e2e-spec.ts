/**
 * PDA 가 집거나 출고하는 «중에» 관리웹이 W/O 를 취소한다 — 두 요청이 같은 지시서에서 줄을 서야 집힘이 재고에 남지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { WorkOrderCancelService } from '../src/production/work-order/work-order-cancel.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { untilLockWaits, whileLocked } from './support/lock-wait';

const AT = (hour: number) => `2026-11-30T${String(hour).padStart(2, '0')}:00:00.000Z`;
const ORDERS = '/api/logistics/picking-orders';

describe('집는 중·출고하는 중의 W/O 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let pda = '';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `PCR${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${fx.prefix}-PDA`, plant_id: fx.wip.ids.plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING',
    } });
    pda = app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.wip.ids.plant) });
  }, 120_000);

  afterAll(async () => { await app.close(); });

  async function scene() {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    const { material_issue_request_id: requestId } = await prisma.material_issue_request.findFirstOrThrow({ where: { work_order_id: workOrderId } });
    const { picking_order_id: orderId } = await prisma.picking_order.findFirstOrThrow({ where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId } });
    const lot = await fx.materialLot();
    await fx.stock(lot.lotId, 100);
    return { workOrderId, requestId, orderId, lot };
  }
  const asPda = (test: request.Test) => test.set('Authorization', `Bearer ${pda}`).set('X-Worker-No', fx.wip.workerNo);
  const pick = (orderId: bigint, lotNo: string) => asPda(fx.http().post(`${ORDERS}/${orderId}:pick-lot`)).set('Idempotency-Key', randomUUID())
    .send({ lotNo, businessDate: '2026-11-30', occurredAt: AT(4) });
  const cancel = (workOrderId: bigint) => prisma.$transaction(
    (tx) => app.get(WorkOrderCancelService).cancelWithin(tx, Number(workOrderId), { reasonCode: 'PLAN_CHANGE' }), { timeout: 20_000 },
  );
  const lockLot = (lotId: bigint) => (tx: Pick<PrismaService, '$queryRaw'>) => tx.$queryRaw`SELECT 1 FROM trace.lot WHERE lot_id = ${lotId} FOR UPDATE`;
  const pickedOnShelf = async (lotId: bigint) => Number((await prisma.inventory_balance.aggregate({ where: { lot_id: lotId }, _sum: { picked_qty: true } }))._sum.picked_qty ?? 0);
  const statusOf = async (orderId: bigint) => (await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: orderId } })).status_code;

  it('PDA 가 봉지를 집는 중에 W/O 를 취소하면 집기가 끝난 뒤 그 집힘까지 푼다', async () => {
    const { workOrderId, orderId, lot } = await scene();

    const [picked] = await whileLocked(prisma, lockLot(lot.lotId), async (release) => {
      const picking = pick(orderId, lot.lotNo).then((res) => res.status);
      await untilLockWaits(prisma, 1);
      const cancelling = cancel(workOrderId);
      await untilLockWaits(prisma, 2);
      release();
      return Promise.all([picking, cancelling]);
    });

    expect({ picked, order: await statusOf(orderId), onShelf: await pickedOnShelf(lot.lotId) }).toEqual({ picked: 200, order: 'CANCELLED', onShelf: 0 });
  });

  it('PDA 가 출고를 완료하는 중에 W/O 를 취소해도 둘 다 끝난다 — 서로 기다리지 않는다', async () => {
    const { workOrderId, requestId, orderId, lot } = await scene();
    await pick(orderId, lot.lotNo).expect(200);
    const { body: preview } = await asPda(fx.http().get(`${ORDERS}/${orderId}/completion-preview`)).expect(200);

    const [completed] = await whileLocked(prisma, lockLot(lot.lotId), async (release) => {
      const completing = asPda(fx.http().post(`${ORDERS}/${orderId}:complete`)).set('Idempotency-Key', randomUUID())
        .send({ businessDate: '2026-11-30', occurredAt: AT(6), token: preview.token as string }).then((res) => res.status);
      await untilLockWaits(prisma, 1);
      const cancelling = cancel(workOrderId);
      await untilLockWaits(prisma, 2);
      release();
      return Promise.all([completing, cancelling]);
    });

    expect({ completed, order: await statusOf(orderId), onShelf: await pickedOnShelf(lot.lotId) }).toEqual({ completed: 200, order: 'POSTED', onShelf: 0 });
    expect((await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } })).status_code).toBe('POSTED');
    expect((await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).status_code).toBe('CANCELLED');
  });
});
