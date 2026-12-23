/**
 * POP 투입은 봉지 번호로 막지 않는다(사용자 결정 2026-12-23) — 다른 W/O 로 출고된 안 쓴 봉지는 받고 두 W/O 의 봉지를 서로 바꾼다.
 * PDA 출고 없이 생산 창고에서 가져온 봉지도 받고, 서버가 출고와 안 쓴 봉지 반납을 적는다. 자재 창고 봉지는 거절한다. 미리 판정은 등록과 같은 답을 낸다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { receivedTransferQty } from '../src/core/material-issue/planned-stock';
import { PrismaService } from '../src/prisma/prisma.service';
import { pendingTransfers } from '../src/production/material-consumption/transfer-auto-input';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number) => `2026-12-08T${String(hour).padStart(2, '0')}:00:00.000Z`;
type Lot = { lotId: bigint; itemId: bigint };

describe('POP 투입 — 봉지를 지정하지 않는다 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, `ANB${randomUUID().slice(0, 4).toUpperCase()}`);
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const workOrder = async (size = 100) => (await fx.released('x_10', size, 1)).workOrderId;
  const scan = (workOrderId: bigint, lot: Lot, qty = 1, hour = 5) => fx.wip.consumeOnly(workOrderId, lot, qty, AT(hour));
  const check = async (workOrderId: bigint, lot: Lot) =>
    (await fx.http().get(`/api/production/work-orders/${workOrderId}/input-check`).query({ lotId: Number(lot.lotId) }).set('Cookie', fx.cookie).expect(200)).body;
  /** 그 W/O 가 LOT 마다 가진 남은 양 — 0 은 뺀다. */
  async function held(workOrderId: bigint): Promise<Record<string, number>> {
    const { body } = await fx.http().get(`/api/production/work-orders/${workOrderId}/issued-lots`).set('Cookie', fx.cookie).expect(200);
    return Object.fromEntries((body.items as { lotId: number; remainingQty: number }[]).filter((row) => row.remainingQty > 0).map((row) => [String(row.lotId), row.remainingQty]));
  }
  async function rejected(workOrderId: bigint, lot: Lot, code: string, message: RegExp) {
    const { body } = await scan(workOrderId, lot).expect(400);
    expect(body.errors[0]).toMatchObject({ field: 'lotId', code, message: expect.stringMatching(message) as string });
    expect(await check(workOrderId, lot)).toMatchObject({ accepted: false, code, message: body.errors[0].message as string });
  }
  const id = (lot: Lot) => String(lot.lotId);
  /** 생산 창고에 있고 출고하지 않은 봉지. */
  async function stocked(qty: number): Promise<Lot> {
    const lot = await fx.materialLot();
    await fx.stock(lot.lotId, qty);
    return lot;
  }

  it('다른 W/O 의 안 쓴 봉지를 스캔하면 두 W/O 의 봉지가 서로 바뀌고 재고는 움직이지 않는다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const own = await fx.issuedLot(mine, 30, AT(0));
    const theirs = await fx.issuedLot(other, 30, AT(0));
    const ledger = () => prisma.inventory_transaction_line.count({ where: { lot_id: { in: [own.lotId, theirs.lotId] } } });
    const before = await ledger();

    expect(await check(mine, theirs)).toEqual({ accepted: true });
    await scan(mine, theirs, 30).expect(201);
    expect(await held(mine)).toEqual({ [id(theirs)]: 30 });
    expect(await held(other)).toEqual({ [id(own)]: 30 });
    expect(await ledger()).toBe(before);

    // 작업 시작이 바꿔 준 봉지를 투입으로 적지 않고, 받은 만큼 내줬으므로 출고 요청의 남은 양도 줄지 않는다.
    expect(await pendingTransfers(prisma, other)).toEqual([]);
    expect((await receivedTransferQty(prisma, [mine, other])).size).toBe(0);

    // 바꿔 준 봉지는 받은 W/O 에서 안 쓴 봉지다 — 그대로 스캔한다.
    await scan(other, own, 30).expect(201);
    await rejected(mine, own, 'INVALID', /이미 쓴 자재/);
  });

  it('봉지 크기가 다르면 같은 양만 바꾸고, 같은 크기 봉지를 먼저 내준다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const same = await fx.issuedLot(mine, 20, AT(0));
    const big = await fx.issuedLot(mine, 50, AT(1));
    const [first, second] = [await fx.issuedLot(other, 20, AT(0)), await fx.issuedLot(other, 15, AT(0))];

    await scan(mine, first).expect(201);
    expect(await held(other)).toEqual({ [id(same)]: 20, [id(second)]: 15 });
    await scan(mine, second).expect(201);
    expect(await held(mine)).toEqual({ [id(first)]: 20, [id(second)]: 15, [id(big)]: 35 });
    expect(await held(other)).toEqual({ [id(same)]: 20, [id(big)]: 15 });
  });

  it('내줄 봉지가 없으면 그대로 받는다 · 이미 투입한 봉지는 내주지 않는다', async () => {
    const [mine, other] = [await workOrder(), await workOrder()];
    const used = await fx.issuedLot(mine, 10, AT(0));
    await scan(mine, used).expect(201);
    const theirs = await fx.issuedLot(other, 10, AT(0));
    await scan(mine, theirs).expect(201);
    expect(await held(mine)).toEqual({ [id(used)]: 10, [id(theirs)]: 10 });
    expect(await held(other)).toEqual({});
  });

  it('PDA 출고 없이 가져온 생산 창고 봉지를 스캔하면 그 봉지가 출고되고 안 쓴 봉지가 그만큼 돌아온다', async () => {
    const mine = await workOrder();
    const own = await fx.issuedLot(mine, 30, AT(0));
    const bag = await stocked(30);

    expect(await check(mine, bag)).toEqual({ accepted: true });
    const consumptionId = BigInt((await scan(mine, bag, 30).expect(201)).body.materialConsumptionId as number);
    expect(await held(mine)).toEqual({ [id(bag)]: 30 });
    expect([await fx.onHand(bag.lotId), await fx.onHand(own.lotId)]).toEqual([0, 30]);

    const issue = await prisma.goods_issue.findFirstOrThrow({ where: { auto_consumption_id: consumptionId } });
    const order = await prisma.picking_order.findUniqueOrThrow({ where: { picking_order_id: issue.source_document_id } });
    const request = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: order.source_document_id } });
    expect([issue.status_code, order.status_code, request.status_code]).toEqual(['POSTED', 'POSTED', 'POSTED']);
    const returned = await prisma.material_return.findFirstOrThrow({ where: { auto_consumption_id: consumptionId }, include: { material_return_line: true } });
    expect(returned.material_return_line.map((row) => [row.lot_id, Number(row.return_qty), row.work_order_id, row.destination_location_id])).toEqual([[own.lotId, 30, mine, fx.ids.gLocation]]);

    // 돌아온 봉지는 창고 재고다 — 다른 W/O 도, 이 W/O 도 다시 스캔할 수 있다.
    const other = await workOrder();
    await scan(other, own, 30).expect(201);
    expect(await held(other)).toEqual({ [id(own)]: 30 });
    expect(await fx.onHand(own.lotId)).toBe(0);
  });

  it('생산 창고 봉지 — 크기가 다르면 같은 양만 돌려놓고, 돌려놓을 봉지가 없으면 추가로 출고한다', async () => {
    const mine = await workOrder();
    const own = await fx.issuedLot(mine, 50, AT(0));
    const [first, second, third] = [await stocked(20), await stocked(40), await stocked(10)];
    await scan(mine, first).expect(201);
    expect(await held(mine)).toEqual({ [id(first)]: 20, [id(own)]: 30 });
    await scan(mine, second).expect(201);
    await scan(mine, third).expect(201);
    expect(await held(mine)).toEqual({ [id(first)]: 20, [id(second)]: 40, [id(third)]: 10 });
    expect(await fx.onHand(own.lotId)).toBe(50);
  });

});
