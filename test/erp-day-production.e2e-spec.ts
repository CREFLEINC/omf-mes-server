/**
 * ERP 하루 묶음 — W/O 자재 소모(사용자 결정 2026-12-25). 같은 ERP W/O 의 W/O 여럿이 같은 날 최종 마감되면 자재마다 한 줄로 간다.
 * 품목 X(1공정 · BOM 자재 A 개당 1)의 W/O 를 실제로 최종 마감한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { finalConsumptionKey } from '../src/core/inventory-posting';
import { MES_LINK_SUFFIX, OutboxService } from '../src/core/outbox';
import { DayCollector } from '../src/integration/erp/day/day-collector';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { InternalOrderLinkService } from '../src/planning/production-order/internal-order-link.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const PREFIX = 'EDP25';
const ERP_ORDER = `${PREFIX}-ERP-X`;
const AT = (hour: number) => `2026-11-30T0${hour}:00:00.000Z`;

describe('ERP 하루 묶음 — W/O 자재 소모 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, PREFIX);
    await fx.setup();
    await prisma.production_order.updateMany({ where: { production_order_no: `${PREFIX}-PO-X` }, data: { erp_order_no: ERP_ORDER } });
  }, 120_000);

  afterAll(() => app.close());

  /** 100 을 만들고 최종 마감한 W/O — 자재 A 는 `issued` 만 출고해 쓰고 나머지는 재고 미확인으로 채운다. 송신은 `madeAt` 에 생긴 것으로 옮긴다. */
  async function finalized(issued: number, madeAt: string): Promise<bigint> {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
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
    new DayCollector(prisma, app.get(OutboxService), [otherIssueBuilder(prisma)]).collect(new Date(`${at}+07:00`), async () => undefined);
  const documents = async (sendDate: string) => (await prisma.erp_day_document.findMany({
    where: { plant_id: fx.wip.ids.plant, send_date: new Date(sendDate) }, include: { erp_day_document_line: true }, orderBy: { erp_day_document_id: 'asc' },
  })).map((row) => ({ values: row.document_values as Record<string, unknown>, qtys: row.erp_day_document_line.map((line) => [line.item_code, line.qty.toNumber()]) }));

  it('⭐ 같은 ERP W/O 의 W/O 둘이 같은 날 쓴 자재는 한 장에 모이고, 마감 채움은 수불유형이 달라 따로 한 장이다', async () => {
    await finalized(100, '2026-10-12T09:00:00');
    await finalized(60, '2026-10-12T10:00:00');
    await collect('2026-10-14T12:00:00');

    const made = await documents('2026-10-12');
    expect(made.map(({ values, qtys }) => [values.SL_CD, values.ERP_MOV_TYPE, values.PRODT_ORDER_NO, values.ISSUE_DT, qtys])).toEqual([
      [`${PREFIX}-G`, 'I01', ERP_ORDER, '2026-10-12 00:00:00', [[`${PREFIX}-A`, 100], [`${PREFIX}-A`, 60]]],
      [`${PREFIX}-G`, 'I03', ERP_ORDER, '2026-10-12 00:00:00', [[`${PREFIX}-A`, 40]]],
    ]);
  });

  it('⭐ 묶어 보낸 소모는 MES 가 만든 오더를 ERP W/O 에 연결할 때 다시 보내지 않는다', async () => {
    const workOrderId = await finalized(100, '2026-10-15T09:00:00');
    await collect('2026-10-17T12:00:00');
    const { production_order_id: orderId } = await prisma.production_plan.findFirstOrThrow({ where: { work_order: { some: { work_order_id: workOrderId } } } });
    // 묶음이 다 나가 낱개도 끝났다.
    await prisma.integration_message.updateMany({ where: { target_type_code: 'WORK_ORDER', target_id: workOrderId }, data: { status_code: 'DONE' } });
    await prisma.production_order.update({ where: { production_order_id: orderId }, data: { is_mes_internal: true, erp_linked_at: new Date() } });
    const user = await prisma.app_user.create({
      data: { login_id: `${PREFIX}-${randomUUID()}`, user_name: PREFIX, user_data_scope: { create: { plant_id: fx.wip.ids.plant } } },
    });

    await app.get(InternalOrderLinkService, { strict: false }).queueReceipts(Number(orderId), [Number(workOrderId)], Number(user.app_user_id));

    expect(await prisma.integration_message.count({ where: { message_key: finalConsumptionKey(workOrderId) + MES_LINK_SUFFIX } })).toBe(0);
  });
});
