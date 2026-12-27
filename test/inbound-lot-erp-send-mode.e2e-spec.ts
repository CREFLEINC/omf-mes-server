/**
 * 피처 005 S12 — ERP 구매입고의 입고 쪽 제외(R-25 · T098). 새 흐름(`ON_FINALIZE`) 입하 LOT 은 입고·입고 취소 때 ERP 로 아무것도 가지 않고,
 * 이전 데이터(`PER_RECEIPT`)는 지금 경로(입고별 묶음·입고 취소 C 행·줄 축 배정 `ALLOC` 묶음) 그대로다(FR-051).
 * 새 흐름 LOT 은 도우미(발행 → 받기 → 마감 → IQC 합격), 이전 데이터 줄·LOT 은 데이터 이전 1 모양으로 직접 세운다. 입고·취소·배정은 서비스로
 * 부르고 묶음 행은 빌더로 만든다(선례 `erp-send-goods-receipt.e2e-spec.ts`). 최종 마감 묶음(`INBOUND_LOT` · omf-all-around#265)의 행도 여기서 본다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { ContractException } from '../src/common/errors';
import { PERMISSIONS } from '../src/common/permissions/permissions';
import { RowDraft } from '../src/integration/erp/outbound-rows';
import { OutboxService } from '../src/core/outbox';
import { goodsReceiptBuilder } from '../src/integration/erp/send/goods-receipt.send';
import { relayDateTime } from '../src/integration/erp/send/relay-time';
import { DocumentCancelExecuteService } from '../src/logistics/document-progress/document-cancel-execute.service';
import { GoodsReceiptService } from '../src/logistics/goods-receipt/goods-receipt.service';
import { enqueueMissingInboundLotReceipts } from '../src/logistics/inbound-lot/inbound-lot-erp';
import { InboundAllocationService } from '../src/logistics/inbound-receipt/inbound-allocation.service';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { InboundLotFixture, IssuedMaterialLot, idempotencyKey, issueAndReceive, passInboundLotIqc, sessionAuth, terminalAuth } from './support/inbound-lot-fixture';
import { createItemInspectionPlan } from './support/item-inspection-plan-fixture';

const PREFIX = 'E12E';
const TZ = 'Asia/Ho_Chi_Minh';
const DAY = localDate(new Date(), TZ);
const WORKER_NO = `${PREFIX}-W1`;

interface ReceiptLot {
  lotId: bigint;
  inboundLineId: bigint;
  qty: number;
}

describe('피처 005 S12 — ERP 구매입고 입고 쪽 제외 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let cookie: string;
  let receipts: GoodsReceiptService;
  let cancels: DocumentCancelExecuteService;
  let allocations: InboundAllocationService;
  let fx: InboundLotFixture;
  const ids: Record<string, bigint> = {};
  const keys = new Set<string>();
  let terminalSeq = 0;
  let seq = 0;
  /** US8-6 의 새 흐름 입하 줄 — FR-051 이 줄 축 배정이 막히는지 본다. */
  let newFlowLine: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    receipts = app.get(GoodsReceiptService);
    cancels = app.get(DocumentCancelExecuteService);
    allocations = app.get(InboundAllocationService);
    await cleanup();
    await makeMasters();
    cookie = await makeUser('ALL', PERMISSIONS.map((permission) => permission.code));
    await prisma.worker.create({
      data: { worker_no: `${PREFIX}-W2`, worker_name: 'ERP제외검사자', business_unit_id: ids.unit, plant_id: ids.plant, app_user_id: ids.user, status_code: 'EMPLOYED' },
    });
    fx = {
      app, issuer: terminalAuth(await terminalToken('POP'), WORKER_NO), receiver: terminalAuth(await terminalToken('MOBILE'), WORKER_NO),
      businessDate: DAY, keys, inspector: sessionAuth(cookie), prisma,
    };
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('US8-6 SC-010 새 흐름 LOT 입고 → IF-GR-SEND 입고 묶음 없음, 입고 취소 → 취소 C 묶음 없음·「마감 승인 대기」에서 빠짐', async () => {
    await makeOrder(ids.s1, '2026-10-01', [20]);
    const passed = await passedLot(ids.s1, 2, 10);
    newFlowLine = passed.inboundLineId;
    const outboxBefore = await outboxCount();

    const detail = await receive(passed.lots.map((lot) => ({ lotId: BigInt(lot.lotId), inboundLineId: passed.inboundLineId, qty: lot.lotQty })));
    const receiptNo = detail.goodsReceipt.goodsReceiptNo;
    expect(detail.goodsReceipt.erpMessageQueued).toBe(false);
    expect(await messageOf(receiptNo)).toBeNull();
    expect(await finalizableOf(passed.inboundLotId)).toBe(true);

    await requestCancel(detail.goodsReceipt.goodsReceiptId);
    expect(await finalizableOf(passed.inboundLotId)).toBe(false);
    const cancelled = await cancels.cancel('GOODS_RECEIPT', BigInt(detail.goodsReceipt.goodsReceiptId), await receiptVersion(detail.goodsReceipt.goodsReceiptId), Number(ids.user));
    expect(cancelled.statusCode).toBe('CANCELLED');
    expect(await messageOf(`CANCEL:${receiptNo}`)).toBeNull();
    expect(await outboxCount()).toBe(outboxBefore);
    const row = await request(app.getHttpServer()).get(`/api/logistics/inbound-lots/${String(passed.inboundLotId)}`).set('Cookie', cookie).expect(200);
    expect(row.body).toMatchObject({ finalizable: false, goodsReceivedQty: 0, finalizeBlockers: [{ code: 'NOT_RECEIVED', lotNos: passed.lots.map((lot) => lot.lotNo).sort() }] });
  });

  it('SC-010 이전 데이터 + 새 흐름 LOT 이 섞인 입고 한 건 → 입고 묶음은 적재하고 행은 이전 데이터 줄 몫만', async () => {
    const legacyOrder = await makeOrder(ids.s2, '2026-09-01', [30], 30);
    const legacy = await makeLegacyLot(ids.s2, 30, [{ orderLine: legacyOrder[0], qty: 30 }]);
    const newOrder = await makeOrder(ids.s2, '2026-08-01', [10]);
    const passed = await passedLot(ids.s2, 1, 10);
    expect(await prisma.inbound_receipt_po_allocation.findMany({ where: { inbound_receipt_line_id: passed.inboundLineId }, select: { purchase_order_line_id: true } }))
      .toEqual([{ purchase_order_line_id: newOrder[0] }]);

    const detail = await receive([legacy, { lotId: BigInt(passed.lots[0].lotId), inboundLineId: passed.inboundLineId, qty: 10 }]);
    expect(detail.goodsReceipt.erpMessageQueued).toBe(true);
    expect(await messageOf(detail.goodsReceipt.goodsReceiptNo)).toMatchObject({ target_type_code: 'GOODS_RECEIPT', status_code: 'PENDING' });
    const rows = await build('GOODS_RECEIPT', BigInt(detail.goodsReceipt.goodsReceiptId));
    expect(summary(rows)).toEqual([[orderNoOf(legacyOrder[0]), 1, '30']]);
  });

  it('US8-7 FR-051 이전 데이터 LOT 입고 → 입고 취소 → 다시 입고 = 입고별 묶음·C 묶음, 줄 축 ALLOC 묶음은 이전 데이터만, 같은 수량이 두 키로 가는 일 0건', async () => {
    const order = await makeOrder(ids.s3, '2026-09-01', [30, 10], 30);
    const legacy = await makeLegacyLot(ids.s3, 40, [{ orderLine: order[0], qty: 30 }]);

    const first = await receive([legacy]);
    expect(await messageOf(first.goodsReceipt.goodsReceiptNo)).not.toBeNull();
    expect(summary(await build('GOODS_RECEIPT', BigInt(first.goodsReceipt.goodsReceiptId)))).toEqual([[orderNoOf(order[0]), 1, '30']]);
    await requestCancel(first.goodsReceipt.goodsReceiptId);
    await cancels.cancel('GOODS_RECEIPT', BigInt(first.goodsReceipt.goodsReceiptId), await receiptVersion(first.goodsReceipt.goodsReceiptId), Number(ids.user));
    expect(await messageOf(`CANCEL:${first.goodsReceipt.goodsReceiptNo}`)).toMatchObject({ target_type_code: 'GOODS_RECEIPT_CANCEL' });

    const second = await receive([legacy]);
    expect(await messageOf(second.goodsReceipt.goodsReceiptNo)).not.toBeNull();
    // 입고 뒤 미배정 10 을 ERP 발주 라인 2 에 잇는다 — 자기 묶음(ALLOC)으로 가고 입고 묶음에서는 빠진다.
    const added = await allocations.addToLine(legacy.inboundLineId, order[1], new Prisma.Decimal(10), Number(ids.user));
    const allocationId = BigInt(added.inboundReceiptPoAllocationId);
    expect(await messageOf(`ALLOC:${String(allocationId)}`)).toMatchObject({ target_type_code: 'INBOUND_RECEIPT_PO_ALLOCATION' });
    const receiptRows = summary(await build('GOODS_RECEIPT', BigInt(second.goodsReceipt.goodsReceiptId)));
    const allocationRows = summary(await build('INBOUND_RECEIPT_PO_ALLOCATION', allocationId));
    expect(receiptRows).toEqual([[orderNoOf(order[0]), 1, '30']]);
    expect(allocationRows).toEqual([[orderNoOf(order[0]), 2, '10']]);
    expect([...receiptRows, ...allocationRows].reduce((sum, row) => sum + Number(row[2]), 0)).toBe(40);

    // 새 흐름 줄은 줄 축 배정이 막힌다(R-7) — ALLOC 묶음이 생기지 않는다.
    const blocked = await allocations.addToLine(newFlowLine, order[1], new Prisma.Decimal(1), Number(ids.user))
      .catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(ContractException);
    expect((blocked as ContractException).getStatus()).toBe(409);
    const newFlowAllocations = await prisma.inbound_receipt_po_allocation.findMany({ where: { inbound_receipt_line_id: newFlowLine }, select: { inbound_receipt_po_allocation_id: true } });
    for (const row of newFlowAllocations) expect(await messageOf(`ALLOC:${String(row.inbound_receipt_po_allocation_id)}`)).toBeNull();
  });

  it('#265 입고가 여러 건으로 나뉜 입하 LOT — 행 수량은 입고 합을 발주일 순으로 채운 몫이고 키는 입하 LOT 번호 하나다', async () => {
    const newer = await makeOrder(ids.s4, '2026-11-01', [15]);
    const older = await makeOrder(ids.s4, '2026-10-01', [10]);
    const passed = await passedLot(ids.s4, 3, 10);
    // W-01-16 으로 배정을 갈아 끼운다. 새 발주를 먼저 적어 배정 id 순서를 발주일 순서와 어긋나게 한다.
    await replaceAllocations(passed.inboundLotId, [[newer[0], 15], [older[0], 10]]);
    const [first, second, third] = receiptLots(passed);
    await receive([first]);
    await receive([second]);
    await receive([third], 'defect');
    await leftDefectWarehouse(third.lotId);
    const finalized = await finalize(passed.inboundLotId);

    // 최종 마감이 적재한 묶음을 그대로 바꾸개에 넣는다.
    const queued = await messageOf(finalized.inbound_lot_no);
    expect([queued?.target_type_code, String(queued?.target_id), queued?.status_code]).toEqual(['INBOUND_LOT', String(finalized.inbound_lot_id), 'PENDING']);
    const rows = await build(queued?.target_type_code ?? '', queued?.target_id ?? 0n);
    // 입고 합은 20 이다(불량창고 10 은 뺀다). 오래된 발주 10 을 다 채우고 새 발주는 15 중 10 만 받는다.
    expect(summary(rows)).toEqual([[orderNoOf(older[0]), 1, '10'], [orderNoOf(newer[0]), 1, '10']]);
    const key = [finalized.inbound_lot_no, relayDateTime(finalized.finalized_at as Date, TZ)];
    expect(rows.map((row) => [row.values.POP_INF_KEY, row.values.RCPT_DT])).toEqual([key, key]);
  });

  it('#265 불량창고 입고 · 취소된 입고 · 자재 입고가 아닌 입고는 수량에서 빠지고, 일반 창고로 받은 특채 LOT 은 들어간다', async () => {
    const order = await makeOrder(ids.s5, '2026-10-01', [50]);
    const passed = await passedLot(ids.s5, 5, 10);
    const [normal, rejected, conceded, redone, product] = receiptLots(passed);
    await receive([normal]);
    await receive([rejected], 'defect');
    await leftDefectWarehouse(rejected.lotId);
    await concede(conceded.lotId);
    await receive([conceded]);
    const undone = await receive([redone]);
    await requestCancel(undone.goodsReceipt.goodsReceiptId);
    await cancels.cancel('GOODS_RECEIPT', BigInt(undone.goodsReceipt.goodsReceiptId), await receiptVersion(undone.goodsReceipt.goodsReceiptId), Number(ids.user));
    await receive([redone]);
    await receive([product], 'normal', 'PRODUCT');
    await finalize(passed.inboundLotId);

    // 일반 창고 10 + 특채 10 + 다시 받은 10 — 불합격이었다가 살아난 자재도 산 자재다(사용자 결정 2026-12-25).
    expect(summary(await build('INBOUND_LOT', BigInt(passed.inboundLotId)))).toEqual([[orderNoOf(order[0]), 1, '30']]);
  });

  it('#265 빠진 묶음 적재 — 묶음 없이 최종 마감된 입하 LOT 만 적재하고(최종 마감 전은 건너뛴다) 다시 불러도 늘지 않는다', async () => {
    const outbox = app.get(OutboxService);
    await makeOrder(ids.s6, '2026-10-01', [20]);
    const before = await passedLot(ids.s6, 1, 10);
    await receive(receiptLots(before));
    const finalized = await finalize(before.inboundLotId);
    // 최종 마감이 묶음을 적재하기 전에 마감한 입하 LOT 처럼 만든다.
    await prisma.integration_message.delete({ where: { message_key: `IF-GR-SEND:${finalized.inbound_lot_no}` } });
    const waiting = await passedLot(ids.s7, 1, 10);
    await receive(receiptLots(waiting));

    expect(await enqueueMissingInboundLotReceipts(prisma, outbox)).toBeGreaterThanOrEqual(1);
    const queued = await messageOf(finalized.inbound_lot_no);
    expect([queued?.target_type_code, String(queued?.target_id), queued?.status_code]).toEqual(['INBOUND_LOT', String(finalized.inbound_lot_id), 'PENDING']);
    expect(await prisma.integration_message.count({ where: { target_type_code: 'INBOUND_LOT', target_id: BigInt(waiting.inboundLotId) } })).toBe(0);

    const count = await outboxCount();
    expect(await enqueueMissingInboundLotReceipts(prisma, outbox)).toBe(0);
    expect(await outboxCount()).toBe(count);
  });

  // ── 도우미 ─────────────────────────────────────────────────────

  async function passedLot(supplier: bigint, lotCount: number, lotQty: number): Promise<{ inboundLotId: number; inboundLineId: bigint; lots: IssuedMaterialLot[] }> {
    const { inboundLot } = await issueAndReceive(fx, { plantId: Number(ids.plant), supplierId: Number(supplier), itemId: Number(ids.item), lotQty, lotCount });
    const lots = await passInboundLotIqc(fx, inboundLot.inboundLotId);
    const row = await prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(inboundLot.inboundLotId) } });
    return { inboundLotId: inboundLot.inboundLotId, inboundLineId: row.inbound_receipt_line_id, lots };
  }

  function receive(lots: ReceiptLot[], into: 'normal' | 'defect' = 'normal', receiptTypeCode = 'MATERIAL') {
    const [warehouse, location] = into === 'normal' ? [ids.warehouse, ids.location] : [ids.defectWarehouse, ids.defectLocation];
    return receipts.create({
      receiptTypeCode, plantId: Number(ids.plant), warehouseId: Number(warehouse), receiptDatetime: `${DAY}T07:00:00.000Z`, businessDate: DAY,
      lines: lots.map((lot) => ({
        inboundReceiptLineId: Number(lot.inboundLineId), itemId: Number(ids.item), lotId: Number(lot.lotId), receiptQty: lot.qty, uomId: Number(ids.ea),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE', destinationLocationId: Number(location),
      })),
    }, Number(ids.user), (work) => prisma.$transaction(work));
  }

  function receiptLots(passed: { inboundLineId: bigint; lots: IssuedMaterialLot[] }): ReceiptLot[] {
    return passed.lots.map((lot) => ({ lotId: BigInt(lot.lotId), inboundLineId: passed.inboundLineId, qty: lot.lotQty }));
  }

  const lotPath = (inboundLotId: number): string => `/api/logistics/inbound-lots/${String(inboundLotId)}`;
  async function versionOf(inboundLotId: number): Promise<number> {
    return (await prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(inboundLotId) } })).version_no;
  }

  /** W-01-16 배정 전체 교체 — 적은 순서대로 배정 행이 선다. */
  async function replaceAllocations(inboundLotId: number, allocations: [bigint, number][]): Promise<void> {
    await request(app.getHttpServer()).put(`${lotPath(inboundLotId)}/po-allocations`).set('Cookie', cookie).send({
      versionNo: await versionOf(inboundLotId), allocations: allocations.map(([line, qty]) => ({ purchaseOrderLineId: Number(line), qty })),
    }).expect(200);
  }

  /** 최종 마감(`:finalize`) — P/O 없음은 확인하고 넘긴다. 마감한 입하 LOT 행을 돌려준다. */
  async function finalize(inboundLotId: number) {
    await request(app.getHttpServer()).post(`${lotPath(inboundLotId)}:finalize`).set('Cookie', cookie).set('Idempotency-Key', idempotencyKey(fx))
      .send({ versionNo: await versionOf(inboundLotId), acknowledgeUnallocated: true }).expect(200);
    return prisma.inbound_lot.findUniqueOrThrow({ where: { inbound_lot_id: BigInt(inboundLotId) } });
  }

  /** 특채가 적용된 LOT — 부적합·결재 요청·특채(APPROVED)를 그대로 세운다(선례 `erp-send-goods-receipt.e2e-spec.ts`). */
  /** 불량창고로 받은 LOT 이 반품·폐기로 다 나갔다 — 불량창고에 재고가 남으면 최종 마감이 막힌다. 실제 흐름은 `iqc-fail-*` e2e 가 돈다. */
  async function leftDefectWarehouse(lotId: bigint): Promise<void> {
    await prisma.inventory_balance.updateMany({ where: { lot_id: lotId }, data: { on_hand_qty: 0 } });
  }

  async function concede(lotId: bigint): Promise<void> {
    seq += 1;
    const at = new Date();
    const nonconformance = await prisma.nonconformance.create({
      data: { nonconformance_no: `${PREFIX}-NC${String(seq)}`, item_id: ids.item, severity_code: 'MAJOR', description: 'IQC 불합격', status_code: 'CLOSED', opened_at: at },
    });
    const approval = await prisma.approval_request.create({
      data: { approval_request_no: `${PREFIX}-AR${String(seq)}`, approval_type_code: 'CONCESSION', target_type_code: 'NONCONFORMANCE',
        target_id: nonconformance.nonconformance_id, requested_by: ids.user, requested_at: at, status_code: 'APPROVED', reason: '특채' },
    });
    await prisma.concession.create({
      data: { concession_no: `${PREFIX}-CN${String(seq)}`, nonconformance_id: nonconformance.nonconformance_id, lot_id: lotId, approved_qty: 10, uom_id: ids.ea,
        valid_from: new Date('2026-10-01T00:00:00.000Z'), approval_request_id: approval.approval_request_id, status_code: 'APPROVED' },
    });
  }

  /** 입고 취소 요청이 올라간 상태 — 결재선 없이 실행 경로를 보려고 상태만 세운다(승인 요청 0건이면 실행이 받는다). */
  async function requestCancel(goodsReceiptId: number): Promise<void> {
    await prisma.goods_receipt.update({ where: { goods_receipt_id: BigInt(goodsReceiptId) }, data: { status_code: 'CANCEL_REQUESTED' } });
  }

  async function receiptVersion(goodsReceiptId: number): Promise<number> {
    return (await prisma.goods_receipt.findUniqueOrThrow({ where: { goods_receipt_id: BigInt(goodsReceiptId) } })).version_no;
  }

  async function finalizableOf(inboundLotId: number): Promise<boolean> {
    const response = await request(app.getHttpServer()).get(`/api/logistics/inbound-lots/${String(inboundLotId)}`).set('Cookie', cookie).expect(200);
    return (response.body as { finalizable: boolean }).finalizable;
  }

  function messageOf(suffix: string) {
    return prisma.integration_message.findUnique({ where: { message_key: `IF-GR-SEND:${suffix}` } });
  }

  function outboxCount(): Promise<number> {
    return prisma.integration_message.count({ where: { interface_code: 'IF-GR-SEND' } });
  }

  function build(targetTypeCode: string, targetId: bigint): Promise<RowDraft[]> {
    return goodsReceiptBuilder(prisma).build({ id: 1n, interfaceCode: 'IF-GR-SEND', targetTypeCode, targetId, payload: {} });
  }

  function summary(rows: RowDraft[]): [unknown, unknown, unknown][] {
    return rows.map((row) => [row.values.PO_NO, row.values.PO_SEQ_NO, row.values.GR_QTY]);
  }

  const orderNos = new Map<bigint, string>();
  function orderNoOf(lineId: bigint): string {
    return orderNos.get(lineId) as string;
  }

  /** ERP 발주(라인 줄마다 발주량) — `received` 는 첫 라인에 이미 오른 받은 양(이전 데이터 배정 몫). */
  async function makeOrder(supplier: bigint, orderDate: string, ordered: number[], received = 0): Promise<bigint[]> {
    seq += 1;
    const erpNo = `${PREFIX}-ERP-${String(seq)}`;
    const order = await prisma.purchase_order.create({
      data: {
        purchase_order_no: `${PREFIX}-PO-${String(seq)}`, erp_purchase_order_no: erpNo, supplier_id: supplier, business_unit_id: ids.unit,
        plant_id: ids.plant, order_date: new Date(`${orderDate}T00:00:00.000Z`), status_code: 'CONFIRMED', erp_purchase_group_code: 'P01', erp_io_type_code: 'DGR',
      },
    });
    const lineIds: bigint[] = [];
    for (const [index, qty] of ordered.entries()) {
      const line = await prisma.purchase_order_line.create({
        data: { purchase_order_id: order.purchase_order_id, line_no: index + 1, item_id: ids.item, uom_id: ids.ea, ordered_qty: qty,
          received_qty: index === 0 ? received : 0, erp_storage_location_code: 'S240' },
      });
      orderNos.set(line.purchase_order_line_id, erpNo);
      lineIds.push(line.purchase_order_line_id);
    }
    return lineIds;
  }

  /** 이전 데이터 줄·LOT — 줄 = LOT 1(정상), 입하 LOT PER_RECEIPT·RECEIVED, 배정은 주어진 대로. */
  async function makeLegacyLot(supplier: bigint, qty: number, shares: { orderLine: bigint; qty: number }[]): Promise<ReceiptLot> {
    seq += 1;
    const header = await prisma.inbound_receipt.create({
      data: { inbound_receipt_no: `${PREFIX}-IR-${String(seq)}`, supplier_id: supplier, plant_id: ids.plant, receipt_datetime: new Date(), status_code: 'REGISTERED' },
    });
    const line = await prisma.inbound_receipt_line.create({
      data: { inbound_receipt_id: header.inbound_receipt_id, line_no: 1, item_id: ids.item, received_qty: qty, uom_id: ids.ea,
        supplier_lot_missing: false, supplier_lot_label_attached: true, inspection_required: false, status_code: 'REGISTERED' },
    });
    for (const share of shares) {
      await prisma.inbound_receipt_po_allocation.create({
        data: { inbound_receipt_line_id: line.inbound_receipt_line_id, purchase_order_line_id: share.orderLine, allocated_qty: share.qty },
      });
    }
    const inboundLot = await prisma.inbound_lot.create({
      data: { inbound_lot_no: `IL-MIG-${String(line.inbound_receipt_line_id)}`, plant_id: ids.plant, item_id: ids.item, supplier_id: supplier, uom_id: ids.ea,
        status_code: 'RECEIVED', receiving_date: new Date(`${DAY}T00:00:00.000Z`), received_closed_at: new Date(),
        erp_send_mode_code: 'PER_RECEIPT', inbound_receipt_line_id: line.inbound_receipt_line_id },
    });
    const lot = await prisma.lot.create({
      data: { lot_no: `${PREFIX}-LG-${String(seq)}`, item_id: ids.item, lot_type_code: 'MATERIAL', plant_id: ids.plant, initial_qty: qty, uom_id: ids.ea,
        source_type_code: 'INBOUND_RECEIPT_LINE', source_id: line.inbound_receipt_line_id, status_code: 'NORMAL', inbound_lot_id: inboundLot.inbound_lot_id },
    });
    return { lotId: lot.lot_id, inboundLineId: line.inbound_receipt_line_id, qty };
  }

  async function terminalToken(type: 'POP' | 'MOBILE'): Promise<string> {
    terminalSeq += 1;
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-T${String(terminalSeq)}`, plant_id: ids.plant, terminal_type_code: type, status_code: 'RUNNING' },
    });
    return jwt.sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(ids.plant),
    });
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: 'ERP제외법인', country_code: 'VN', timezone_code: TZ },
    });
    ids.unit = (await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: 'ERP제외사업부' },
    })).business_unit_id;
    ids.plant = (await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_id: ids.unit, plant_code: `${PREFIX}-P`, plant_name: 'ERP제외공장', timezone_code: TZ },
    })).plant_id;
    ids.ea = (await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    ids.item = (await prisma.item.create({
      data: { item_code: `${PREFIX}-A`, item_name: 'ERP제외자재', item_type_code: 'RAW_MATERIAL', base_uom_id: ids.ea, lot_controlled: true, inspection_required: true },
    })).item_id;
    // 검사 필요 품목은 품목 전용 IQC 기준이 있어야 검사가 선다(#366·4e0ff033) — 없으면 마감이 생략(SKIPPED)을 남긴다.
    await createItemInspectionPlan(prisma, ids.item, `${PREFIX}-IQC-A`);
    for (let index = 1; index <= 7; index += 1) {
      ids[`s${String(index)}`] = (await prisma.partner.create({
        data: { partner_code: `${PREFIX}-S${String(index)}`, partner_name: `${PREFIX} 공급사 ${String(index)}`, erp_partner_code: `S000${String(index)}` },
      })).partner_id;
    }
    await prisma.worker.create({
      data: { worker_no: WORKER_NO, worker_name: 'ERP제외작업자', business_unit_id: ids.unit, plant_id: ids.plant, status_code: 'EMPLOYED' },
    });
    ids.warehouse = (await prisma.warehouse.create({
      data: { plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: `${PREFIX}-WH`, warehouse_name: 'ERP제외창고',
        warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION' },
    })).warehouse_id;
    ids.location = (await prisma.location.create({ data: { warehouse_id: ids.warehouse, location_code: `${PREFIX}-L1`, location_name: 'ERP제외위치' } })).location_id;
    ids.defectWarehouse = (await prisma.warehouse.create({
      data: { plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: `${PREFIX}-NG`, warehouse_name: 'ERP제외불량창고',
        warehouse_type_code: 'MATERIAL', management_level_code: 'LOCATION', is_defect: true },
    })).warehouse_id;
    ids.defectLocation = (await prisma.location.create({ data: { warehouse_id: ids.defectWarehouse, location_code: `${PREFIX}-L2`, location_name: 'ERP제외불량위치' } })).location_id;
  }

  async function makeUser(suffix: string, permissions: string[]): Promise<string> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${suffix}`, user_name: `ERP제외 ${suffix}`, status_code: 'EMPLOYED' } });
    ids.user ??= user.app_user_id;
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_${suffix}`, role_name: `ERP제외 ${suffix}` } });
    await prisma.role_permission.createMany({ data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    return `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
  }

  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const items = `SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    const inboundLots = `SELECT inbound_lot_id FROM trace.inbound_lot WHERE plant_id IN (${plants})`;
    const receipts = `SELECT inbound_receipt_id FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`;
    const lines = `SELECT inbound_receipt_line_id FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts})`;
    const requests = `SELECT inspection_request_id FROM quality.inspection_request WHERE item_id IN (${items})`;
    const results = `SELECT inspection_result_id FROM quality.inspection_result WHERE inspection_request_id IN (${requests})`;
    const goodsReceipts = `SELECT goods_receipt_id FROM logistics.goods_receipt WHERE plant_id IN (${plants})`;
    const allocationKeys = `SELECT 'IF-GR-SEND:ALLOC:' || inbound_receipt_po_allocation_id FROM logistics.inbound_receipt_po_allocation WHERE inbound_receipt_line_id IN (${lines})`;
    const receiptKeys = `SELECT 'IF-GR-SEND:' || inbound_lot_no FROM trace.inbound_lot WHERE plant_id IN (${plants})
      UNION ALL SELECT 'IF-GR-SEND:' || goods_receipt_no FROM logistics.goods_receipt WHERE plant_id IN (${plants})
      UNION ALL SELECT 'IF-GR-SEND:CANCEL:' || goods_receipt_no FROM logistics.goods_receipt WHERE plant_id IN (${plants})`;
    const events = `SELECT notification_event_id FROM app.notification_event
      WHERE (aggregate_type_code = 'INBOUND_RECEIPT' AND aggregate_id IN (${receipts}))
         OR (aggregate_type_code = 'INSPECTION_REQUEST' AND aggregate_id IN (${requests}))
         OR (aggregate_type_code = 'GOODS_RECEIPT' AND aggregate_id IN (${goodsReceipts}))`;
    const users = `SELECT app_user_id FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`;
    const roles = `SELECT role_id FROM app.role WHERE role_code LIKE '${PREFIX}%'`;
    const keyList = [...keys].map((key) => `'${key}'`).join(',');
    // 적재한 메시지는 지운다 — 남기면 이 DB 에서 보내기를 켤 때 실제로 나간다.
    await prisma.$executeRawUnsafe(`DELETE FROM integration.erp_outbound_row WHERE integration_message_id IN (
      SELECT integration_message_id FROM integration.integration_message WHERE message_key IN (${receiptKeys}) OR message_key IN (${allocationKeys}))`);
    await prisma.$executeRawUnsafe(`DELETE FROM integration.integration_message WHERE message_key IN (${receiptKeys}) OR message_key IN (${allocationKeys})`);
    await prisma.$executeRawUnsafe('TRUNCATE inventory.inventory_transaction_line, inventory.inventory_transaction CASCADE');
    for (const sql of [
      `DELETE FROM app.zalo_delivery WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.notification WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.notification_event WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.document_cancellation WHERE document_id IN (${goodsReceipts}) AND document_type_code = 'GOODS_RECEIPT'`,
      `DELETE FROM quality.concession WHERE concession_no LIKE '${PREFIX}%'`,
      `DELETE FROM app.approval_request WHERE approval_request_no LIKE '${PREFIX}%'`,
      `DELETE FROM quality.nonconformance WHERE nonconformance_no LIKE '${PREFIX}%'`,
      `DELETE FROM inventory.inventory_balance WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.putaway_task WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_receipt_line WHERE lot_id IN (${lots})`,
      `DELETE FROM logistics.goods_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM quality.inspection_request_event WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.lot_four_m_change WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.item_inspection_level_history WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_result_lot WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.inspection_result WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.inspection_request WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_plan_version WHERE inspection_plan_id IN (SELECT inspection_plan_id FROM quality.inspection_plan WHERE item_id IN (${items}))`,
      `DELETE FROM quality.inspection_plan WHERE item_id IN (${items})`,
      `DELETE FROM trace.inbound_lot_event WHERE inbound_lot_id IN (${inboundLots})`,
      `DELETE FROM trace.lot_lifecycle_history WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_status_event WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_hold WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_external_identifier WHERE lot_id IN (${lots})`,
      `UPDATE logistics.inbound_receipt_line SET lot_id = NULL WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.inbound_lot WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.inbound_receipt_po_allocation WHERE inbound_receipt_line_id IN (${lines})`,
      `DELETE FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts})`,
      `DELETE FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.purchase_order_line WHERE purchase_order_id IN (SELECT purchase_order_id FROM logistics.purchase_order WHERE plant_id IN (${plants}))`,
      `DELETE FROM logistics.purchase_order WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.material_lot_batch WHERE plant_id IN (${plants})`,
      `DELETE FROM mdm.location WHERE location_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.warehouse WHERE warehouse_code LIKE '${PREFIX}%'`,
      `DELETE FROM audit.audit_event WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%')`,
      `DELETE FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`,
      ...(keyList === '' ? [] : [`DELETE FROM app.idempotency_record WHERE idempotency_key IN (${keyList})`]),
      `DELETE FROM app.idempotency_record WHERE app_user_id IN (${users})`,
      `DELETE FROM app.user_role WHERE app_user_id IN (${users})`,
      `DELETE FROM app.role_permission WHERE role_id IN (${roles})`,
      `DELETE FROM app.role WHERE role_code LIKE '${PREFIX}%'`,
      `DELETE FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
  }
});
