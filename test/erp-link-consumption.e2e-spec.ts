/**
 * 내부 오더를 나중에 ERP W/O 에 연결하고 연결 전 생산입고를 보내면 그 생산계획의 자재 소모도 함께 간다.
 * 연결 전 최종 마감 소모(I01)·채움(I03)은 보낼 ERP W/O 가 없어 행 없이 끝나 있다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { enqueueFinalConsumption, finalConsumptionKey } from '../src/core/inventory-posting';
import { IF_OTHER_ISSUE, IF_WO_CLOSE, MES_LINK_SUFFIX, OutboxService, outboxMessageKey } from '../src/core/outbox';
import { OutboundRows, RowDraft } from '../src/integration/erp/outbound-rows';
import { OTHER_ISSUE } from '../src/integration/erp/rcv-tables';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { InternalOrderLinkService } from '../src/planning/production-order/internal-order-link.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const PREFIX = 'ELC25';
const AT = (hour: number) => `2026-11-30T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('ERP W/O 연결 뒤 자재 소모 송신 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let actor: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, PREFIX);
    await fx.setup();
    const plant = fx.wip.ids.plant;
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${randomUUID()}`, user_name: PREFIX, user_data_scope: { create: { plant_id: plant } } } });
    actor = Number(user.app_user_id);
  }, 120_000);
  afterAll(async () => { await app.close(); });

  const orderOf = async (workOrderId: bigint) => (await prisma.production_plan.findFirstOrThrow({
    where: { work_order: { some: { work_order_id: workOrderId } } }, select: { production_order_id: true },
  })).production_order_id;
  /** 아직 ERP W/O 가 없는 내부 오더로 만든다. */
  const internal = async (workOrderId: bigint) => prisma.production_order.update({
    where: { production_order_id: await orderOf(workOrderId) }, data: { is_mes_internal: true, erp_order_no: null, erp_linked_at: null },
  });
  const link = async (workOrderId: bigint, erpOrderNo: string) => prisma.production_order.update({
    where: { production_order_id: await orderOf(workOrderId) }, data: { erp_order_no: erpOrderNo, erp_linked_at: new Date() },
  });
  const sendReceipts = async (workOrderId: bigint) =>
    app.get(InternalOrderLinkService, { strict: false }).queueReceipts(Number(await orderOf(workOrderId)), [Number(workOrderId)], actor);

  async function build(key: string): Promise<{ id: bigint; rows: RowDraft[] }> {
    const row = await prisma.integration_message.findUniqueOrThrow({ where: { message_key: key } });
    const rows = await otherIssueBuilder(prisma).build({
      id: row.integration_message_id, interfaceCode: row.interface_code, targetTypeCode: row.target_type_code, targetId: row.target_id, payload: row.payload,
    });
    return { id: row.integration_message_id, rows };
  }
  const shape = (rows: RowDraft[]) => rows.map((row) => [row.values.SL_CD, row.values.ITEM_CD, row.values.ISSUE_QTY, row.values.ERP_MOV_TYPE, row.values.PRODT_ORDER_NO]);
  /** 연결 전에 보내기가 지나갔다 — 보낼 ERP W/O 가 없어 행 없이 끝난다. */
  async function passedBeforeLink(key: string): Promise<void> {
    const { id, rows } = await build(key);
    expect(rows).toEqual([]);
    await done(id);
  }
  const done = (id: bigint) => prisma.integration_message.update({ where: { integration_message_id: id }, data: { status_code: 'DONE' } });
  const queued = (key: string) => prisma.integration_message.count({ where: { message_key: key } });
  const itemCode = async (itemId: bigint) => (await prisma.item.findUniqueOrThrow({ where: { item_id: itemId } })).item_code;

  it('연결 전에 최종 마감한 W/O 의 생산입고를 보내면 자재 소모도 한 번 보낸다', async () => {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    await internal(workOrderId);
    const lot = await fx.issuedLot(workOrderId, 100, AT(1));
    await fx.consume(workOrderId, lot, 100, AT(2)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(3)).expect(201);
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    const key = finalConsumptionKey(workOrderId);
    await passedBeforeLink(key);

    await link(workOrderId, `${PREFIX}-X`);
    await sendReceipts(workOrderId);
    await sendReceipts(workOrderId);

    expect(await queued(key + MES_LINK_SUFFIX)).toBe(1);
    expect(shape((await build(key + MES_LINK_SUFFIX)).rows)).toEqual([[`${PREFIX}-G`, await itemCode(lot.itemId), '100', 'I01', `${PREFIX}-X`]]);
  });

  it('같은 계획의 앞 공정 소모도 보내고, 이미 나간 소모와 아직 대기인 소모는 다시 넣지 않는다', async () => {
    const outbox = new OutboxService();
    const first = [await fx.released('abc1_10', 100, 1), await fx.released('abc1_10', 100, 1), await fx.released('abc1_10', 100, 1)];
    const last = await fx.released('abc1_30', 100, 1);
    await internal(last.workOrderId);
    for (const { workOrderId } of first) {
      await fx.issuedLot(workOrderId, 100, AT(1));
      await fx.markFinalized(workOrderId);
      await prisma.$transaction((tx) => enqueueFinalConsumption(tx, outbox, workOrderId));
    }
    const [unsent, sent, waiting] = first.map((row) => finalConsumptionKey(row.workOrderId));
    await passedBeforeLink(unsent);
    await passedBeforeLink(sent);
    const { integration_message_id: sentId } = await prisma.integration_message.findUniqueOrThrow({ where: { message_key: sent } });
    await new OutboundRows(prisma).reserve(sentId, [{ table: OTHER_ISSUE, values: {
      PLANT_CD: PREFIX, OTHRER_ISSUE_NO: `${PREFIX}-${sentId}`, ITEM_CD: `${PREFIX}-A`, LOT_NO: '', LOT_SUB_NO: 0,
    } }], () => 0);
    await prisma.work_order.update({ where: { work_order_id: last.workOrderId }, data: { status_code: 'CLOSED', closed_at: new Date() } });
    const { work_order_no: lastNo } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: last.workOrderId } });
    await outbox.enqueue(prisma, { interfaceCode: IF_WO_CLOSE, messageKey: outboxMessageKey(IF_WO_CLOSE, lastNo), targetTypeCode: 'WORK_ORDER', targetId: last.workOrderId, payload: {} });

    await link(last.workOrderId, `${PREFIX}-ABC`);
    await sendReceipts(last.workOrderId);

    expect(await Promise.all([unsent, sent, waiting].map((key) => queued(key + MES_LINK_SUFFIX)))).toEqual([1, 0, 0]);
  });

  it('연결 전 마감 채움도 보내고, 보낸 뒤 채움을 취소하면 취소 행이 간다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    await internal(workOrderId);
    await fx.issuedLot(workOrderId, 90, AT(1), 'B');
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    const bag = await fx.materialLot('B');
    await fx.stock(bag.lotId, 30);
    const path = `/api/production/work-orders/${workOrderId}/close-adjustments`;
    const filled = await fx.http().post(path).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FILL', lotId: Number(bag.lotId), qty: 6 }).expect(201);
    const { adjustmentId } = filled.body as { adjustmentId: number };
    const ledgers = () => prisma.inventory_transaction.findMany({
      where: { source_document_type_code: 'WORK_ORDER_CLOSE_ADJUSTMENT', source_document_id: BigInt(adjustmentId) }, orderBy: { inventory_transaction_id: 'asc' },
    });
    const key = outboxMessageKey(IF_OTHER_ISSUE, String((await ledgers())[0].inventory_transaction_id));
    await passedBeforeLink(key);
    expect((await fx.close(workOrderId)).status).toBe(200);

    await link(workOrderId, `${PREFIX}-Q`);
    await sendReceipts(workOrderId);
    const { id, rows } = await build(key + MES_LINK_SUFFIX);
    expect(shape(rows)).toEqual([[`${PREFIX}-G`, await itemCode(bag.itemId), '6', 'I03', `${PREFIX}-Q`]]);

    await new OutboundRows(prisma).reserve(id, rows, () => 0);
    await done(id);
    await fx.http().post(`${path}/${adjustmentId}:cancel`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).send().expect(200);
    const reversal = (await ledgers())[1];
    const cancelled = await build(outboxMessageKey(IF_OTHER_ISSUE, String(reversal.inventory_transaction_id)));
    expect(cancelled.rows.map((row) => row.cancels?.messageId)).toEqual([id]);
  });
});
