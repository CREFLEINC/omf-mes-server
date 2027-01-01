/**
 * PDA 가 잘못 확정한 생산 창고 → 현장 W/O 출고를 결재 없이 취소한다(사용자 결정 2026-12-25) — 이미 쓴 자재는 결재 취소와 같은 판정으로 막는다.
 * 품목 X(1공정 · BOM 자재 A 개당 1). 보충 출고(자재 창고 → 생산 창고)는 `pda-issue-cancel.e2e-spec.ts` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('PDA W/O 출고 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let token: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'PIW25');
    await fx.setup();
    const terminal = await prisma.terminal.create({ data: {
      terminal_code: `PIW25-${fx.run}-PDA`, plant_id: fx.wip.ids.plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: fx.ids.g,
    } });
    token = app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.wip.ids.plant),
    });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** W/O 로 원장까지 전기한 출고 200. 창고 재고는 0 이 된다. */
  async function issued(workOrderId: bigint, qty = 200) {
    const lot = await fx.materialLot('A', qty);
    await fx.stock(lot.lotId, qty);
    const lineId = await fx.issue(lot.lotId, qty, workOrderId, AT(0, 10));
    const line = await prisma.goods_issue_line.findUniqueOrThrow({ where: { goods_issue_line_id: lineId } });
    await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
      businessDate: '2026-11-30', occurredAt: new Date(AT(0, 10)), transactionTypeCode: 'GOODS_ISSUE', transactionNo: `PIW25-${fx.run}-GI${lineId}`,
      statusCode: 'POSTED', plantId: Number(fx.wip.ids.plant), sourceDocumentTypeCode: 'GOODS_ISSUE', sourceDocumentId: Number(line.goods_issue_id),
      idempotencyKey: `PIW25-${fx.run}-GI${lineId}`,
      lines: [{
        itemId: Number(lot.itemId), lotId: Number(lot.lotId), qty, uomId: Number(fx.uom), ownershipTypeCode: 'OWNED',
        from: { warehouseId: Number(fx.ids.g), locationId: Number(fx.ids.gLocation), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
      }],
    }));
    const posted = await prisma.inventory_transaction_line.findFirstOrThrow({
      where: { inventory_transaction: { source_document_type_code: 'GOODS_ISSUE', source_document_id: line.goods_issue_id } },
    });
    await prisma.goods_issue_line.update({ where: { goods_issue_line_id: lineId }, data: { inventory_transaction_line_id: posted.inventory_transaction_line_id } });
    return { lot, issueId: line.goods_issue_id };
  }
  const cancelByPda = (issueId: bigint, status: number) =>
    fx.http().post(`/api/logistics/goods-issues/${issueId}:cancel`)
      .set('Authorization', `Bearer ${token}`).set('X-Worker-No', fx.wip.workerNo).set('Idempotency-Key', randomUUID())
      .send({ cancelReason: '다른 W/O 자재를 확정함' }).expect(status);
  const statusOf = async (issueId: bigint) => (await prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: issueId } })).status_code;
  const errorsOf = (body: unknown) => (body as { errors: { code: string; message: string }[] }).errors;

  it('⭐ 투입한 자재가 있으면 거절하고, 투입을 취소하면 취소되어 재고가 생산 창고로 돌아온다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    const pop = await fx.pop(`S${workOrderId}`, {});
    await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: pop.terminalId, started_at: new Date(AT(0)), status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
    const consumptionId = (await fx.consume(workOrderId, lot, 150, AT(1)).expect(201)).body.materialConsumptionId as number;

    const demandOf = async () => (await fx.http().get(`/api/logistics/goods-issues/${issueId}`).set('Cookie', fx.cookie).expect(200))
      .body.goodsIssue.demandWorkOrders.map((wo: { workOrderId: number }) => wo.workOrderId) as number[];
    expect(await demandOf()).toEqual([Number(workOrderId)]);

    const refused = await cancelByPda(issueId, 409);

    expect(errorsOf(refused.body)).toEqual([expect.objectContaining({ code: 'SUCCESSOR_EXISTS', message: '이미 투입한 자재가 있어 출고를 취소할 수 없습니다. 투입을 먼저 취소하세요.' })]);
    expect([await statusOf(issueId), await fx.onHand(lot.lotId)]).toEqual(['POSTED', 0]);

    await fx.http().post(`/api/production/material-consumptions/${consumptionId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'WRONG_LOT', occurredAt: AT(2) }).expect(200);
    const done = await cancelByPda(issueId, 200);
    expect(done.body).toMatchObject({ statusCode: 'CANCELLED', pickingOrderStatusCode: 'REGISTERED', repickable: true });
    expect([await statusOf(issueId), await fx.onHand(lot.lotId)]).toEqual(['CANCELLED', 200]);
    // 취소하면 피킹 줄 연결이 지워진다 — 받을 것이 없어 빈 목록이다.
    expect(await demandOf()).toEqual([]);
  });

  it.each([
    ['최종 마감된 W/O', '자재 사용이 확정된 W/O의 출고는 취소할 수 없습니다.'],
    ['반납한 자재가 있는 W/O', '반납·폐기·이관한 자재가 있어 출고를 취소할 수 없습니다. 남은 자재는 반납으로 돌리세요.'],
  ])('⛔ %s 의 출고는 거절하고 재고가 되살아나지 않는다', async (kind, message) => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    if (kind.startsWith('최종')) await fx.markFinalized(workOrderId);
    else await fx.returnLot(lot.lotId, 30, AT(1)).expect(201);
    const before = await fx.onHand(lot.lotId);

    const refused = await cancelByPda(issueId, 409);

    expect(errorsOf(refused.body)).toEqual([expect.objectContaining({ code: 'STATE_LOCKED', message })]);
    expect([await statusOf(issueId), await fx.onHand(lot.lotId)]).toEqual(['POSTED', before]);
  });

  it('취소된 W/O 의 출고는 재고만 돌아오고 지시서는 다시 열리지 않는다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CANCELLED' } });

    const done = await cancelByPda(issueId, 200);

    expect(done.body).toMatchObject({ statusCode: 'CANCELLED', pickingOrderStatusCode: 'COMPLETED', repickable: false });
    expect(await fx.onHand(lot.lotId)).toBe(200);
  });
});
