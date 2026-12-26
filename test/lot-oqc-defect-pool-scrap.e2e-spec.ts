/**
 * OQC 가 뺀 불량과 통째로 불합격한 LOT 의 폐기 전 과정 — W/O 별로 모은 불량 LOT 을 폐기 처분 → 폐기 출고 요청 → 결재 → 확정까지 API 로 이어 돌리고,
 * 재고와 ERP 하루 묶음에 같은 수량이 나가는지 본다. OQC 불량은 재작업하지 않고 폐기한다(사용자 결정 2026-12-26).
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PERMISSIONS } from '../src/common/permissions/permissions';
import { OutboxService } from '../src/core/outbox';
import { DayCollector } from '../src/integration/erp/day/day-collector';
import { DAY_DOCUMENT_TARGET } from '../src/integration/erp/day/day-document';
import { MAT_MOVE, OTHER_ISSUE, PROD_RSLT } from '../src/integration/erp/rcv-tables';
import { matMoveBuilder } from '../src/integration/erp/send/mat-move.send';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { productionReceiptBuilder } from '../src/integration/erp/send/production-receipt.send';
import { PrismaService } from '../src/prisma/prisma.service';
import { removeRoute, seedRouteIfAbsent } from './approval-request.fixture';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse } from './support/in-process-fixture';
import { ensureSystemProcess } from './support/system-process';

const PREFIX = 'DPSCR';
const ORDER_WAREHOUSE = `${PREFIX}-O`;
const DAY = '2026-11-30';
const AT = (hour: number) => `${DAY}T0${hour}:00:00.000Z`;

interface Place { warehouseId: bigint; locationId: bigint; code: string }
interface Issue { goodsIssueId: number; versionNo: number }

describe('OQC 가 뺀 불량의 폐기 전 과정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let inProcess: InProcessPlace;
  let store: Place;
  let defect: Place;
  let pop: PopTerminal;
  let defectCodeId: number;
  let routeId: bigint | null = null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, PREFIX, PERMISSIONS.map((permission) => permission.code));
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    await warehouse(ORDER_WAREHOUSE, 'PRODUCT');
    store = await warehouse(`${PREFIX}-F`, 'PRODUCT');
    defect = await warehouse(`${PREFIX}-DEF`, 'DEFECT');
    await prisma.production_order.updateMany({
      where: { production_order_no: `${PREFIX}-PO-X` },
      data: { erp_order_no: `${PREFIX}-ERP-X`, erp_operation_no: '010', erp_storage_location_code: ORDER_WAREHOUSE },
    });
    pop = await fx.pop('OQC', { can_print_label: true });
    await ensureSystemProcess(prisma, fx.wip.ids.plant, 'OQC');
    await prisma.worker.updateMany({ where: { worker_no: fx.wip.workerNo }, data: { app_user_id: fx.wip.ids.userId } });
    if ((await prisma.inspection_plan.count({ where: { item_id: fx.wip.ids.itemX, inspection_type_code: 'OQC' } })) === 0) {
      await prisma.inspection_plan.create({ data: {
        inspection_plan_code: `${PREFIX}-OQC`, inspection_plan_name: 'OQC', inspection_type_code: 'OQC', item_id: fx.wip.ids.itemX,
        inspection_plan_version: { create: { plan_version: 1, sampling_method_code: 'FULL', status_code: 'CONFIRMED', effective_from: new Date('2026-01-01T00:00:00.000Z') } },
      } });
    }
    const group = await prisma.defect_code.create({ data: { defect_code: `${PREFIX}-${fx.run}-G`, defect_name: '외관' } });
    defectCodeId = Number((await prisma.defect_code.create({
      data: { defect_code: `${PREFIX}-${fx.run}-C`, defect_name: '긁힘', parent_defect_code_id: group.defect_code_id },
    })).defect_code_id);
    routeId = await seedRouteIfAbsent(prisma, 'GOODS_ISSUE_DISPOSAL', [fx.wip.ids.userId]);
  }, 120_000);

  afterAll(async () => {
    await removeRoute(prisma, routeId);
    const plant = { plant_id: fx.wip.ids.plant };
    const ids = (await prisma.erp_day_document.findMany({ where: plant })).map((row) => row.erp_day_document_id);
    await prisma.integration_message.deleteMany({ where: { target_type_code: DAY_DOCUMENT_TARGET, target_id: { in: ids } } });
    // 낱개를 대기로 두면 같은 DB 로 다시 돌린 시험이 또 묶는다.
    await prisma.integration_message.updateMany({ where: { erp_day_document_line: { some: { erp_day_document: plant } } }, data: { status_code: 'DONE' } });
    await prisma.erp_day_document_line.deleteMany({ where: { erp_day_document: plant } });
    await prisma.erp_day_document.deleteMany({ where: plant });
    await app.close();
  });

  it('⭐ 재공창고 — LOT 둘에서 뺀 4개와 5개를 한 번에 폐기하면 재고가 9개 줄고, ERP 에는 생산입고 200 뒤에 폐기 9 가 나간다', async () => {
    const { workOrderId, lotIds: [first, second] } = await made();
    const box = await remove(first, 4);
    expect(await remove(second, 5)).toBe(box);

    const issue = await disposalOf(box, 9, inProcess);
    const approval = await requestApproval(issue);
    expect((await post(issue)).body.errors).toMatchObject([{ code: 'APPROVAL_IN_PROGRESS' }]);
    expect(await onHand(box)).toEqual([[inProcess.warehouseId, 9]]);

    await approve(approval);
    expect((await post(issue)).status).toBe(200);
    expect(await onHand(box, first, second)).toEqual([[inProcess.warehouseId, 96], [inProcess.warehouseId, 95]]);

    await sentAt('INVENTORY_TRANSACTION', await ledgerOf(issue), '2026-10-12T09:00:00');
    // 최종 마감 전에 도는 묶음 — 생산입고가 아직 없어 폐기는 기다린다.
    await collect('2026-10-14T08:00:00');
    await finalize(workOrderId, '2026-10-14T09:00:00');
    await collect('2026-10-16T12:00:00');
    expect(await sent('2026-10-12')).toEqual([]);
    expect(await sent('2026-10-14')).toEqual([[PROD_RSLT.name, undefined, undefined, [200]], [OTHER_ISSUE.name, ORDER_WAREHOUSE, undefined, [9]]]);
  });

  it('⭐ 제품 창고에서 불량창고로 옮긴 불량도 결재 뒤 그 창고 PDA 로 내보내고, ERP 에는 불량창고의 폐기로 나간다', async () => {
    const { workOrderId, lotIds: [first, second] } = await made();
    const received = [await receive(first), await receive(second)];
    const box = await remove(first, 4);
    await remove(second, 5);
    const moved = await toDefectWarehouse(store, box, 9);

    const issue = await disposalOf(box, 9, defect);
    expect((await scanPost(issue, box)).body.errors).toMatchObject([{ code: 'APPROVAL_REQUIRED' }]);
    await approve(await requestApproval(issue));
    expect((await scanPost(issue, box)).status).toBe(200);
    expect(await onHand(box, first, second)).toEqual([[store.warehouseId, 96], [store.warehouseId, 95]]);

    await finalize(workOrderId, '2026-10-19T09:00:00');
    for (const [index, ledger] of [...received, moved, await ledgerOf(issue)].entries()) {
      await sentAt('INVENTORY_TRANSACTION', ledger, `2026-10-19T1${String(index)}:00:00`);
    }
    await collect('2026-10-21T12:00:00');
    expect(await sent('2026-10-19')).toEqual([
      [PROD_RSLT.name, undefined, undefined, [200]], [MAT_MOVE.name, ORDER_WAREHOUSE, store.code, [100, 100]],
      [MAT_MOVE.name, store.code, defect.code, [9]], [OTHER_ISSUE.name, defect.code, undefined, [9]],
    ]);
  });

  it('⭐ 검사 대기 재고와 정상 재고에서 뺀 불량을 모은 상자도 한 번에 옮기고 한 번에 폐기한다', async () => {
    const { lotIds: [first, second] } = await made(100);
    const box = await remove(first, 4);
    expect(await remove(second, 5)).toBe(box);

    await toDefectWarehouse(inProcess, box, 9);
    const issue = await disposalOf(box, 9, defect);
    await approve(await requestApproval(issue));

    expect((await post(issue)).status).toBe(200);
    expect(await onHand(box, first, second)).toEqual([[inProcess.warehouseId, 96], [inProcess.warehouseId, 95]]);
  });

  it('⭐ 통째로 불합격한 LOT 의 재고가 검사 대기 60 · 정상 40 이어도 전부를 한 번에 옮기고 한 번에 폐기한다', async () => {
    const { lotIds: [lot] } = await made(60);
    await fx.asPop(fx.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), pop).send({
      lotId: Number(lot), overallJudgmentCode: 'REJECTED', inspectedAt: AT(5), defects: [{ defectCodeId, defectQty: 3 }],
    }).expect(201);

    expect((await send(inProcess, lot, 60)).body.errors).toMatchObject([{ field: 'lines[0].lotId', code: 'INVALID' }]);
    // 보내기를 취소하면 저마다 제 상태로 돌아간다.
    const { body } = await send(inProcess, lot, 100);
    expect((body.lines as { lineNo: number; shippedQty: number }[]).map((line) => [line.lineNo, line.shippedQty])).toEqual([[1, 60], [2, 40]]);
    await fx.asPop(fx.http().post(`/api/logistics/stock-transfers/${body.stockTransfer.stockTransferId as number}:cancel`).set('Idempotency-Key', randomUUID()), await pda(inProcess))
      .send({ versionNo: 1, cancelReason: '잘못 보냄' }).expect(200);
    const states = [['INSPECTION_PENDING', 'AVAILABLE', 60], ['NORMAL', 'AVAILABLE', 40]];
    expect(await stateOf(lot, inProcess)).toEqual(states);

    await toDefectWarehouse(inProcess, lot, 100);
    expect(await stateOf(lot, defect)).toEqual(states);
    const issue = await disposalOf(lot, 100, defect);
    await approve(await requestApproval(issue));
    expect((await post(issue)).status).toBe(200);
    expect(await onHand(lot)).toEqual([]);
  });

  /** 100개짜리 LOT 둘을 만들어 완료 스캔까지 — 제품은 재공창고에 있다. 첫 LOT 의 `firstPending` 개는 PQC 의뢰가 열린 동안 만들어 검사 대기 재고다. */
  async function made(firstPending = 0): Promise<{ workOrderId: bigint; lotIds: bigint[] }> {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    await fx.consume(workOrderId, await fx.issuedLot(workOrderId, 200, AT(1)), 200, AT(2)).expect(201);
    for (const [index, { lot_id: lotId }] of slots.entries()) {
      const pending = index === 0 ? firstPending : 0;
      const pqc = pending > 0 ? await prisma.inspection_request.create({ data: {
        inspection_request_no: `IRQ-${randomUUID()}`, inspection_type_code: 'PQC', target_type_code: 'WORK_ORDER', target_id: workOrderId, work_order_id: workOrderId,
        item_id: fx.wip.ids.itemX, target_qty: 200, uom_id: fx.uom, status_code: 'REQUESTED', requested_at: new Date(),
      } }) : null;
      if (pqc !== null) {
        await fx.result(workOrderId, lotId, pending, AT(3)).expect(201);
        await prisma.inspection_request.update({ where: { inspection_request_id: pqc.inspection_request_id }, data: { status_code: 'CANCELLED' } });
        await prisma.lot.update({ where: { lot_id: lotId }, data: { status_code: 'NORMAL' } });
      }
      if (pending < 100) await fx.result(workOrderId, lotId, 100 - pending, AT(3)).expect(201);
      await fx.wip.complete(lotId, AT(4)).expect(200);
    }
    return { workOrderId, lotIds: slots.map((slot) => slot.lot_id) };
  }

  /** POP 이 합격으로 판정하며 불량을 뺀다 — 담긴 불량 LOT 을 준다. */
  async function remove(lotId: bigint, qty: number): Promise<bigint> {
    const { body } = await fx.asPop(fx.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), pop).send({
      lotId: Number(lotId), overallJudgmentCode: 'ACCEPTED', inspectedAt: AT(5), removedQty: qty, businessDate: DAY, defects: [{ defectCodeId, defectQty: qty }],
    }).expect(201);
    return BigInt(body.defectLot.lotId as number);
  }

  /** 폐기 처분과 폐기 출고 요청 — 관리웹이 보내는 그대로다. 아직 결재를 올리지 않았다. */
  async function disposalOf(box: bigint, qty: number, from: InProcessPlace): Promise<Issue> {
    const { nonconformance } = await prisma.nonconformance_lot.findFirstOrThrow({ where: { lot_id: box }, include: { nonconformance: true } });
    const decided = await session(fx.http().post(`/api/quality/nonconformances/${nonconformance.nonconformance_id}/disposition-decisions`))
      .set('If-Match', String(nonconformance.version_no)).send({ dispositionTypeCode: 'SCRAP', decisionQty: qty, uomId: Number(fx.uom), reason: '긁힘' }).expect(201);
    const { body } = await session(fx.http().post('/api/logistics/goods-issues')).send({
      issueTypeCode: 'OTHER', sourceDocumentTypeCode: 'DISPOSITION_DECISION', sourceDocumentId: decided.body.dispositionDecisionId, reasonCode: 'OTHER',
      sourceWarehouseId: Number(from.warehouseId), issuedAt: AT(6), businessDate: DAY, occurredAt: AT(6), postImmediately: false,
      lines: [{ itemId: Number(fx.wip.ids.itemX), lotId: Number(box), issueQty: qty, uomId: Number(fx.uom), sourceLocationId: Number(from.locationId) }],
    }).expect(201);
    return { goodsIssueId: body.goodsIssue.goodsIssueId as number, versionNo: 1 };
  }

  /** 결재를 올린다 — 결재함에서 볼 주소를 준다. */
  async function requestApproval({ goodsIssueId, versionNo }: Issue): Promise<string> {
    const { body } = await session(fx.http().post(`/api/logistics/goods-issues/${goodsIssueId}:request-approval`))
      .set('If-Match', String(versionNo)).send({ reason: '폐기 승인 요청' }).expect(202);
    return `/api/app/approval-requests/${body.approvalRequestId as number}`;
  }

  async function approve(approval: string): Promise<void> {
    const detail = await fx.http().get(approval).set('Cookie', fx.cookie).expect(200);
    await session(fx.http().post(`${approval}:approve`)).set('If-Match', detail.headers.etag).send({}).expect(200);
  }

  const post = ({ goodsIssueId, versionNo }: Issue): request.Test => session(fx.http().post(`/api/logistics/goods-issues/${goodsIssueId}:post`))
    .set('If-Match', String(versionNo)).send({ businessDate: DAY, occurredAt: AT(7) });

  const scanPost = async ({ goodsIssueId, versionNo }: Issue, box: bigint): Promise<request.Response> =>
    fx.asPop(fx.http().post(`/api/logistics/goods-issues/${goodsIssueId}:scan-post`).set('Idempotency-Key', randomUUID()), await pda(defect))
      .send({ versionNo, lotIds: [Number(box)], businessDate: DAY, occurredAt: AT(7) });

  /** 제품 창고로 입고한다. */
  async function receive(lotId: bigint): Promise<bigint> {
    const { body } = await session(fx.http().post('/api/logistics/goods-receipts')).send({
      receiptTypeCode: 'PRODUCT', plantId: Number(fx.wip.ids.plant), warehouseId: Number(store.warehouseId), receiptDatetime: AT(4), businessDate: DAY,
      lines: [{
        itemId: Number(fx.wip.ids.itemX), lotId: Number(lotId), receiptQty: 100, uomId: Number(fx.uom), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE',
        destinationLocationId: Number(store.locationId),
      }],
    }).expect(201);
    return ledgerWhere('GOODS_RECEIPT', body.goodsReceipt.goodsReceiptId as number);
  }

  /** 나가는 창고 PDA 가 불량창고로 보낸다. */
  async function send(from: InProcessPlace, box: bigint, qty: number): Promise<request.Response> {
    const unit = Number(fx.wip.ids.unit);
    return fx.asPop(fx.http().post('/api/logistics/stock-transfers').set('Idempotency-Key', randomUUID()), await pda(from)).send({
      transferTypeCode: 'NORMAL', fromBusinessUnitId: unit, toBusinessUnitId: unit, fromWarehouseId: Number(from.warehouseId), toWarehouseId: Number(defect.warehouseId),
      businessDate: DAY, occurredAt: AT(6),
      lines: [{
        itemId: Number(fx.wip.ids.itemX), lotId: Number(box), requestedQty: qty, uomId: Number(fx.uom),
        fromLocationId: Number(from.locationId), toLocationId: Number(defect.locationId),
      }],
    });
  }

  /** 보내고 불량창고 PDA 가 도착 처리한다. */
  async function toDefectWarehouse(from: InProcessPlace, box: bigint, qty: number): Promise<bigint> {
    const { body, status } = await send(from, box, qty);
    expect(status).toBe(201);
    const stockTransferId = body.stockTransfer.stockTransferId as number;
    await fx.asPop(fx.http().post(`/api/logistics/stock-transfers/${stockTransferId}:arrive`).set('Idempotency-Key', randomUUID()), await pda(defect)).send({
      businessDate: DAY, occurredAt: AT(6),
      lines: (body.lines as { stockTransferLineId: number; shippedQty: number }[]).map((line) => ({ stockTransferLineId: line.stockTransferLineId, receivedQty: line.shippedQty })),
    }).expect(200);
    return ledgerWhere('STOCK_TRANSFER', stockTransferId);
  }

  async function finalize(workOrderId: bigint, at: string): Promise<void> {
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    await sentAt('WORK_ORDER', workOrderId, at);
  }

  /** 남은 재고 — [창고, 양] (LOT 순). */
  async function onHand(...lotIds: bigint[]): Promise<[bigint, number][]> {
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: { in: lotIds }, on_hand_qty: { gt: 0 } }, orderBy: { lot_id: 'asc' } });
    return rows.map((row) => [row.warehouse_id, row.on_hand_qty.toNumber()]);
  }

  /** 그 자리에 남은 재고 — [품질, 재고 상태, 양]. */
  const stateOf = async (lotId: bigint, at: InProcessPlace) => (await prisma.inventory_balance.findMany({
    where: { lot_id: lotId, location_id: at.locationId, on_hand_qty: { gt: 0 } }, orderBy: { quality_status_code: 'asc' },
  })).map((row) => [row.quality_status_code, row.inventory_status_code, row.on_hand_qty.toNumber()]);

  const ledgerOf = (issue: Issue) => ledgerWhere('GOODS_ISSUE', issue.goodsIssueId);
  const ledgerWhere = async (type: string, id: number) => (await prisma.inventory_transaction.findFirstOrThrow({
    where: { source_document_type_code: type, source_document_id: BigInt(id) }, orderBy: { inventory_transaction_id: 'asc' },
  })).inventory_transaction_id;

  const sentAt = (target: string, id: bigint, at: string) => prisma.integration_message.updateMany({
    where: { target_type_code: target, target_id: id }, data: { created_at: new Date(`${at}+07:00`), available_at: new Date(`${at}+07:00`) },
  });
  const collect = (at: string) =>
    new DayCollector(prisma, app.get(OutboxService), [productionReceiptBuilder(prisma), matMoveBuilder(prisma), otherIssueBuilder(prisma)])
      .collect(new Date(`${at}+07:00`), async () => undefined);
  /** 그날 묶음 가운데 제품이 든 것 — [표, 나간 창고, 받은 창고, 양]. */
  const sent = async (sendDate: string) => (await prisma.erp_day_document.findMany({
    where: { plant_id: fx.wip.ids.plant, send_date: new Date(sendDate) }, include: { erp_day_document_line: { where: { item_code: `${PREFIX}-X` } } },
    orderBy: { erp_day_document_id: 'asc' },
  })).filter((row) => row.erp_day_document_line.length > 0).map((row) => {
    const values = row.document_values as Record<string, unknown>;
    return [row.relay_table_name, values.FROM_SL_CD ?? values.SL_CD, values.TO_SL_CD, row.erp_day_document_line.map((line) => line.qty.toNumber())];
  });

  const session = (test: request.Test): request.Test => test.set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID());

  async function warehouse(code: string, type: string): Promise<Place> {
    const row = await prisma.warehouse.findFirst({ where: { warehouse_code: code } }) ?? await prisma.warehouse.create({ data: {
      plant_id: fx.wip.ids.plant, business_unit_id: fx.wip.ids.unit, warehouse_code: code, warehouse_name: code, warehouse_type_code: type, management_level_code: 'WAREHOUSE',
      is_defect: type === 'DEFECT',
    } });
    const whole = await prisma.location.findFirstOrThrow({ where: { warehouse_id: row.warehouse_id, system_role_code: 'WAREHOUSE_WHOLE' } });
    return { warehouseId: row.warehouse_id, locationId: whole.location_id, code };
  }

  /** 그 창고에서 일하는 PDA. */
  async function pda(at: InProcessPlace): Promise<PopTerminal> {
    const row = await prisma.terminal.create({ data: {
      terminal_code: `${PREFIX}-${randomUUID().slice(0, 8)}`, plant_id: fx.wip.ids.plant, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: at.warehouseId,
    } });
    return {
      terminalId: row.terminal_id, workerNo: fx.wip.workerNo,
      token: app.get(JwtService).sign({ sub: Number(row.terminal_id), typ: 'terminal', tv: row.token_version, terminalCode: row.terminal_code, plantId: Number(fx.wip.ids.plant) }),
    };
  }
});
