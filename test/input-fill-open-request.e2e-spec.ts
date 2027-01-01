/**
 * PDA 출고 없이 투입한 생산 창고 봉지가 원래 출고 요청을 채운다(사용자 결정 2026-12-23).
 * 품목 X(1공정 · BOM 자재 A 개당 1) — 100 개 W/O 를 배포하면 A 100 의 통째 출고 요청과 빈 피킹 지시서가 하나씩 생긴다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { MaterialIssueReleaser } from '../src/core/material-issue/release-request';
import { DocumentCancelExecuteService } from '../src/logistics/document-progress/document-cancel-execute.service';
import { DocumentCancelService } from '../src/logistics/document-progress/document-cancel.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { removeRoute, seedRouteIfAbsent } from './approval-request.fixture';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number) => `2026-11-30T${String(hour).padStart(2, '0')}:00:00.000Z`;
const ORDERS = '/api/logistics/picking-orders';
type Lot = { lotId: bigint; itemId: bigint; lotNo: string };

describe('POP 투입 — 생산 창고 봉지가 출고 요청을 채운다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let userId: bigint;
  let pda = '';
  let cancelRouteId: bigint | null = null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `FOR${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `${fx.prefix}-PDA`, plant_id: fx.wip.ids.plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING',
    } });
    pda = app.get(JwtService).sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.wip.ids.plant) });
    userId = (await prisma.app_user.findFirstOrThrow({ orderBy: { app_user_id: 'desc' } })).app_user_id;
    cancelRouteId = await seedRouteIfAbsent(prisma, 'GOODS_ISSUE_CANCEL', [userId]);
  }, 120_000);

  afterAll(async () => {
    await removeRoute(prisma, cancelRouteId);
    await app.close();
  });

  async function scene() {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    const request = await prisma.material_issue_request.findFirstOrThrow({ where: { work_order_id: workOrderId } });
    const [order] = await ordersOf(request.material_issue_request_id);
    return { workOrderId, requestId: request.material_issue_request_id, orderId: order.picking_order_id };
  }
  const ordersOf = (requestId: bigint) => prisma.picking_order.findMany({
    where: { source_document_type_code: 'MATERIAL_ISSUE_REQUEST', source_document_id: requestId }, orderBy: { picking_order_id: 'asc' },
  });
  const orderStatus = async (id: bigint) => (await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: id } })).status_code;
  /** 요청 상태와 출고한 양. */
  async function requestState(id: bigint) {
    const row = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: id }, include: { material_issue_request_line: true } });
    return [row.status_code, Number(row.material_issue_request_line[0].issued_qty)];
  }
  async function stocked(qty: number): Promise<Lot> {
    const lot = await fx.materialLot();
    await fx.stock(lot.lotId, qty);
    return lot;
  }
  const scan = (workOrderId: bigint, lot: Lot, qty = 1) => fx.wip.consumeOnly(workOrderId, lot, qty, AT(5));
  const issuedLots = async (workOrderId: bigint) =>
    (await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200)).body as {
      items: { lotId: number; remainingQty: number }[]; pendingIssues: { remainingQty: number }[];
    };
  const pending = async (workOrderId: bigint) => (await issuedLots(workOrderId)).pendingIssues.map((row) => row.remainingQty);
  const asPda = (test: request.Test) => test.set('Authorization', `Bearer ${pda}`).set('X-Worker-No', fx.wip.workerNo);
  const pick = (orderId: bigint, lot: Lot) => asPda(fx.http().post(`${ORDERS}/${orderId}:pick-lot`)).set('Idempotency-Key', randomUUID())
    .send({ lotNo: lot.lotNo, businessDate: '2026-11-30', occurredAt: AT(4) });
  async function complete(orderId: bigint) {
    const { body } = await asPda(fx.http().get(`${ORDERS}/${orderId}/completion-preview`)).expect(200);
    return asPda(fx.http().post(`${ORDERS}/${orderId}:complete`)).set('Idempotency-Key', randomUUID())
      .send({ businessDate: '2026-11-30', occurredAt: AT(6), token: body.token as string, confirmUnpicked: true });
  }
  /** 출고 작업일 전의 대기 요청으로 되돌린다 — 배포 때 지시서가 생긴다. */
  async function toWaiting(requestId: bigint, orderId: bigint) {
    await prisma.picking_order.delete({ where: { picking_order_id: orderId } });
    await prisma.material_issue_request.update({ where: { material_issue_request_id: requestId }, data: { status_code: 'WAITING', released_at: null } });
  }
  const release = (requestId: bigint) => prisma.$transaction((tx) => app.get(MaterialIssueReleaser).release(tx, requestId, `FOR-PK-${randomUUID().slice(0, 8)}`, null));

  it('요청한 양을 다 투입하면 요청이 끝나고 빈 피킹 지시서가 사라진다 — 새 요청을 만들지 않는다', async () => {
    const { workOrderId, requestId, orderId } = await scene();
    await scan(workOrderId, await stocked(100), 100).expect(201);
    expect(await requestState(requestId)).toEqual(['POSTED', 100]);
    expect(await orderStatus(orderId)).toBe('CANCELLED');
    expect(await pending(workOrderId)).toEqual([]);
    expect(await prisma.material_issue_request.count({ where: { work_order_id: workOrderId } })).toBe(1);
  });

  it('일부만 투입하면 나머지만 남고, PDA 는 나머지만 내보내면 끝난다', async () => {
    const { workOrderId, requestId, orderId } = await scene();
    await scan(workOrderId, await stocked(40)).expect(201);
    expect(await requestState(requestId)).toEqual(['REGISTERED', 40]);
    expect(await pending(workOrderId)).toEqual([60]);
    expect(await orderStatus(orderId)).toBe('REGISTERED');
    await pick(orderId, await stocked(60)).expect(200);
    expect((await complete(orderId)).status).toBe(200);
    expect(await requestState(requestId)).toEqual(['POSTED', 100]);
  });

  it('PDA 가 이미 집은 봉지는 건드리지 않는다 — 남은 양보다 큰 봉지를 투입해도 집은 봉지를 출고할 수 있다', async () => {
    const { workOrderId, requestId, orderId } = await scene();
    const picked = await stocked(70);
    await pick(orderId, picked).expect(200);
    await scan(workOrderId, await stocked(110)).expect(201);
    expect(await requestState(requestId)).toEqual(['REGISTERED', 110]);
    expect(Number((await prisma.picking_line.aggregate({ where: { picking_order_id: orderId }, _sum: { picked_qty: true } }))._sum.picked_qty)).toBe(70);
    expect((await complete(orderId)).status).toBe(200);
    expect(await requestState(requestId)).toEqual(['POSTED', 180]);
  });

  it('재생재 봉지는 신재의 요청 줄을 채운다', async () => {
    const { workOrderId, requestId } = await scene();
    const virgin = await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } });
    const { item_id: itemId } = await prisma.item.create({ data: {
      item_code: `${virgin.item_code}S`, item_name: '재생재', item_type_code: 'RAW_MATERIAL', base_uom_id: fx.uom, lot_controlled: true,
    } });
    const lot = await fx.materialLot();
    await prisma.lot.update({ where: { lot_id: lot.lotId }, data: { item_id: itemId } });
    await fx.stock(lot.lotId, 30);
    await scan(workOrderId, { ...lot, itemId }, 30).expect(201);
    expect(await requestState(requestId)).toEqual(['REGISTERED', 30]);
  });

  it('출고해 두고 안 쓴 봉지가 있어도 요청을 채우고 그 봉지는 그대로 둔다 · 다 채운 뒤에는 요청을 새로 만든다', async () => {
    const { workOrderId, requestId, orderId } = await scene();
    const own = await fx.issuedLot(workOrderId, 30, AT(0));
    const requests = () => prisma.material_issue_request.count({ where: { work_order_id: workOrderId } });
    const before = await requests();
    const [same, big, extra] = [await stocked(30), await stocked(120), await stocked(10)];
    await scan(workOrderId, same).expect(201);
    expect(await requestState(requestId)).toEqual(['REGISTERED', 30]);
    await scan(workOrderId, big).expect(201);
    expect([await requestState(requestId), await orderStatus(orderId), await requests()]).toEqual([['POSTED', 150], 'CANCELLED', before]);
    await scan(workOrderId, extra).expect(201);
    expect([await requestState(requestId), await requests(), await fx.onHand(own.lotId)]).toEqual([['POSTED', 150], before + 1, 0]);
    expect(Object.fromEntries((await issuedLots(workOrderId)).items.filter((row) => row.remainingQty > 0).map((row) => [row.lotId, row.remainingQty])))
      .toEqual({ [String(own.lotId)]: 30, [String(same.lotId)]: 30, [String(big.lotId)]: 120, [String(extra.lotId)]: 10 });
  });

  it('배포 전 요청도 채운다 — 배포하면 나머지만 지시하고, 다 나갔으면 지시서 없이 끝난다', async () => {
    const part = await scene();
    await toWaiting(part.requestId, part.orderId);
    await scan(part.workOrderId, await stocked(40)).expect(201);
    expect(await requestState(part.requestId)).toEqual(['WAITING', 40]);
    expect(await release(part.requestId)).toBe(true);
    expect((await ordersOf(part.requestId)).map((row) => row.status_code)).toEqual(['POSTED', 'REGISTERED']);

    const full = await scene();
    await toWaiting(full.requestId, full.orderId);
    await scan(full.workOrderId, await stocked(100)).expect(201);
    expect(await release(full.requestId)).toBe(true);
    expect(await requestState(full.requestId)).toEqual(['POSTED', 100]);
    expect((await ordersOf(full.requestId)).map((row) => row.status_code)).toEqual(['POSTED']);
  });

  it.each(['REGISTERED', 'WAITING'])('투입과 그 출고를 취소하면 요청의 남은 양이 돌아온다 — 요청 %s', async (status) => {
    const { workOrderId, requestId, orderId } = await scene();
    if (status === 'WAITING') await toWaiting(requestId, orderId);
    const bag = await stocked(100);
    const consumptionId = BigInt((await scan(workOrderId, bag).expect(201)).body.materialConsumptionId as number);
    await prisma.material_consumption.update({ where: { material_consumption_id: consumptionId }, data: { status_code: 'CANCELLED' } });
    const issue = () => prisma.goods_issue.findFirstOrThrow({ where: { auto_consumption_id: consumptionId } });
    const { goods_issue_id: issueId } = await issue();
    const approval = await app.get(DocumentCancelService).requestCancel('GOODS_ISSUE', issueId, (await issue()).version_no, '취소', Number(userId));
    await prisma.approval_request.update({ where: { approval_request_id: approval.approvalRequestId }, data: { status_code: 'APPROVED' } });
    await app.get(DocumentCancelExecuteService).cancel('GOODS_ISSUE', issueId, (await issue()).version_no, Number(userId));

    expect(await requestState(requestId)).toEqual([status, 0]);
    expect(await pending(workOrderId)).toEqual([100]);
    expect(await fx.onHand(bag.lotId)).toBe(100);
    expect((await ordersOf(requestId)).filter((row) => row.status_code === 'REGISTERED')).toHaveLength(status === 'WAITING' ? 0 : 1);
  });

  it('PDA 가 지시서를 잡고 있으면 기다린다 — 그사이 집은 양을 빼고 채운다', async () => {
    const { workOrderId, requestId, orderId } = await scene();
    const spare = await fx.issuedLot(workOrderId, 20, AT(0));
    const [picked, bag] = [await stocked(100), await stocked(50)];
    const [requestLine] = await prisma.material_issue_request_line.findMany({ where: { material_issue_request_id: requestId } });
    let answered = false;
    let scanning: Promise<number> = Promise.resolve(0);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT picking_order_id FROM logistics.picking_order WHERE picking_order_id = ${orderId} FOR UPDATE`;
      scanning = scan(workOrderId, bag).then(({ status }) => { answered = true; return status; });
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(answered).toBe(false);
      await tx.picking_line.create({ data: {
        picking_order_id: orderId, line_no: 1, item_id: picked.itemId, lot_id: picked.lotId, location_id: fx.ids.gLocation, planned_qty: 100, picked_qty: 100,
        uom_id: fx.uom, status_code: 'REGISTERED', material_issue_request_line_id: requestLine.material_issue_request_line_id,
      } });
    });
    expect(await scanning).toBe(201);
    // PDA 가 요청을 다 집었다 — 채울 것이 없어 요청을 새로 만들고, 원래 요청과 안 쓴 봉지는 그대로다.
    expect(await requestState(requestId)).toEqual(['REGISTERED', 0]);
    expect(await orderStatus(orderId)).toBe('REGISTERED');
    expect([await fx.onHand(spare.lotId), await fx.onHand(bag.lotId)]).toEqual([0, 0]);
  });
});
