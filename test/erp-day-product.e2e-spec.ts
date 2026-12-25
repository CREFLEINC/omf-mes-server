/**
 * ERP 하루 묶음 — 만든 제품의 창고(사용자 결정 2026-12-25). ERP 는 생산입고를 ERP W/O 의 창고(O)에 넣고 재공창고를 모른다. 다른 창고(F)로
 * 제품 입고하면 O → F 이동을, 재공창고에서 빼면 O 에서 뺀 것을 그 W/O 의 생산입고 뒤에 보낸다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService } from '../src/core/inventory-posting';
import { OutboxService } from '../src/core/outbox';
import { DayCollector } from '../src/integration/erp/day/day-collector';
import { DAY_DOCUMENT_TARGET } from '../src/integration/erp/day/day-document';
import { MAT_MOVE, OTHER_ISSUE, PROD_RSLT } from '../src/integration/erp/rcv-tables';
import { matMoveBuilder } from '../src/integration/erp/send/mat-move.send';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { productionReceiptBuilder } from '../src/integration/erp/send/production-receipt.send';
import { InternalOrderLinkService } from '../src/planning/production-order/internal-order-link.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse } from './support/in-process-fixture';

const PREFIX = 'EDF5';
const PRODUCT = `${PREFIX}-X`;
const ORDER_WAREHOUSE = `${PREFIX}-O`;
const AT = (hour: number) => `2026-11-30T0${hour}:00:00.000Z`;

describe('ERP 하루 묶음 — 만든 제품의 창고 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let inProcess: InProcessPlace;
  let store: { warehouseId: bigint; locationId: bigint; code: string };
  let adjustmentId: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, PREFIX, ['W-01-10', 'P-02-06', 'W-01-06', 'W-01-13']);
    await fx.setup();
    inProcess = await ensureInProcessWarehouse(prisma, fx.wip);
    const location = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.wip.ids.location }, include: { warehouse: true } });
    store = { warehouseId: location.warehouse_id, locationId: location.location_id, code: location.warehouse.warehouse_code };
    if ((await prisma.warehouse.count({ where: { warehouse_code: ORDER_WAREHOUSE } })) === 0) {
      await prisma.warehouse.create({ data: {
        plant_id: fx.wip.ids.plant, business_unit_id: fx.wip.ids.unit, warehouse_code: ORDER_WAREHOUSE, warehouse_name: 'ERP W/O 의 창고',
        warehouse_type_code: 'PRODUCT', management_level_code: 'WAREHOUSE',
      } });
    }
    adjustmentId = (await prisma.inventory_adjustment.create({
      data: { inventory_adjustment_no: `${PREFIX}-${fx.run}`, reason_code: 'TRANSPORT_DAMAGE', status_code: 'POSTED' },
    })).inventory_adjustment_id;
  }, 120_000);

  beforeEach(() => order({ erp_order_no: `${PREFIX}-ERP-X`, erp_operation_no: '010', erp_storage_location_code: ORDER_WAREHOUSE }));

  afterAll(async () => {
    const plant = { plant_id: fx.wip.ids.plant };
    const ids = (await prisma.erp_day_document.findMany({ where: plant })).map((row) => row.erp_day_document_id);
    await prisma.integration_message.deleteMany({ where: { target_type_code: DAY_DOCUMENT_TARGET, target_id: { in: ids } } });
    // 낱개를 대기로 두면 같은 DB 로 다시 돌린 시험이 또 묶는다.
    await prisma.integration_message.updateMany({ where: { erp_day_document_line: { some: { erp_day_document: plant } } }, data: { status_code: 'DONE' } });
    await prisma.erp_day_document_line.deleteMany({ where: { erp_day_document: plant } });
    await prisma.erp_day_document.deleteMany({ where: plant });
    await app.close();
  });

  const order = async (data: Record<string, unknown>): Promise<void> => {
    await prisma.production_order.updateMany({ where: { production_order_no: `${PREFIX}-PO-X` }, data });
  };
  const madeAt = (target: string, id: bigint, at: string) => prisma.integration_message.updateMany({
    where: { target_type_code: target, target_id: id }, data: { created_at: new Date(`${at}+07:00`), available_at: new Date(`${at}+07:00`) },
  });

  /** 제품 100 을 만들어 완료 스캔까지 한 W/O — 제품은 재공창고에 있다. */
  async function made(): Promise<{ workOrderId: bigint; lotId: bigint }> {
    const { workOrderId, slots: [{ lot_id: lotId }] } = await fx.released('x_10', 100, 1);
    await fx.consume(workOrderId, await fx.issuedLot(workOrderId, 100, AT(1)), 100, AT(2)).expect(201);
    await fx.result(workOrderId, lotId, 100, AT(3)).expect(201);
    await fx.wip.complete(lotId, AT(4)).expect(200);
    return { workOrderId, lotId };
  }

  async function finalize(workOrderId: bigint, at: string): Promise<void> {
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    await madeAt('WORK_ORDER', workOrderId, at);
  }

  /** 창고 F 로 한 제품 입고. 송신은 `at` 에 생긴 것으로 옮긴다. */
  async function receive(lotId: bigint, qty: number, at: string): Promise<{ receiptId: bigint; ledgerId: bigint }> {
    const response = await fx.http().post('/api/logistics/goods-receipts').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      receiptTypeCode: 'PRODUCT', plantId: Number(fx.wip.ids.plant), warehouseId: Number(store.warehouseId), receiptDatetime: AT(5), businessDate: '2026-11-30',
      lines: [{
        itemId: Number(fx.wip.ids.itemX), lotId: Number(lotId), receiptQty: qty, uomId: Number(fx.uom), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE',
        destinationLocationId: Number(store.locationId),
      }],
    }).expect(201);
    const receiptId = BigInt(response.body.goodsReceipt.goodsReceiptId as number);
    const ledger = await ledgerOf(receiptId);
    await madeAt('INVENTORY_TRANSACTION', ledger, at);
    return { receiptId, ledgerId: ledger };
  }
  const ledgerOf = async (receiptId: bigint, reversal = false) => (await prisma.inventory_transaction.findFirstOrThrow({
    where: { source_document_type_code: 'GOODS_RECEIPT', source_document_id: receiptId, reversal_of_transaction_id: reversal ? { not: null } : null },
  })).inventory_transaction_id;

  /** 재공창고에서 파손으로 뺀다. */
  async function lose(lotId: bigint, qty: number, at: string): Promise<bigint> {
    const no = `${PREFIX}-${randomUUID().slice(0, 8)}`;
    const { inventoryTransactionId } = await prisma.$transaction((tx) => app.get(InventoryPostingService).post(tx, {
      businessDate: '2026-11-30', occurredAt: new Date(AT(5)), transactionTypeCode: 'INVENTORY_ADJUSTMENT', transactionNo: no, statusCode: 'POSTED',
      plantId: Number(fx.wip.ids.plant), sourceDocumentTypeCode: 'INVENTORY_ADJUSTMENT', sourceDocumentId: Number(adjustmentId), idempotencyKey: no,
      lines: [{
        itemId: Number(fx.wip.ids.itemX), lotId: Number(lotId), qty, uomId: Number(fx.uom), ownershipTypeCode: 'OWNED',
        from: { warehouseId: Number(inProcess.warehouseId), locationId: Number(inProcess.locationId), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
      }],
    }));
    await madeAt('INVENTORY_TRANSACTION', inventoryTransactionId, at);
    return inventoryTransactionId;
  }

  const collect = (at: string) =>
    new DayCollector(prisma, app.get(OutboxService), [productionReceiptBuilder(prisma), matMoveBuilder(prisma), otherIssueBuilder(prisma)])
      .collect(new Date(`${at}+07:00`), async () => undefined);
  /** 그날 묶음 가운데 제품이 든 것 — [표, 나간 창고, 받은 창고, 양]. */
  const products = async (sendDate: string) => (await prisma.erp_day_document.findMany({
    where: { plant_id: fx.wip.ids.plant, send_date: new Date(sendDate) }, include: { erp_day_document_line: { where: { item_code: PRODUCT } } }, orderBy: { erp_day_document_id: 'asc' },
  })).filter((row) => row.erp_day_document_line.length > 0).map((row) => {
    const values = row.document_values as Record<string, unknown>;
    return [row.relay_table_name, values.FROM_SL_CD ?? values.SL_CD, values.TO_SL_CD, row.erp_day_document_line.map((line) => line.qty.toNumber())];
  });
  const statusOf = async (ledgerId: bigint) =>
    (await prisma.integration_message.findFirst({ where: { target_type_code: 'INVENTORY_TRANSACTION', target_id: ledgerId } }))?.status_code ?? null;

  it('⭐ 최종 마감 전에 넣거나 뺀 제품은 기다렸다가, 생산입고가 나가는 날짜로 그 뒤에 이어 나간다', async () => {
    const { workOrderId, lotId } = await made();
    const received = await receive(lotId, 60, '2026-10-12T09:00:00');
    const lost = await lose(lotId, 10, '2026-10-12T10:00:00');
    await collect('2026-10-14T12:00:00');
    expect([await statusOf(received.ledgerId), await statusOf(lost)]).toEqual(['PENDING', 'PENDING']);

    await finalize(workOrderId, '2026-10-14T09:00:00');
    await collect('2026-10-16T12:00:00');

    expect(await products('2026-10-12')).toEqual([]);
    expect(await products('2026-10-14')).toEqual([
      [PROD_RSLT.name, undefined, undefined, [100]], [MAT_MOVE.name, ORDER_WAREHOUSE, store.code, [60]], [OTHER_ISSUE.name, ORDER_WAREHOUSE, undefined, [10]],
    ]);
  });

  it('⭐ 보낸 뒤 제품 입고를 취소하면 그 이동도 취소한다', async () => {
    const { workOrderId, lotId } = await made();
    const { receiptId } = await receive(lotId, 60, '2026-10-19T09:00:00');
    await finalize(workOrderId, '2026-10-19T10:00:00');
    await collect('2026-10-21T12:00:00');

    const { version_no } = await prisma.goods_receipt.update({ where: { goods_receipt_id: receiptId }, data: { status_code: 'CANCEL_REQUESTED' } });
    await fx.http().post(`/api/logistics/document-progress/GOODS_RECEIPT/${receiptId}:cancel`)
      .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('If-Match', String(version_no)).expect(200);
    await madeAt('INVENTORY_TRANSACTION', await ledgerOf(receiptId, true), '2026-10-21T09:00:00');
    await collect('2026-10-23T12:00:00');

    expect(await products('2026-10-19')).toEqual([
      [PROD_RSLT.name, undefined, undefined, [100]], [MAT_MOVE.name, ORDER_WAREHOUSE, store.code, [60]], [MAT_MOVE.name, ORDER_WAREHOUSE, store.code, [-60]],
    ]);
  });

  it('ERP W/O 의 창고로 넣은 제품 입고와 ERP 번호 없는 오더의 제품은 보내지 않는다', async () => {
    await order({ erp_storage_location_code: store.code });
    const same = await made();
    expect(await statusOf((await receive(same.lotId, 60, '2026-10-26T09:00:00')).ledgerId)).toBeNull();

    await order({ erp_order_no: null, erp_storage_location_code: ORDER_WAREHOUSE });
    const internal = await made();
    expect(await statusOf((await receive(internal.lotId, 60, '2026-10-26T09:00:00')).ledgerId)).toBeNull();
    const lost = await lose(internal.lotId, 10, '2026-10-26T10:00:00');
    await collect('2026-10-28T12:00:00');
    expect(await statusOf(lost)).toBe('DONE');
    expect(await products('2026-10-26')).toEqual([]);
  });

  it('⭐ MES 가 만든 오더를 ERP W/O 에 이으면 연결 전에 넣거나 뺀 제품도 그 생산입고 뒤에 나간다 — 고르지 않은 W/O 의 것은 보내지 않는다', async () => {
    await order({ is_mes_internal: true, erp_order_no: null, erp_operation_no: null, erp_storage_location_code: null, erp_linked_at: null, status_code: 'CONFIRMED' });
    const { production_order_id: orderId } = await prisma.production_order.findFirstOrThrow({ where: { production_order_no: `${PREFIX}-PO-X` } });
    const [chosen, left, open] = [await made(), await made(), await made()];
    const ledgers: bigint[] = [];
    for (const { lotId } of [chosen, left, open]) ledgers.push((await receive(lotId, 60, '2026-11-02T09:00:00')).ledgerId);
    await lose(chosen.lotId, 10, '2026-11-02T10:00:00');
    // 출하했다 돌아온 반품 입고 — 만든 제품이 처음 들어온 것이 아니다.
    const returned = await receive(open.lotId, 20, '2026-11-02T09:00:00');
    await prisma.goods_receipt.update({ where: { goods_receipt_id: returned.receiptId }, data: { receipt_type_code: 'RETURN' } });
    for (const { workOrderId } of [chosen, left]) await finalize(workOrderId, '2026-11-02T11:00:00');
    await collect('2026-11-04T12:00:00');
    expect(await products('2026-11-02')).toEqual([]);

    const no = `${PREFIX}-${randomUUID().slice(0, 8)}`;
    const { business_unit_id, plant_id, item_id, uom_id } = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: orderId } });
    await prisma.production_order.create({ data: {
      production_order_no: no, erp_order_no: no, erp_operation_no: '010', erp_storage_location_code: ORDER_WAREHOUSE, business_unit_id, plant_id, item_id, uom_id,
      order_qty: 1_000_000, status_code: 'CONFIRMED',
    } });
    const { app_user_id: actor } = await prisma.app_user.create({
      data: { login_id: `${PREFIX}-${randomUUID()}`, user_name: PREFIX, user_data_scope: { create: { plant_id } } },
    });
    const links = app.get(InternalOrderLinkService, { strict: false });
    await links.connect(Number(orderId), { erpOrderNo: no }, Number(actor));
    await links.queueReceipts(Number(orderId), [Number(chosen.workOrderId)], Number(actor));
    await finalize(open.workOrderId, '2026-11-05T09:00:00');
    for (const ledger of ledgers) await madeAt('INVENTORY_TRANSACTION', ledger, '2026-11-05T10:00:00');
    await collect('2026-11-07T12:00:00');

    expect(await products('2026-11-02')).toEqual([[PROD_RSLT.name, undefined, undefined, [100]], [OTHER_ISSUE.name, ORDER_WAREHOUSE, undefined, [10]]]);
    expect(await products('2026-11-05')).toEqual([[PROD_RSLT.name, undefined, undefined, [100]], [MAT_MOVE.name, ORDER_WAREHOUSE, store.code, [60, 60]]]);
    expect(await statusOf(returned.ledgerId)).toBeNull();
  });
});
