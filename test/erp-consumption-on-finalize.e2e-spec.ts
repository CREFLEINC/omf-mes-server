/**
 * ERP 자재 소모 송신을 W/O 최종 마감 때 실제 소모로(사용자 결정 2026-12-14) — W/O 피킹 출고는 출고 때 기타출고를 보내지 않고,
 * 최종 마감이 넣은 송신(대상 WORK_ORDER)을 바꾸개가 출고 + 받은 넘김 − 보낸 넘김 − 반납 입고로 바꾼다.
 * 출고 때 I01 이 이미 나간 W/O 는 끝까지 출고 때 보낸다.
 * 품목 X(1공정 · 투입 스캔 사용 · BOM 자재 A 개당 1) — 실적 P1 100 · P2 100 이면 기대 A 200 이다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { InventoryPostingService, finalConsumptionKey } from '../src/core/inventory-posting';
import { IF_MAT_MOVE, IF_OTHER_ISSUE, outboxMessageKey } from '../src/core/outbox';
import { OutboundMessage } from '../src/integration/erp/outbound-builder';
import { OutboundRows, RowDraft } from '../src/integration/erp/outbound-rows';
import { OTHER_ISSUE } from '../src/integration/erp/rcv-tables';
import { matMoveBuilder } from '../src/integration/erp/send/mat-move.send';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { relayDateTime } from '../src/integration/erp/send/relay-time';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';
import { ensureIssuedToWorkOrder } from './support/work-order-issue';

const PREFIX = 'ECF14';
const ERP_ORDER = `${PREFIX}-ERP-X`;
const AT = (hour: number, minute = 0) => `2026-11-30T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

describe('ERP 자재 소모 — W/O 최종 마감 때 실제 소모로 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let posting: InventoryPostingService;
  let itemA: string;
  let hLocation: bigint;
  let wipLocation: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    posting = app.get(InventoryPostingService);
    fx = new FinalCloseFixture(app, prisma, PREFIX);
    await fx.setup();
    // X 의 W/O 만 ERP W/O 가 있다 — Q 의 W/O 는 ERP W/O 없는 W/O 다.
    await prisma.production_order.updateMany({ where: { production_order_no: `${PREFIX}-PO-X` }, data: { erp_order_no: ERP_ORDER } });
    itemA = (await prisma.item.findUniqueOrThrow({ where: { item_id: fx.itemA } })).item_code;
    const g = await prisma.warehouse.findUniqueOrThrow({ where: { warehouse_id: fx.ids.g } });
    const h = (await prisma.warehouse.findFirst({ where: { warehouse_code: `${PREFIX}-H` } })) ?? (await prisma.warehouse.create({ data: {
      plant_id: g.plant_id, business_unit_id: g.business_unit_id, warehouse_code: `${PREFIX}-H`, warehouse_name: `${PREFIX} 생산창고 H`,
      warehouse_type_code: 'PRODUCTION', management_level_code: 'LOCATION',
    } }));
    hLocation = ((await prisma.location.findFirst({ where: { location_code: `${PREFIX}-H-S01` } })) ?? (await prisma.location.create({ data: {
      warehouse_id: h.warehouse_id, location_code: `${PREFIX}-H-S01`, location_name: `${PREFIX} 선반 H`, location_type_code: 'BIN',
    } }))).location_id;
    const wip = (await prisma.warehouse.findFirst({ where: { warehouse_code: `${PREFIX}-W` } })) ?? (await prisma.warehouse.create({ data: {
      plant_id: g.plant_id, business_unit_id: g.business_unit_id, warehouse_code: `${PREFIX}-W`, warehouse_name: `${PREFIX} 재공창고`,
      warehouse_type_code: 'IN_PROCESS', management_level_code: 'LOCATION',
    } }));
    wipLocation = ((await prisma.location.findFirst({ where: { location_code: `${PREFIX}-W-S01` } })) ?? (await prisma.location.create({ data: {
      warehouse_id: wip.warehouse_id, location_code: `${PREFIX}-W-S01`, location_name: `${PREFIX} 재공 선반`, location_type_code: 'BIN',
    } }))).location_id;
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const adjust = (workOrderId: bigint, body: Record<string, unknown>) =>
    fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send(body);

  async function message(key: string): Promise<OutboundMessage> {
    const row = await prisma.integration_message.findUniqueOrThrow({ where: { message_key: key } });
    return { id: row.integration_message_id, interfaceCode: row.interface_code, targetTypeCode: row.target_type_code, targetId: row.target_id, payload: row.payload };
  }
  const build = async (key: string) => otherIssueBuilder(prisma).build(await message(key));
  const shape = (rows: RowDraft[]) =>
    rows.map((row) => [row.values.OTHRER_ISSUE_NO, row.values.SL_CD, row.values.ITEM_CD, row.values.ISSUE_QTY, row.values.ERP_MOV_TYPE, row.values.PRODT_ORDER_NO]);
  const finalRows = (workOrderId: bigint) => build(finalConsumptionKey(workOrderId));
  const moveRows = async (workOrderId: bigint) => matMoveBuilder(prisma).build(await message(finalConsumptionKey(workOrderId, IF_MAT_MOVE)));
  const moveShape = (rows: RowDraft[]) => rows.map((row) => [row.values.FROM_SL_CD, row.values.TO_SL_CD, row.values.ITEM_CD, row.values.MOVE_QTY, row.values.ERP_MOV_TYPE]);
  /** 반납 입고 — 도착 위치를 고른다(생산창고 위치만 받는다 · 품목 지정 위치가 아니면 확인을 붙인다). */
  const returnLines = (occurredAt: string, lines: [bigint, number, bigint][]) =>
    fx.http().post('/api/production/material-returns').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send({
      businessDate: occurredAt.slice(0, 10), occurredAt,
      lines: lines.map(([lotId, qty, locationId]) => ({ lotId: Number(lotId), returnQty: qty, destinationLocationId: Number(locationId), confirmUndesignated: true })),
    });
  const returnTo = (lotId: bigint, qty: number, locationId: bigint, occurredAt: string) => returnLines(occurredAt, [[lotId, qty, locationId]]);

  /** W/O 피킹 출고를 원장까지 전기한다(G 선반) — 전기가 출고 기타출고 송신을 넣는다. 원장 id 를 돌려준다. */
  async function issueWithLedger(workOrderId: bigint, qty: number, at: string) {
    const lot = await fx.materialLot('A', qty);
    await fx.stock(lot.lotId, qty);
    const lineId = await fx.issue(lot.lotId, qty, workOrderId, at);
    const line = await prisma.goods_issue_line.findUniqueOrThrow({ where: { goods_issue_line_id: lineId } });
    const posted = await prisma.$transaction((tx) => posting.post(tx, {
      businessDate: at.slice(0, 10), occurredAt: new Date(at), transactionTypeCode: 'GOODS_ISSUE', transactionNo: `${PREFIX}-${fx.run}-GI${lineId}`,
      statusCode: 'POSTED', plantId: Number(fx.wip.ids.plant), sourceDocumentTypeCode: 'GOODS_ISSUE', sourceDocumentId: Number(line.goods_issue_id),
      idempotencyKey: `${PREFIX}-${fx.run}-GI${lineId}`,
      lines: [{
        itemId: Number(lot.itemId), lotId: Number(lot.lotId), qty, uomId: Number(fx.uom), ownershipTypeCode: 'OWNED',
        from: { warehouseId: Number(fx.ids.g), locationId: Number(fx.ids.gLocation), qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE' },
      }],
    }));
    const ledgerLine = await prisma.inventory_transaction_line.findFirstOrThrow({ where: { inventory_transaction_id: posted.inventoryTransactionId } });
    await prisma.goods_issue_line.update({ where: { goods_issue_line_id: lineId }, data: { inventory_transaction_line_id: ledgerLine.inventory_transaction_line_id } });
    return { lot, key: outboxMessageKey(IF_OTHER_ISSUE, String(posted.inventoryTransactionId)) };
  }

  /** 배포 전 실행기가 그 출고를 보냈다 — 중계 행을 적었다. */
  async function markSent(key: string): Promise<void> {
    const queued = await message(key);
    await new OutboundRows(prisma).reserve(queued.id, [{ table: OTHER_ISSUE, values: {
      PLANT_CD: 'PL11', OTHRER_ISSUE_NO: `MI${queued.id}-1`, ITEM_CD: itemA, MOVE_TYPE: '', SL_CD: `${PREFIX}-G`, LOT_NO: '', LOT_SUB_NO: 0,
      ISSUE_DT: '2026-11-30 07:10:00', ISSUE_QTY: '100', PRODT_ORDER_NO: ERP_ORDER, COST_CD: null, REMARK: 'before deploy', ERP_MOV_TYPE: 'I01',
    } }], () => 0);
  }

  /** 실적 P1·P2 각 100 — 기대 A 200. */
  async function produced(workOrderId: bigint, slots: { lot_id: bigint }[]) {
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 100, AT(3)).expect(201);
  }

  it('새 W/O 는 출고 때 기타출고가 없고, 최종 마감 때 출고 230 − 반납 30 = 200 을 I01 한 행으로 보낸다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const issued = await issueWithLedger(workOrderId, 230, AT(0, 10));
    await fx.consume(workOrderId, issued.lot, 200, AT(1)).expect(201);
    await produced(workOrderId, slots);
    await fx.returnLot(issued.lot.lotId, 30, AT(4)).expect(201);

    expect(await build(issued.key)).toEqual([]);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    const queued = await message(finalConsumptionKey(workOrderId));
    expect(queued).toMatchObject({ interfaceCode: IF_OTHER_ISSUE, targetTypeCode: 'WORK_ORDER', targetId: workOrderId });
    const head = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    const finalClose = await prisma.work_order_final_close.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    expect((await finalRows(workOrderId)).map((row) => row.values)).toEqual([{
      PLANT_CD: `${PREFIX}-PL`, OTHRER_ISSUE_NO: `MW${workOrderId}-1`, ITEM_CD: itemA, MOVE_TYPE: '', SL_CD: `${PREFIX}-G`, LOT_NO: '', LOT_SUB_NO: 0,
      ISSUE_DT: relayDateTime(finalClose.finalized_at, 'Asia/Ho_Chi_Minh'), ISSUE_QTY: '200', PRODT_ORDER_NO: ERP_ORDER,
      COST_CD: null, REMARK: head.work_order_no, ERP_MOV_TYPE: 'I01',
    }]);
    // 나간 창고(G)로 반납했으니 재고이동은 없다.
    expect(await moveRows(workOrderId)).toEqual([]);
  });

  it('현장 반납 30 을 창고가 받기 전에는 최종 마감이 막히고 송신도 없다 — 받은 뒤 최종 마감하면 230 이 아니라 200 을 보낸다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const issued = await issueWithLedger(workOrderId, 230, AT(0, 10));
    await fx.consume(workOrderId, issued.lot, 200, AT(1)).expect(201);
    await produced(workOrderId, slots);
    await adjust(workOrderId, { kind: 'FIELD_RETURN', lotId: Number(issued.lot.lotId), qty: 30 }).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(409);
    expect(await prisma.integration_message.count({ where: { message_key: finalConsumptionKey(workOrderId) } })).toBe(0);
    await fx.returnLot(issued.lot.lotId, 30, AT(4)).expect(201);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    expect(shape(await finalRows(workOrderId))).toEqual([[`MW${workOrderId}-1`, `${PREFIX}-G`, itemA, '200', 'I01', ERP_ORDER]]);
  });

  it('LOT 이 나간 창고(H)가 아닌 생산창고(G)로 반납한 20 은 최종 마감 때 재고이동 H → G(T01)로 보내고(같은 반납의 H 10 은 없음), I01 은 H 에서 200', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const [first, second] = [await fx.materialLot('A'), await fx.materialLot('A')];
    await ensureIssuedToWorkOrder(prisma, { workOrderId, lotId: first.lotId, qty: 200, at: AT(0, 10), locationId: hLocation, prefix: `${PREFIX}-ISS` });
    await ensureIssuedToWorkOrder(prisma, { workOrderId, lotId: second.lotId, qty: 30, at: AT(0, 20), locationId: hLocation, prefix: `${PREFIX}-ISS` });
    await fx.consume(workOrderId, first, 190, AT(1)).expect(201);
    await fx.consume(workOrderId, second, 10, AT(1, 10)).expect(201);
    await produced(workOrderId, slots);
    // 한 반납에 도착 위치가 둘이다 — 반납 머리 창고는 첫 줄(G)이다.
    await returnLines(AT(4), [[second.lotId, 20, fx.ids.gLocation], [first.lotId, 10, hLocation]]).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    expect(shape(await finalRows(workOrderId)).map((row) => row.slice(1, 4))).toEqual([[`${PREFIX}-H`, itemA, '200']]);
    const finalClose = await prisma.work_order_final_close.findUniqueOrThrow({ where: { work_order_id: workOrderId } });
    expect((await moveRows(workOrderId)).map((row) => row.values)).toEqual([{
      PLANT_CD: `${PREFIX}-PL`, MAT_MOVE_NO: `MW${workOrderId}-1`, ITEM_CD: itemA, MOVE_TYPE: '1', FROM_SL_CD: `${PREFIX}-H`, TO_PLANT_CD: `${PREFIX}-PL`,
      TO_SL_CD: `${PREFIX}-G`, MOVE_DT: relayDateTime(finalClose.finalized_at, 'Asia/Ho_Chi_Minh'), LOT_NO: '', LOT_SUB_NO: 0, TO_ITEM_CD: '',
      MOVE_QTY: '20', ERP_MOV_TYPE: 'T01',
    }]);
  });

  it('넘김 — 보낸 W/O 는 넘긴 20 을 빼고, 받은 W/O 는 넘길 때까지 그 LOT 이 나간 창고(H)로 20 을 더한다', async () => {
    const a = await fx.released('x_10', 100, 2);
    const aLot = await fx.materialLot('A');
    await ensureIssuedToWorkOrder(prisma, { workOrderId: a.workOrderId, lotId: aLot.lotId, qty: 220, at: AT(0, 10), locationId: hLocation, prefix: `${PREFIX}-ISS` });
    await fx.consume(a.workOrderId, aLot, 220, AT(1)).expect(201);
    await produced(a.workOrderId, a.slots);
    expect((await fx.close(a.workOrderId)).status).toBe(200);
    const b = await fx.released('x_10', 100, 2);
    const bLot = await fx.issuedLot(b.workOrderId, 180, AT(0, 20));
    await fx.consume(b.workOrderId, bLot, 180, AT(1, 10)).expect(201);
    await produced(b.workOrderId, b.slots);

    await adjust(a.workOrderId, { kind: 'TRANSFER', lotId: Number(aLot.lotId), qty: 20, toWorkOrderId: Number(b.workOrderId) }).expect(201);
    await adjust(b.workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(aLot.lotId), reason: '넘겨받아 투입' }).expect(201);
    expect((await fx.finalize(a.workOrderId)).status).toBe(200);
    expect((await fx.close(b.workOrderId)).status).toBe(200);
    expect((await fx.finalize(b.workOrderId)).status).toBe(200);
    // 넘긴 뒤 같은 LOT 이 다른 창고(G)에서 다른 W/O 로 나가도 받은 20 은 넘길 때까지 나간 창고(H)다.
    const later = await fx.released('x_10', 100, 2);
    await fx.issue(aLot.lotId, 10, later.workOrderId, new Date(Date.now() + 86_400_000).toISOString());

    expect(shape(await finalRows(a.workOrderId))).toEqual([[`MW${a.workOrderId}-1`, `${PREFIX}-H`, itemA, '200', 'I01', ERP_ORDER]]);
    // 반납이 없으면 재고이동 송신은 넣지 않는다.
    expect(await prisma.integration_message.findUnique({ where: { message_key: finalConsumptionKey(a.workOrderId, IF_MAT_MOVE) } })).toBeNull();
    expect(shape(await finalRows(b.workOrderId))).toEqual([
      [`MW${b.workOrderId}-1`, `${PREFIX}-G`, itemA, '180', 'I01', ERP_ORDER],
      [`MW${b.workOrderId}-2`, `${PREFIX}-H`, itemA, '20', 'I01', ERP_ORDER],
    ]);
  });

  it('반납 뒤 같은 LOT 을 다른 창고에서 다시 출고받으면 창고마다 센다 — H 180 · G 다시 출고 50 − 반납 30 = 20', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.materialLot('A');
    await ensureIssuedToWorkOrder(prisma, { workOrderId, lotId: lot.lotId, qty: 180, at: AT(0, 10), locationId: hLocation, prefix: `${PREFIX}-ISS` });
    await fx.returnLot(lot.lotId, 30, AT(0, 20)).expect(201);
    await fx.issue(lot.lotId, 50, workOrderId, AT(0, 30));
    await fx.consume(workOrderId, lot, 200, AT(1)).expect(201);
    await produced(workOrderId, slots);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    expect(shape(await finalRows(workOrderId)).map((row) => row.slice(1, 4)).sort()).toEqual([[`${PREFIX}-G`, itemA, '20'], [`${PREFIX}-H`, itemA, '180']]);
  });

  it('다른 창고로 반납한 뒤 더 적게 다시 출고받으면 반납을 창고마다 나눠 빼 쓴 만큼만 보낸다 — H 220 → G 로 220 반납 → G 에서 200', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const lot = await fx.materialLot('A');
    await ensureIssuedToWorkOrder(prisma, { workOrderId, lotId: lot.lotId, qty: 220, at: AT(0, 10), locationId: hLocation, prefix: `${PREFIX}-ISS` });
    await returnTo(lot.lotId, 220, fx.ids.gLocation, AT(0, 20)).expect(201);
    await fx.issue(lot.lotId, 200, workOrderId, AT(0, 30));
    await fx.consume(workOrderId, lot, 200, AT(1)).expect(201);
    await produced(workOrderId, slots);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    // 창고마다 (소모 + 재고이동)이 실물과 같다 — H 는 220 이 나갔고, G 는 220 이 들어와 200 이 나갔다.
    expect(shape(await finalRows(workOrderId)).map((row) => row.slice(1, 4))).toEqual([[`${PREFIX}-H`, itemA, '200']]);
    expect(moveShape(await moveRows(workOrderId))).toEqual([[`${PREFIX}-H`, `${PREFIX}-G`, itemA, '20', 'T01']]);
  });

  /** 앞 W/O 가 H 에서 받은 자재를 모두 넘기고, 받은 W/O 가 그것으로 최종 마감한다. */
  async function handedOver(issuedAt: string) {
    const [from, to] = [await fx.released('x_10', 100, 2), await fx.released('x_10', 100, 2)];
    const lot = await fx.materialLot('A');
    await ensureIssuedToWorkOrder(prisma, { workOrderId: from.workOrderId, lotId: lot.lotId, qty: 200, at: issuedAt, locationId: hLocation, prefix: `${PREFIX}-ISS` });
    await adjust(from.workOrderId, { kind: 'TRANSFER', lotId: Number(lot.lotId), qty: 200, toWorkOrderId: Number(to.workOrderId) }).expect(201);
    await produced(to.workOrderId, to.slots);
    await adjust(to.workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(lot.lotId), reason: '넘겨받아 투입' }).expect(201);
    expect((await fx.close(to.workOrderId)).status).toBe(200);
    expect((await fx.finalize(to.workOrderId)).status).toBe(200);
    return { lotId: lot.lotId, receiver: to.workOrderId };
  }

  it('출고한 단말의 시계가 빨라 출고 시각이 넘김보다 늦어도 넘겨받은 자재를 보낸다', async () => {
    const { receiver } = await handedOver(new Date(Date.now() + 10 * 60_000).toISOString());

    expect(shape(await finalRows(receiver)).map((row) => row.slice(1, 4))).toEqual([[`${PREFIX}-H`, itemA, '200']]);
  });

  it('넘겨받은 자재 LOT 의 나간 창고를 찾지 못하면 보낼 행 없이 끝내지 않고 실패로 남긴다', async () => {
    const { lotId, receiver } = await handedOver(AT(0, 10));
    const line = await prisma.goods_issue_line.findFirstOrThrow({ where: { lot_id: lotId } });
    await prisma.goods_issue.update({ where: { goods_issue_id: line.goods_issue_id }, data: { status_code: 'CANCELLED', cancelled_at: new Date() } });

    await expect(finalRows(receiver)).rejects.toThrow('나간 창고를 찾지 못했다');
  });

  it('재공창고에서 나간 출고는 넣지 않는다 — G 150 만 보내고, 그 LOT 의 반납도 재고이동이 없다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const fromG = await fx.issuedLot(workOrderId, 150, AT(0, 10));
    const fromWip = await fx.materialLot('A');
    await ensureIssuedToWorkOrder(prisma, { workOrderId, lotId: fromWip.lotId, qty: 50, at: AT(0, 20), locationId: wipLocation, prefix: `${PREFIX}-ISS` });
    await fx.consume(workOrderId, fromG, 150, AT(1)).expect(201);
    await fx.consume(workOrderId, fromWip, 50, AT(1, 10)).expect(201);
    await produced(workOrderId, slots);
    // 재공창고에서 나간 LOT 은 G 로 반납해도 재고이동이 없다(모자람 10 은 허용량 안).
    await returnTo(fromWip.lotId, 10, fx.ids.gLocation, AT(4)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    expect(shape(await finalRows(workOrderId)).map((row) => row.slice(1, 4))).toEqual([[`${PREFIX}-G`, itemA, '150']]);
    expect(await moveRows(workOrderId)).toEqual([]);
  });

  it('다 반납해 소모가 0 이면 최종 마감 송신은 보낼 행 없이 끝난다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 2);
    const lot = await fx.issuedLot(workOrderId, 50, AT(0, 10));
    await fx.returnLot(lot.lotId, 50, AT(4)).expect(201);
    expect((await fx.close(workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    expect(await finalRows(workOrderId)).toEqual([]);
  });

  describe('재고 미확인으로 채운 양(사용자 결정 2026-12-25)', () => {
    /** 기대 200 가운데 `issuedQty` 만 출고해 쓴 W/O. */
    async function short(issuedQty: number, before?: (workOrderId: bigint) => Promise<void>) {
      const { workOrderId, slots } = await fx.released('x_10', 100, 2);
      await before?.(workOrderId);
      const lot = await fx.issuedLot(workOrderId, issuedQty, AT(0, 10));
      await fx.consume(workOrderId, lot, issuedQty, AT(1)).expect(201);
      await produced(workOrderId, slots);
      return workOrderId;
    }
    const fill = async (workOrderId: bigint, qty: number, stocks: [number, bigint][]) => {
      const lot = await fx.materialLot('A');
      for (const [onHand, locationId] of stocks) await fx.stock(lot.lotId, onHand, locationId);
      const { body } = await adjust(workOrderId, { kind: 'FILL', lotId: Number(lot.lotId), qty, stockUnconfirmed: true }).expect(201);
      expect(body.stockPosted).toBe(false);
      return body.adjustmentId as number;
    };
    async function finalized(workOrderId: bigint) {
      expect((await fx.close(workOrderId)).status).toBe(200);
      expect((await fx.finalize(workOrderId)).status).toBe(200);
    }

    it('소모와 함께 I03 으로 보낸다 — LOT 이 있던 생산창고(H)에서. 취소한 채움 · 재공창고 LOT · 재고를 뺀 채움(원장이 따로 보낸다)은 넣지 않는다', async () => {
      const workOrderId = await short(140);
      const cancelled = await fill(workOrderId, 25, [[1, hLocation]]);
      await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments/${cancelled}:cancel`)
        .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send().expect(200);
      // 일반 창고에 더 나중에 들어왔어도 생산창고가 먼저다 — 재고를 빼는 채움과 같은 순서다.
      await fill(workOrderId, 40, [[2, hLocation], [3, fx.wip.ids.location]]);
      await fill(workOrderId, 15, [[1, wipLocation]]);
      const stocked = await fx.materialLot('A');
      await fx.stock(stocked.lotId, 30);
      await adjust(workOrderId, { kind: 'FILL', lotId: Number(stocked.lotId), qty: 5 }).expect(201);
      await finalized(workOrderId);

      expect(shape(await finalRows(workOrderId))).toEqual([
        [`MW${workOrderId}-1`, `${PREFIX}-G`, itemA, '140', 'I01', ERP_ORDER],
        [`MW${workOrderId}-2`, `${PREFIX}-H`, itemA, '40', 'I03', ERP_ORDER],
      ]);
    });

    it('출고 때 I01 을 이미 보낸 W/O 도 채운 양은 최종 마감 때 보낸다', async () => {
      const workOrderId = await short(60, async (id) => {
        const first = await issueWithLedger(id, 100, AT(0, 5));
        await markSent(first.key);
        await fx.consume(id, first.lot, 100, AT(0, 50)).expect(201);
      });
      await fill(workOrderId, 40, [[1, hLocation]]);
      await finalized(workOrderId);

      expect(shape(await finalRows(workOrderId)).map((row) => row.slice(1, 5))).toEqual([[`${PREFIX}-H`, itemA, '40', 'I03']]);
    });

    it('재고가 있던 적 없는 자재 LOT 이면 뺄 창고를 몰라 실패로 남긴다', async () => {
      const workOrderId = await short(160);
      await fill(workOrderId, 40, []);
      await finalized(workOrderId);

      await expect(finalRows(workOrderId)).rejects.toThrow('창고를 찾지 못했다');
    });
  });

  it('출고 때 I01 이 이미 나간 W/O(배포 전 출고)는 다음 출고도 출고 때 I01 을 보내고, 최종 마감 때는 기타출고·재고이동 모두 보내지 않는다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 2);
    const first = await issueWithLedger(workOrderId, 100, AT(0, 10));
    await markSent(first.key);
    const second = await issueWithLedger(workOrderId, 100, AT(0, 20));
    await fx.consume(workOrderId, first.lot, 100, AT(1)).expect(201);
    await fx.consume(workOrderId, second.lot, 100, AT(1, 10)).expect(201);
    await produced(workOrderId, slots);
    // 다른 창고(H)로 반납해도 옛 방식 W/O 는 재고이동을 보내지 않는다(모자람 20 은 허용량 안이라 최종 마감은 된다).
    await returnTo(second.lot.lotId, 20, hLocation, AT(4)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    expect(shape(await build(second.key)).map((row) => row.slice(1))).toEqual([[`${PREFIX}-G`, itemA, '100', 'I01', ERP_ORDER]]);
    expect(await finalRows(workOrderId)).toEqual([]);
    expect(await moveRows(workOrderId)).toEqual([]);
  });

  it('지금 방식 W/O 와의 넘김은 보낸 쪽 방식을 따른다 — 지금 방식 W/O 에서 받은 20 은 더하지 않고, 지금 방식 W/O 로 넘긴 20 은 빼지 않는다', async () => {
    const old = await fx.released('x_10', 100, 2);
    const first = await issueWithLedger(old.workOrderId, 100, AT(0, 10));
    await markSent(first.key);
    const second = await issueWithLedger(old.workOrderId, 100, AT(0, 20));
    const receiver = await fx.released('x_10', 100, 2);
    const receiverLot = await fx.issuedLot(receiver.workOrderId, 180, AT(0, 30));
    const sender = await fx.released('x_10', 100, 2);
    const senderLot = await fx.issuedLot(sender.workOrderId, 220, AT(0, 40));
    await adjust(old.workOrderId, { kind: 'TRANSFER', lotId: Number(second.lot.lotId), qty: 20, toWorkOrderId: Number(receiver.workOrderId) }).expect(201);
    await adjust(sender.workOrderId, { kind: 'TRANSFER', lotId: Number(senderLot.lotId), qty: 20, toWorkOrderId: Number(old.workOrderId) }).expect(201);
    for (const [wo, lots] of [[old, [[first.lot, 100], [second.lot, 80]]], [receiver, [[receiverLot, 180]]], [sender, [[senderLot, 200]]]] as const) {
      for (const [index, [lot, qty]] of lots.entries()) await fx.consume(wo.workOrderId, lot, qty, AT(1, index)).expect(201);
      await produced(wo.workOrderId, wo.slots);
    }
    await adjust(old.workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(senderLot.lotId), reason: '넘겨받아 투입' }).expect(201);
    await adjust(receiver.workOrderId, { kind: 'INPUT_CONFIRM', lotId: Number(second.lot.lotId), reason: '넘겨받아 투입' }).expect(201);
    for (const wo of [old, receiver, sender]) {
      expect((await fx.close(wo.workOrderId)).status).toBe(200);
      expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    }

    expect(shape(await finalRows(receiver.workOrderId)).map((row) => row.slice(1, 4))).toEqual([[`${PREFIX}-G`, itemA, '180']]);
    expect(shape(await finalRows(sender.workOrderId)).map((row) => row.slice(1, 4))).toEqual([[`${PREFIX}-G`, itemA, '220']]);
    expect(await finalRows(old.workOrderId)).toEqual([]);
  });

  it('ERP W/O 가 없는 W/O 는 기타출고를 보내지 않지만, 다른 창고(H)로 반납한 1 은 실물이 옮겨졌으니 재고이동 G → H 로 보낸다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 5, 2);
    const lot = await fx.issuedLot(workOrderId, 10, AT(0, 10), 'B');
    await fx.result(workOrderId, slots[0].lot_id, 5, AT(2)).expect(201);
    await fx.result(workOrderId, slots[1].lot_id, 5, AT(3)).expect(201);
    await returnTo(lot.lotId, 1, hLocation, AT(4)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);

    expect(await finalRows(workOrderId)).toEqual([]);
    const itemB = (await prisma.item.findUniqueOrThrow({ where: { item_id: fx.ids.itemB } })).item_code;
    expect(moveShape(await moveRows(workOrderId))).toEqual([[`${PREFIX}-G`, `${PREFIX}-H`, itemB, '1', 'T01']]);
  });
});
