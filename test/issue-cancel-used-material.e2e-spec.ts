/**
 * 이미 쓴 자재의 출고 취소 막기(사용자 결정 2026-12-20) — 현장 수령 기록이 없어도 투입·반납·폐기·이관·투입 확인·채움했거나 최종 마감된 출고는 취소하지 않는다.
 * 투입을 스캔하지 않는 공정(품목 Q)은 실적이 있으면 취소하지 않는다.
 * 품목 X(1공정 · BOM 자재 A 개당 1) — 실적 100 + 100 이면 기대 A 200 이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { CancelEligibilityService } from '../src/logistics/document-progress/cancel-eligibility.service';
import { DocumentCancelExecuteService } from '../src/logistics/document-progress/document-cancel-execute.service';
import { DocumentCancelService } from '../src/logistics/document-progress/document-cancel.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';
import { removeRoute, seedRouteIfAbsent } from './approval-request.fixture';
import { FinalCloseFixture } from './support/final-close-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const CONTRACT = 'production-02생산실행.json';
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const CONSUMED = { response: { errors: [{ code: 'SUCCESSOR_EXISTS', message: '이미 투입한 자재가 있어 출고를 취소할 수 없습니다. 투입을 먼저 취소하세요.' }] } };
const MOVED = { response: { errors: [{ code: 'STATE_LOCKED', message: '반납·폐기·이관한 자재가 있어 출고를 취소할 수 없습니다. 남은 자재는 반납으로 돌리세요.' }] } };
const PRODUCED = { response: { errors: [{ code: 'STATE_LOCKED', message: '투입을 스캔하지 않는 공정은 실적이 있으면 출고를 취소할 수 없습니다. 남은 자재는 반납으로 돌리세요.' }] } };
const CONFIRMED = { response: { errors: [{ code: 'STATE_LOCKED', message: '투입 확인이나 채움이 있어 출고를 취소할 수 없습니다. 그 기록을 먼저 취소하세요.' }] } };
const FINALIZED = { response: { errors: [{ code: 'STATE_LOCKED', message: '자재 사용이 확정된 W/O의 출고는 취소할 수 없습니다.' }] } };

describe('이미 쓴 자재의 출고 취소 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let userId: number;
  let cancelRouteId: bigint | null = null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'ICU20', ['P-02-04']);
    await fx.setup();
    const user = await prisma.app_user.findFirstOrThrow({ orderBy: { app_user_id: 'desc' } });
    userId = Number(user.app_user_id);
    cancelRouteId = await seedRouteIfAbsent(prisma, 'GOODS_ISSUE_CANCEL', [user.app_user_id]);
  }, 120_000);

  afterAll(async () => {
    await removeRoute(prisma, cancelRouteId);
    await app.close();
  });

  /** W/O 로 원장까지 전기한 출고. 창고 재고는 0 이 된다. */
  async function issued(workOrderId: bigint, qty = 200, lot?: { lotId: bigint; itemId: bigint; lotNo: string }) {
    const used = lot ?? await fx.materialLot('A', qty);
    if (lot === undefined) await fx.stock(used.lotId, qty);
    const lineId = await fx.issue(used.lotId, qty, workOrderId, AT(0, 10));
    const line = await prisma.goods_issue_line.findUniqueOrThrow({ where: { goods_issue_line_id: lineId } });
    await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
      businessDate: '2026-11-30', occurredAt: new Date(AT(0, 10)), transactionTypeCode: 'GOODS_ISSUE', transactionNo: `ICU20-${fx.run}-GI${lineId}`,
      statusCode: 'POSTED', plantId: Number(fx.wip.ids.plant), sourceDocumentTypeCode: 'GOODS_ISSUE', sourceDocumentId: Number(line.goods_issue_id),
      idempotencyKey: `ICU20-${fx.run}-GI${lineId}`,
      lines: [{
        itemId: Number(used.itemId), lotId: Number(used.lotId), qty, uomId: Number(fx.uom), ownershipTypeCode: 'OWNED',
        from: { warehouseId: Number(fx.ids.g), locationId: Number(fx.ids.gLocation), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
      }],
    }));
    const posted = await prisma.inventory_transaction_line.findFirstOrThrow({
      where: { inventory_transaction: { source_document_type_code: 'GOODS_ISSUE', source_document_id: line.goods_issue_id } },
    });
    await prisma.goods_issue_line.update({ where: { goods_issue_line_id: lineId }, data: { inventory_transaction_line_id: posted.inventory_transaction_line_id } });
    return { lot: used, issueId: line.goods_issue_id };
  }

  const issueRow = (id: bigint) => prisma.goods_issue.findUniqueOrThrow({ where: { goods_issue_id: id } });
  /** 취소 요청 + 승인 완료 — 승인 엔진은 다른 e2e 범위다. */
  const requestCancel = async (id: bigint) => {
    const approval = await app.get(DocumentCancelService).requestCancel('GOODS_ISSUE', id, (await issueRow(id)).version_no, '취소', userId);
    await prisma.approval_request.update({ where: { approval_request_id: approval.approvalRequestId }, data: { status_code: 'APPROVED' } });
  };
  const cancel = async (id: bigint) => app.get(DocumentCancelExecuteService).cancel('GOODS_ISSUE', id, (await issueRow(id)).version_no, userId);
  const openSession = async (workOrderId: bigint) => {
    const pop = await fx.pop(`S${workOrderId}`, {});
    await prisma.work_session.create({ data: {
      work_order_id: workOrderId, session_no: 1, terminal_id: pop.terminalId, started_at: new Date(AT(0)), status_code: 'RUNNING', idempotency_key: randomUUID(),
    } });
  };

  it('투입했으면 취소 요청을 거절하고 후속 목록에 그 투입을 보여 준다 — 투입을 취소하면 출고도 취소된다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    await openSession(workOrderId);
    const consumptionId = (await fx.consume(workOrderId, lot, 150, AT(1)).expect(201)).body.materialConsumptionId as number;

    await expect(requestCancel(issueId)).rejects.toMatchObject(CONSUMED);
    expect((await issueRow(issueId)).status_code).toBe('POSTED');
    expect(await app.get(CancelEligibilityService).evaluate(prisma, 'GOODS_ISSUE', issueId, { withSuccessorRows: true })).toMatchObject({
      cancellable: false, cancelBlockedReasonCode: 'SUCCESSOR_EXISTS', successorCount: 1,
      successors: [{ successorTypeCode: 'MATERIAL_CONSUMPTION', successorId: BigInt(consumptionId), qty: 150 }],
    });

    await fx.http().post(`/api/production/material-consumptions/${consumptionId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'WRONG_LOT', occurredAt: AT(2) }).expect(200);
    await requestCancel(issueId);
    await cancel(issueId);
    expect(await fx.onHand(lot.lotId)).toBe(200);
  });

  it('같은 LOT 이 두 W/O 로 나갔으면 투입한 W/O 의 출고만 막는다 — 한꺼번에 물어도 전표마다 제 판정이다', async () => {
    const first = await fx.released('x_10', 100, 2);
    const second = await fx.released('x_10', 100, 2);
    const lot = await fx.materialLot('A', 200);
    await fx.stock(lot.lotId, 200);
    const unused = await issued(first.workOrderId, 100, lot);
    const used = await issued(second.workOrderId, 100, lot);
    await openSession(second.workOrderId);
    await fx.consume(second.workOrderId, lot, 50, AT(1)).expect(201);

    const judged = await app.get(CancelEligibilityService).evaluateMany(prisma, 'GOODS_ISSUE', [unused.issueId, used.issueId]);
    expect(judged.get(unused.issueId)).toMatchObject({ cancellable: true, successorCount: 0 });
    expect(judged.get(used.issueId)).toMatchObject({ cancellable: false, materialUse: 'CONSUMED', successorCount: 1 });
  });

  it('최종 마감된 W/O 의 출고는 취소를 요청할 수 없고 재고가 되살아나지 않는다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    await fx.consume(workOrderId, lot, 200, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    await expect(requestCancel(issueId)).rejects.toMatchObject(FINALIZED);
    expect((await issueRow(issueId)).status_code).toBe('POSTED');
    expect(await fx.onHand(lot.lotId)).toBe(0);
  });

  it('승인을 기다리는 사이 투입하거나 최종 마감하면 실행에서 거절한다', async () => {
    const consumed = await fx.released('x_10', 100, 2);
    const first = await issued(consumed.workOrderId);
    const finalized = await fx.released('x_10', 100, 2);
    const second = await issued(finalized.workOrderId);
    await requestCancel(first.issueId);
    await requestCancel(second.issueId);
    // 취소 요청된 출고의 LOT 은 투입 API 가 이미 막는다 — 막기 전에 보낸 투입이 늦게 들어온 자리를 재현한다.
    await insertConsumption(prisma, consumed.workOrderId, first.lot);
    await fx.markFinalized(finalized.workOrderId);

    await expect(cancel(first.issueId)).rejects.toMatchObject(CONSUMED);
    await expect(cancel(second.issueId)).rejects.toMatchObject(FINALIZED);
    expect([await fx.onHand(first.lot.lotId), await fx.onHand(second.lot.lotId)]).toEqual([0, 0]);
  });

  it('투입이 먼저 W/O 를 잡았으면 취소는 기다렸다가 그 투입을 보고 거절한다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    await requestCancel(issueId);
    let cancelling: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT work_order_id FROM production.work_order WHERE work_order_id = ${workOrderId} FOR SHARE`;
      await insertConsumption(tx, workOrderId, lot);
      cancelling = cancel(issueId).then(() => '취소됨', (error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(await cancelling).toMatchObject(CONSUMED);
    expect(await fx.onHand(lot.lotId)).toBe(0);
  });

  /** 200 을 내보내 다 쓰고 남은 출고 50 이 있는 W/O — 실적 200. 기본은 POP 마감까지. */
  async function leftover(close = true) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const used = await issued(workOrderId, 200);
    const extra = await issued(workOrderId, 50);
    await fx.consume(workOrderId, used.lot, 200, AT(1)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
    if (close) expect((await fx.close(workOrderId)).status).toBe(200);
    return { workOrderId, ...extra };
  }
  const blockers = async (workOrderId: bigint) => (await fx.preview(workOrderId).expect(200)).body.blockers as string[];

  it('취소 대기 중인 출고가 있으면 최종 마감을 막는다(사용자 결정 2026-12-21) — 취소를 끝내면 재고로 돌아오고 마감된다', async () => {
    const { workOrderId, lot, issueId } = await leftover();
    await requestCancel(issueId);

    const blocked = await fx.finalize(workOrderId);
    expect(contractValidator(CONTRACT, 'POST /production/work-orders/{workOrderId}:finalize', 409)(blocked.body)).toBe(true);
    expect([blocked.status, blocked.body.message, blocked.body.meta]).toEqual([
      409, `취소 대기 중인 출고가 있습니다. 출고 취소를 끝내거나 취소 요청을 거둔 뒤 자재 사용을 확정해 주세요. (${lot.lotNo})`,
      { reasons: [{ code: 'ISSUE_CANCEL_PENDING', lotNos: [lot.lotNo] }] },
    ]);
    const preview = await fx.preview(workOrderId).expect(200);
    expect(contractValidator(CONTRACT, 'GET /production/work-orders/{workOrderId}/final-close-preview')(preview.body)).toBe(true);
    expect([preview.body.blockers, preview.body.issueCancelPendingLotNos, preview.body.returnNotReceivedLotNos]).toEqual([['ISSUE_CANCEL_PENDING'], [lot.lotNo], []]);
    const listed = await fx.http().get('/api/production/work-orders').set('Cookie', fx.cookie)
      .query({ productionPlanId: Number(fx.wip.ids.planX), size: 200, consumptionMismatch: true }).expect(200);
    expect((listed.body.items as { workOrderId: number; consumptionBlockCode?: string }[]).find((row) => row.workOrderId === Number(workOrderId)))
      .toMatchObject({ consumptionBlockCode: 'ISSUE_CANCEL_PENDING' });
    await expect(prisma.$transaction((tx) => app.get(WorkOrderFinalizeService).finalizeWithin(tx, workOrderId, 'AUTO')))
      .rejects.toMatchObject({ conflict: { code: 'FINAL_CLOSE_BLOCKED' } });

    await cancel(issueId);
    expect(await fx.onHand(lot.lotId)).toBe(50);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
  });

  it('취소 요청을 거두면 남은 자재로 다시 센다 — 쓸 자재가 취소 대기라 모자라면 취소 대기를 먼저 보인다', async () => {
    const extra = await leftover();
    await requestCancel(extra.issueId);
    await app.get(DocumentCancelService).withdrawCancel('GOODS_ISSUE', extra.issueId, (await issueRow(extra.issueId)).version_no);
    expect(await blockers(extra.workOrderId)).toEqual(['CONSUMPTION_MISMATCH', 'INPUT_UNCONFIRMED']);

    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const only = await issued(workOrderId, 200);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await requestCancel(only.issueId);
    expect(await blockers(workOrderId)).toEqual(['ISSUE_CANCEL_PENDING', 'CONSUMPTION_MISMATCH']);
  });

  it('대조하지 않는 W/O(재작업 등)도 막고, 연동 W/O 와 창고에서 나간 적 없는 출고는 막지 않는다', async () => {
    const { workOrderId, issueId } = await leftover(false);
    await requestCancel(issueId);
    const { production_plan_id: planId } = await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { consumption_reconcile: false } });
    expect(await blockers(workOrderId)).toEqual(['ISSUE_CANCEL_PENDING']);

    const linked = (on: boolean) => prisma.production_plan.update({ where: { production_plan_id: planId as bigint }, data: { created_automatically: on } });
    await linked(true);
    const forLinked = await blockers(workOrderId).finally(() => linked(false));
    expect(forLinked).toEqual([]);

    await prisma.goods_issue_line.updateMany({ where: { goods_issue_id: issueId }, data: { inventory_transaction_line_id: null } });
    expect(await blockers(workOrderId)).toEqual([]);
  });

  it('최종 마감이 먼저 W/O 를 잡았으면 취소 요청은 기다렸다가 거절된다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { issueId } = await issued(workOrderId);
    let requesting: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT work_order_id FROM production.work_order WHERE work_order_id = ${workOrderId} FOR UPDATE`;
      requesting = requestCancel(issueId).then(() => '요청됨', (error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx.work_order_final_close.create({ data: { work_order_id: workOrderId, finalized_at: new Date(), method_code: 'MANUAL', matched_relation_count: 0 } });
    });
    expect(await requesting).toMatchObject(FINALIZED);
    expect((await issueRow(issueId)).status_code).toBe('POSTED');
  });

  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);
  const purge = async (workOrderId: bigint, lot: { lotId: bigint; itemId: bigint }) => {
    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: fx.wip.workerNo } });
    await prisma.material_purge.create({ data: {
      work_order_id: workOrderId, lot_id: lot.lotId, item_id: lot.itemId, purge_qty: 30, uom_id: fx.uom, reason_code: 'OTHER',
      worker_id: worker.worker_id, occurred_at: new Date(AT(1)), idempotency_key: randomUUID(),
    } });
  };

  it.each(['반납', '현장 반납', '폐기', '이관', '퍼지'])('%s 한 자재가 있으면 투입이 없어도 취소를 요청할 수 없고 재고가 늘지 않는다', async (kind) => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    const base = { lotId: Number(lot.lotId), qty: 30 };
    if (kind === '반납') await fx.returnLot(lot.lotId, 30, AT(1)).expect(201);
    if (kind === '현장 반납') await adjust(workOrderId, { kind: 'FIELD_RETURN', ...base }).expect(201);
    if (kind === '폐기') await adjust(workOrderId, { kind: 'SCRAP', reason: '오염', ...base }).expect(201);
    if (kind === '이관') await adjust(workOrderId, { kind: 'TRANSFER', toWorkOrderId: Number((await fx.released('x_10', 100, 2)).workOrderId), ...base }).expect(201);
    if (kind === '퍼지') await purge(workOrderId, lot);
    const before = await fx.onHand(lot.lotId);

    await expect(requestCancel(issueId)).rejects.toMatchObject(MOVED);
    expect((await issueRow(issueId)).status_code).toBe('POSTED');
    expect(await fx.onHand(lot.lotId)).toBe(before);
  });

  it('폐기를 취소하면 출고도 취소된다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    const scrap = (await adjust(workOrderId, { kind: 'SCRAP', reason: '오염', lotId: Number(lot.lotId), qty: 30 }).expect(201)).body.adjustmentId as number;
    await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${scrap}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).send().expect(200);

    await requestCancel(issueId);
    await cancel(issueId);
    expect(await fx.onHand(lot.lotId)).toBe(200);
  });

  it('승인을 기다리는 사이 퍼지하면 실행에서 거절한다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    await requestCancel(issueId);
    await purge(workOrderId, lot);

    await expect(cancel(issueId)).rejects.toMatchObject(MOVED);
    expect(await fx.onHand(lot.lotId)).toBe(0);
  });

  it('출고 취소가 먼저 W/O 를 잡았으면 반납은 기다렸다가 취소된 출고를 보고 거절한다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    // BOM 단위를 재고 단위로 못 바꾸면 반납 여지(쓴 양 상한)를 세지 않는다 — 셀 수 있으면 그 상한이 대신 막아 이 틈이 가려진다.
    const uom = await prisma.uom.create({ data: { uom_code: `ICU${fx.run}`.slice(0, 20), uom_name: '환산 없는 단위' } });
    const components = { component_item_id: fx.itemA, uom_id: fx.uom };
    const changed = await prisma.bom_component.findMany({ where: components, select: { bom_component_id: true } });
    await prisma.bom_component.updateMany({ where: components, data: { uom_id: uom.uom_id } });
    let returning: Promise<number> = Promise.resolve(0);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT work_order_id FROM production.work_order WHERE work_order_id = ${workOrderId} FOR NO KEY UPDATE`;
      returning = fx.returnLot(lot.lotId, 30, AT(1)).then((response) => response.status);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await tx.goods_issue.update({ where: { goods_issue_id: issueId }, data: { status_code: 'CANCELLED', cancelled_at: new Date() } });
    });
    const status = await returning;
    await prisma.bom_component.updateMany({ where: { bom_component_id: { in: changed.map((row) => row.bom_component_id) } }, data: { uom_id: fx.uom } });
    expect(status).toBe(400);
    expect(await fx.onHand(lot.lotId)).toBe(0);
  });

  it('반납됐다가 다른 W/O 로 다시 나간 LOT 은 앞 W/O 의 투입이 막지 않는다', async () => {
    const before = await fx.released('x_10', 100, 2);
    const { lot } = await issued(before.workOrderId);
    await fx.consume(before.workOrderId, lot, 150, AT(1)).expect(201);
    await prisma.inventory_balance.updateMany({ where: { lot_id: lot.lotId, location_id: fx.ids.gLocation }, data: { on_hand_qty: 50 } });
    const after = await fx.released('x_10', 100, 2);
    const again = await issued(after.workOrderId, 50, lot);

    await requestCancel(again.issueId);
    await cancel(again.issueId);
    expect(await fx.onHand(lot.lotId)).toBe(50);
  });

  it('투입을 스캔하지 않는 공정은 실적 전에만 취소된다 — 승인을 기다리는 사이 실적이 생겨도 실행에서 거절한다', async () => {
    const before = await fx.released('q_10', 100, 2);
    const unused = await issued(before.workOrderId, 200, await stocked('B', 200));
    await requestCancel(unused.issueId);
    await cancel(unused.issueId);
    expect(await fx.onHand(unused.lot.lotId)).toBe(200);

    const { workOrderId, slots } = await fx.released('q_10', 100, 2);
    const waiting = await issued(workOrderId, 100, await stocked('B', 100));
    const used = await issued(workOrderId, 100, await stocked('B', 100));
    await requestCancel(waiting.issueId);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);

    await expect(cancel(waiting.issueId)).rejects.toMatchObject(PRODUCED);
    await expect(requestCancel(used.issueId)).rejects.toMatchObject(PRODUCED);
    expect([await fx.onHand(waiting.lot.lotId), await fx.onHand(used.lot.lotId)]).toEqual([0, 0]);
  });

  it('스캔 없는 공정은 실적을 모두 취소하면 출고를 취소할 수 있다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId, 200, await stocked('B', 200));
    const results = [];
    for (const slot of slots) results.push((await fx.result(workOrderId, slot.lot_id, 100, AT(2)).expect(201)).body.productionResultId as number);
    const undo = (id: number) => fx.http().post(`/api/production/production-results/${id}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'MISENTRY' }).expect(201);

    await undo(results[0]);
    await expect(requestCancel(issueId)).rejects.toMatchObject(PRODUCED);
    await undo(results[1]);
    await requestCancel(issueId);
    await cancel(issueId);
    expect(await fx.onHand(lot.lotId)).toBe(200);
  });

  it('전에 투입 스캔이 만든 자동 출고는 그보다 먼저 저장된 투입이라도 살아 있으면 취소되지 않는다 — 투입을 취소하면 취소된다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId, 20);
    await openSession(workOrderId);
    const consumptionId = (await fx.wip.consumeOnly(workOrderId, lot, 20, AT(1)).expect(201)).body.materialConsumptionId as number;
    // 자동 출고는 투입을 먼저 저장하고 나서 출고를 적었다.
    await prisma.material_consumption.update({ where: { material_consumption_id: consumptionId }, data: { recorded_at: new Date(Date.now() - 3_600_000) } });
    await prisma.goods_issue.update({ where: { goods_issue_id: issueId }, data: { auto_consumption_id: consumptionId } });

    await expect(requestCancel(issueId)).rejects.toMatchObject(CONSUMED);
    expect(await fx.onHand(lot.lotId)).toBe(0);

    await fx.http().post(`/api/production/material-consumptions/${consumptionId}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo).send({ reasonCode: 'WRONG_LOT', occurredAt: AT(2) }).expect(200);
    await requestCancel(issueId);
    await cancel(issueId);
    expect(await fx.onHand(lot.lotId)).toBe(20);
  });

  it('스캔하는 공정은 실적이 있어도 투입하지 않은 LOT 의 출고는 취소된다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);

    await requestCancel(issueId);
    await cancel(issueId);
    expect(await fx.onHand(lot.lotId)).toBe(200);
  });

  it.each(['투입 확인', '다른 LOT 채움'])('%s 이 있으면 취소할 수 없고, 그 기록을 취소하면 풀린다', async (kind) => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const { lot, issueId } = await issued(workOrderId, 100);
    for (const slot of slots) await fx.result(workOrderId, slot.lot_id, 100, AT(2)).expect(201);
    const body = kind === '투입 확인'
      ? { kind: 'INPUT_CONFIRM', lotId: Number(lot.lotId), reason: '스캔 누락' }
      : { kind: 'FILL', lotId: Number((await stocked('A', 100)).lotId), qty: 100 };
    const recorded = (await adjust(workOrderId, body).expect(201)).body.adjustmentId as number;

    await expect(requestCancel(issueId)).rejects.toMatchObject(CONFIRMED);
    expect(await fx.onHand(lot.lotId)).toBe(0);

    await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${recorded}:cancel`).set('Cookie', fx.cookie)
      .set('Idempotency-Key', randomUUID()).send().expect(200);
    await requestCancel(issueId);
    await cancel(issueId);
    expect(await fx.onHand(lot.lotId)).toBe(100);
  });

  it.each(['투입', '폐기', '퍼지', '투입 확인'])('반납됐다가 같은 W/O 로 다시 나간 LOT 은 다시 나간 뒤의 %s 만 막는다', async (kind) => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const { lot } = await issued(workOrderId, 100);
    const use = async () => {
      if (kind === '투입') await insertConsumption(prisma, workOrderId, lot);
      if (kind === '폐기') await adjust(workOrderId, { kind: 'SCRAP', reason: '오염', lotId: Number(lot.lotId), qty: 10 }).expect(201);
      if (kind === '퍼지') await purge(workOrderId, lot);
      if (kind === '투입 확인') await prisma.work_order_close_adjustment.create({ data: {
        work_order_id: workOrderId, kind_code: 'INPUT_CONFIRM', item_id: lot.itemId, lot_id: lot.lotId, reason_text: '스캔 누락', created_by: userId,
      } });
    };
    await use();
    await prisma.inventory_balance.updateMany({ where: { lot_id: lot.lotId, location_id: fx.ids.gLocation }, data: { on_hand_qty: 50 } });
    const again = await issued(workOrderId, 50, lot);
    const verdict = () => app.get(CancelEligibilityService).evaluate(prisma, 'GOODS_ISSUE', again.issueId);

    expect((await verdict()).cancellable).toBe(true);
    await use();
    expect((await verdict()).cancellable).toBe(false);
  });

  async function stocked(item: 'A' | 'B', qty: number) {
    const lot = await fx.materialLot(item, qty);
    await fx.stock(lot.lotId, qty);
    return lot;
  }

  async function insertConsumption(db: Pick<PrismaService, 'material_consumption'>, workOrderId: bigint, lot: { lotId: bigint; itemId: bigint }) {
    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: fx.wip.workerNo } });
    await db.material_consumption.create({ data: {
      consumption_no: `ICU20-${randomUUID().slice(0, 12)}`, work_order_id: workOrderId, item_id: lot.itemId, lot_id: lot.lotId, consumption_type_code: 'NORMAL',
      input_qty: 100, uom_id: fx.uom, occurred_at: new Date(AT(1)), worker_id: worker.worker_id, status_code: 'REGISTERED', idempotency_key: randomUUID(),
    } });
  }
});
