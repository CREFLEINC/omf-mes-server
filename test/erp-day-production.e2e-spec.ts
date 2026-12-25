/**
 * ERP 하루 묶음 — W/O 의 생산입고와 자재 소모(사용자 결정 2026-12-25). 같은 ERP W/O 의 W/O 여럿이 같은 날 마감되면 한 줄로 모인다.
 * 품목 X(1공정 · BOM 자재 A 개당 1)의 W/O 를 실제로 최종 마감한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { finalConsumptionKey } from '../src/core/inventory-posting';
import { IF_WO_CLOSE, MES_LINK_SUFFIX, OutboxService, outboxMessageKey } from '../src/core/outbox';
import { DayCollector } from '../src/integration/erp/day/day-collector';
import { DAY_DOCUMENT_TARGET } from '../src/integration/erp/day/day-document';
import { OTHER_ISSUE, PROD_RSLT } from '../src/integration/erp/rcv-tables';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { productionReceiptBuilder } from '../src/integration/erp/send/production-receipt.send';
import { InternalOrderLinkService } from '../src/planning/production-order/internal-order-link.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { failedDayBundle } from './support/failed-day-bundle';
import { FinalCloseFixture } from './support/final-close-fixture';

const PREFIX = 'EDP25';
const ERP_ORDER = `${PREFIX}-ERP-X`;
const ERP = { erp_order_no: ERP_ORDER, erp_operation_no: '010' };
const time = (text: string) => new Date(`1970-01-01T${text}:00.000Z`);
const AT = (hour: number) => `2026-11-30T0${hour}:00:00.000Z`;

describe('ERP 하루 묶음 — W/O 생산입고 · 자재 소모 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let night: bigint;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, PREFIX);
    await fx.setup();
    await prisma.production_order.updateMany({ where: { production_order_no: `${PREFIX}-PO-X` }, data: ERP });
    const shift = { plant_id: fx.wip.ids.plant, shift_code: 'N' };
    night = ((await prisma.shift.findFirst({ where: shift })) ?? await prisma.shift.create({
      data: { ...shift, shift_name: '야간', start_time: time('20:00'), end_time: time('08:00'), crosses_midnight: true },
    })).shift_id;
  }, 120_000);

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

  /** 100 을 만들고 최종 마감한 W/O — 자재 A 는 `issued` 만 출고해 쓰고 나머지는 재고 미확인으로 채운다. 송신은 `madeAt` 에 생긴 것으로 옮긴다. */
  async function finalized(issued: number, madeAt: string, shiftId?: bigint): Promise<bigint> {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    if (shiftId !== undefined) await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { planned_shift_id: shiftId } });
    const lot = await fx.issuedLot(workOrderId, issued, AT(1));
    await fx.consume(workOrderId, lot, issued, AT(2)).expect(201);
    await fx.result(workOrderId, slots[0].lot_id, 100, AT(3)).expect(201);
    if (issued < 100) {
      const bag = await fx.materialLot('A');
      await fx.stock(bag.lotId, 1);
      await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
        .send({ kind: 'FILL', lotId: Number(bag.lotId), qty: 100 - issued, stockUnconfirmed: true }).expect(201);
    }
    expect((await fx.close(workOrderId)).status).toBe(200);
    expect((await fx.finalize(workOrderId)).status).toBe(200);
    await prisma.integration_message.updateMany({
      where: { target_type_code: 'WORK_ORDER', target_id: workOrderId }, data: { created_at: new Date(`${madeAt}+07:00`), available_at: new Date(`${madeAt}+07:00`) },
    });
    return workOrderId;
  }

  const collect = (at: string) =>
    new DayCollector(prisma, app.get(OutboxService), [productionReceiptBuilder(prisma), otherIssueBuilder(prisma)]).collect(new Date(`${at}+07:00`), async () => undefined);
  const documents = async (sendDate: string) => (await prisma.erp_day_document.findMany({
    where: { plant_id: fx.wip.ids.plant, send_date: new Date(sendDate) }, include: { erp_day_document_line: true }, orderBy: { erp_day_document_id: 'asc' },
  })).map((row) => ({ table: row.relay_table_name, values: row.document_values as Record<string, unknown>, qtys: row.erp_day_document_line.map((line) => [line.item_code, line.qty.toNumber()]) }));

  const statusOf = async (key: string) => (await prisma.integration_message.findUnique({ where: { message_key: key } }))?.status_code ?? null;
  const receiptKey = async (workOrderId: bigint) =>
    outboxMessageKey(IF_WO_CLOSE, (await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId } })).work_order_no);

  it('⭐ 같은 ERP W/O 의 W/O 셋이 같은 날 100 씩 만들면 생산입고는 300 한 줄이고, 소모보다 먼저 보낸다', async () => {
    const made = [
      await finalized(100, '2026-10-13T07:00:00', night), await finalized(60, '2026-10-12T21:00:00', night), await finalized(100, '2026-10-12T09:00:00'),
    ];
    await collect('2026-10-14T12:00:00');

    const { work_order_no: first } = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: made[0] } });
    const [receipt, consumed, filled, ...rest] = await documents('2026-10-12');
    expect(rest).toEqual([]);
    expect(receipt.table).toBe(PROD_RSLT.name);
    // 주야가 섞이면 주간으로 적는다.
    expect(receipt.values).toMatchObject({ PRODT_ORDER_NO: ERP_ORDER, OPR_NO: '010', REPORT_DT: '2026-10-12', REPORT_TYPE: 'G', SHIFT_CD: 'D', REMARK: `${first} +2` });
    expect(receipt.qtys).toEqual([[`${PREFIX}-X`, 100], [`${PREFIX}-X`, 100], [`${PREFIX}-X`, 100]]);
    // 자재는 창고 · 수불유형마다 한 장이다 — 마감 채움(I03)은 소모(I01)와 따로다.
    expect([consumed, filled].map(({ values, qtys }) => [values.SL_CD, values.ERP_MOV_TYPE, values.PRODT_ORDER_NO, values.ISSUE_DT, qtys])).toEqual([
      [`${PREFIX}-G`, 'I01', ERP_ORDER, '2026-10-12 00:00:00', [[`${PREFIX}-A`, 100], [`${PREFIX}-A`, 60], [`${PREFIX}-A`, 100]]],
      [`${PREFIX}-G`, 'I03', ERP_ORDER, '2026-10-12 00:00:00', [[`${PREFIX}-A`, 40]]],
    ]);
  });

  describe('MES 가 만든 오더를 ERP W/O 에 이을 때', () => {
    let orderId: bigint;
    let actor: number;
    const links = () => app.get(InternalOrderLinkService, { strict: false });
    const internal = () => prisma.production_order.update({
      where: { production_order_id: orderId }, data: { is_mes_internal: true, erp_order_no: null, erp_operation_no: null, erp_linked_at: null, status_code: 'CONFIRMED' },
    });

    beforeAll(async () => {
      orderId = (await prisma.production_order.findFirstOrThrow({ where: { production_order_no: `${PREFIX}-PO-X` } })).production_order_id;
      actor = Number((await prisma.app_user.create({
        data: { login_id: `${PREFIX}-${randomUUID()}`, user_name: PREFIX, user_data_scope: { create: { plant_id: fx.wip.ids.plant } } },
      })).app_user_id);
    });

    /** ERP 가 보낸 빈 W/O 를 만들어 잇는다. */
    async function connect(): Promise<string> {
      const order = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: orderId } });
      const no = `${PREFIX}-${randomUUID().slice(0, 8)}`;
      await prisma.production_order.create({
        data: {
          production_order_no: no, erp_order_no: no, erp_operation_no: '010', business_unit_id: order.business_unit_id, plant_id: order.plant_id, item_id: order.item_id,
          uom_id: order.uom_id, order_qty: 1_000_000, status_code: 'CONFIRMED',
        },
      });
      await links().connect(Number(orderId), { erpOrderNo: no } as never, actor);
      return no;
    }

    it('⭐ 하루가 닫히기 전에 이어도 연결 전 실적은 사람이 보내기로 골라야 나가고, 나가면 마감한 날짜로 간다', async () => {
      await internal();
      const chosen = await finalized(100, '2026-10-15T09:00:00');
      const left = await finalized(100, '2026-10-15T10:00:00');
      const erpOrderNo = await connect();
      await links().queueReceipts(Number(orderId), [Number(chosen)], actor);
      await collect('2026-10-17T12:00:00');

      expect((await documents('2026-10-15')).map(({ table, values, qtys }) => [table, values.PRODT_ORDER_NO, qtys])).toEqual([
        [PROD_RSLT.name, erpOrderNo, [[`${PREFIX}-X`, 100]]], [OTHER_ISSUE.name, erpOrderNo, expect.arrayContaining([[`${PREFIX}-A`, 100]])],
      ]);
      expect([await statusOf(await receiptKey(left)), await statusOf(finalConsumptionKey(left))]).toEqual(['DONE', 'DONE']);

      const shown = async () => (await links().review(Number(orderId), actor)).receipts.find((row) => row.workOrderId === Number(chosen));
      expect(await shown()).toMatchObject({ status: 'QUEUED', error: null });
      const source = await prisma.integration_message.findUniqueOrThrow({ where: { message_key: `${await receiptKey(chosen)}${MES_LINK_SUFFIX}` } });
      const removeBundle = await failedDayBundle(prisma, source.integration_message_id, 'W/O 가 닫혔다');
      const refused = await shown();
      await removeBundle();
      expect(refused).toMatchObject({ status: 'FAILED', error: 'W/O 가 닫혔다' });
    });

    it('⭐ 묶어 보낸 소모는 다시 보내지 않는다', async () => {
      await prisma.production_order.update({ where: { production_order_id: orderId }, data: { ...ERP, is_mes_internal: false, erp_linked_at: null } });
      const workOrderId = await finalized(100, '2026-10-19T09:00:00');
      await collect('2026-10-21T12:00:00');
      // 묶음이 다 나가 낱개도 끝났다.
      await prisma.integration_message.updateMany({ where: { target_type_code: 'WORK_ORDER', target_id: workOrderId }, data: { status_code: 'DONE' } });
      await prisma.production_order.update({ where: { production_order_id: orderId }, data: { is_mes_internal: true, erp_linked_at: new Date() } });

      await links().queueReceipts(Number(orderId), [Number(workOrderId)], actor);

      expect(await statusOf(finalConsumptionKey(workOrderId) + MES_LINK_SUFFIX)).toBeNull();
    });

    it('이은 ERP W/O 가 취소됐으면 연결 뒤의 생산입고는 실패로 두지 않고 기다린다', async () => {
      await prisma.production_order.update({ where: { production_order_id: orderId }, data: { ...ERP, is_mes_internal: true, erp_linked_at: new Date('2026-10-01'), status_code: 'CONFIRMED' } });
      const workOrderId = await finalized(100, '2026-10-22T09:00:00');
      await prisma.production_order.update({ where: { production_order_id: orderId }, data: { status_code: 'CANCELLED' } });
      await collect('2026-10-24T12:00:00');
      expect(await statusOf(await receiptKey(workOrderId))).toBe('PENDING');

      await prisma.production_order.update({ where: { production_order_id: orderId }, data: { status_code: 'CONFIRMED' } });
      await collect('2026-10-24T12:00:10');
      expect((await documents('2026-10-22')).filter(({ table }) => table === PROD_RSLT.name).map(({ qtys }) => qtys)).toEqual([[[`${PREFIX}-X`, 100]]]);
    });
  });
});
