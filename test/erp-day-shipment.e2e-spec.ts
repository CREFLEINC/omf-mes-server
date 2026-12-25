/** ERP 하루 묶음 — 출하는 합치지 않고 그날 묶음이 모두 나간 뒤 맨 끝에 보낸다(사용자 결정 2026-12-25). 로컬 DB + 가짜 중계 DB. */
import * as mssql from 'mssql';

import { PostingEndpoint } from '../src/core/inventory-posting';
import { IF_SHIPMENT_PGI, outboxMessageKey } from '../src/core/outbox';
import { DayCollector } from '../src/integration/erp/day/day-collector';
import { ErpSendRunner } from '../src/integration/erp/erp-send.runner';
import { goodsIssueBuilder } from '../src/integration/erp/send/goods-issue.send';
import { otherIssueBuilder } from '../src/integration/erp/send/other-issue.send';
import { assertNotSentWithin } from '../src/logistics/shipment/shipment-cancel-unsent';
import { ErpDayFixture } from './support/erp-day-fixture';

describe('ERP 하루 묶음 — 출하 (e2e)', () => {
  const fx = new ErpDayFixture();
  const { prisma, relay } = fx;
  let runner: ErpSendRunner;
  let night: bigint;
  let store: PostingEndpoint;
  let other: PostingEndpoint;
  let item: bigint;
  let customer: bigint;
  const shipments: bigint[] = [];
  /** 이 회차에 ERP 로 나간 것 — 기타출고 수량 또는 출하번호 끝자리. */
  const sentAt = async (at: string) => {
    const before = relay.sent.length;
    await runner.tick(new Date(`${at}+07:00`));
    return relay.sent.slice(before).map(({ values }) => values.ISSUE_QTY ?? String(values.DN_REQ_NO).slice(fx.run.length));
  };

  beforeAll(async () => {
    await fx.setup();
    night = await fx.plant('A', '08:00');
    store = await fx.warehouse(night, 'W1', 'PRODUCT');
    // 야간조가 없어 자정에 닫는다.
    other = await fx.warehouse(await fx.plant('B'), 'W2', 'PRODUCT');
    item = await fx.item('X', [store]);
    customer = (await prisma.partner.create({ data: { partner_code: `${fx.run}C`, partner_name: '고객', erp_partner_code: 'C0001' } })).partner_id;
    runner = fx.runner([otherIssueBuilder(prisma)], [goodsIssueBuilder(prisma)]);
  });

  afterEach(() => {
    relay.down = undefined;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    const message = { target_type_code: 'SHIPMENT', target_id: { in: shipments } };
    await prisma.erp_outbound_row.deleteMany({ where: { integration_message: message } });
    await prisma.integration_message.deleteMany({ where: message });
    await fx.cleanup();
  });

  /** `at` 에 창고 `from` 에서 확정한 출하. */
  async function ship(no: string, at: string, from: PostingEndpoint = store): Promise<bigint> {
    const { base_uom_id: uomId } = await prisma.item.findUniqueOrThrow({ where: { item_id: item } });
    const common = { customer_id: customer, ship_to_partner_id: customer, status_code: 'CONFIRMED' };
    const order = await prisma.sales_order.create({
      data: {
        ...common, sales_order_no: `${fx.run}SO${no}`, erp_sales_order_no: `${fx.run}SO${no}`, erp_movement_type_code: 'I31', order_date: new Date('2026-11-01'),
        sales_order_line: { create: { line_no: 1, item_id: item, ordered_qty: 5, uom_id: uomId, erp_storage_location_code: 'S210' } },
      },
      include: { sales_order_line: true },
    });
    const request = await prisma.shipment_request.create({
      data: {
        ...common, shipment_request_no: `${fx.run}SR${no}`, requested_ship_date: new Date('2026-11-01'), sales_order_id: order.sales_order_id,
        shipment_request_line: { create: { line_no: 1, sales_order_line_id: order.sales_order_line[0].sales_order_line_id, item_id: item, requested_qty: 5, uom_id: uomId } },
      },
      include: { shipment_request_line: true },
    });
    const shippedAt = new Date(`${at}+07:00`);
    const { shipment_id: id, shipment_no: shipmentNo } = await prisma.shipment.create({
      data: {
        shipment_no: `${fx.run}${no}`, shipment_request_id: request.shipment_request_id, warehouse_id: BigInt(from.warehouseId), status_code: 'CONFIRMED', shipped_at: shippedAt,
        shipment_line: { create: { line_no: 1, shipment_request_line_id: request.shipment_request_line[0].shipment_request_line_id, item_id: item, shipped_qty: 5, uom_id: uomId } },
      },
    });
    shipments.push(id);
    await prisma.$transaction((tx) => fx.outbox.enqueue(tx, {
      interfaceCode: IF_SHIPMENT_PGI, messageKey: outboxMessageKey(IF_SHIPMENT_PGI, shipmentNo), targetTypeCode: 'SHIPMENT', targetId: id, payload: {}, availableAt: shippedAt,
    }));
    await prisma.integration_message.updateMany({ where: { target_type_code: 'SHIPMENT', target_id: id }, data: { created_at: shippedAt } });
    return id;
  }

  it('⭐ 하루가 닫히면 그날 묶음을 먼저 보내고 출하를 맨 끝에 보낸다 — 출고 일시는 실제 시각 그대로고, 그 전에는 취소할 수 있다', async () => {
    const early = await ship('S1', '2026-11-05T09:00:00');
    await fx.adjust(item, store, 3, '2026-11-05T15:00:00');
    expect(await sentAt('2026-11-06T07:59:00')).toEqual([]);
    expect(await prisma.$transaction((tx) => assertNotSentWithin(tx, early))).not.toBeNull();

    expect(await sentAt('2026-11-06T08:00:00')).toEqual(['3', 'S1']);
    expect(relay.sent.at(-1)?.values.ACTUAL_GI_DT).toBe('2026-11-05 09:00:00');
  });

  it('새벽 출하는 그 공장의 하루를 따른다 — 야간조가 있는 공장은 그날 아침에, 자정에 닫는 공장은 다음 날 아침에 나간다', async () => {
    await ship('S2', '2026-11-10T03:00:00');
    await ship('S3', '2026-11-10T03:00:00', other);
    expect(await sentAt('2026-11-10T08:00:00')).toEqual(['S2']);
    expect(await sentAt('2026-11-11T08:00:00')).toEqual(['S3']);
  });

  it('⭐ 묶음이 못 나갔거나 묶지 못한 회차에는 출하도 기다린다', async () => {
    // 한 번에 잡는 수(10)보다 많아야 차례가 드러난다.
    const qtys = Array.from({ length: 11 }, (_, index) => String(index + 1));
    await ship('S4', '2026-10-01T09:00:00');
    for (const qty of qtys) await fx.adjust(item, store, Number(qty), `2026-10-${Number(qty) + 10}T10:00:00`);
    jest.spyOn(DayCollector.prototype, 'collect').mockRejectedValueOnce(new Error('묶지 못함'));
    expect(await sentAt('2026-11-13T12:00:00')).toEqual([]);

    relay.down = new mssql.ConnectionError('끊김', 'ESOCKET');
    await sentAt('2026-11-13T12:00:10');
    relay.down = undefined;
    expect(await sentAt('2026-11-13T12:00:20')).toEqual([]);

    // 보내던 실행기가 죽어 잡힌 채 남은 묶음.
    const stuck = { target_type_code: 'ERP_DAY_DOCUMENT', status_code: 'PENDING', sent_at: null };
    const ids = (await prisma.integration_message.findMany({ where: stuck })).map((row) => row.integration_message_id);
    const mark = (data: Record<string, unknown>) => prisma.integration_message.updateMany({ where: { integration_message_id: { in: ids } }, data });
    await mark({ status_code: 'PROCESSING', locked_by: '죽은 실행기', locked_at: new Date() });
    expect(await sentAt('2026-11-13T12:02:00')).toEqual([]);
    await mark({ status_code: 'PENDING', locked_by: null, locked_at: null });
    expect(await sentAt('2026-11-13T12:02:10')).toEqual([...qtys, 'S4']);
  });

  it('ERP 가 거절한 묶음은 출하를 막지 않는다', async () => {
    await ship('S5', '2026-11-14T09:00:00');
    await fx.adjust(item, store, 5, '2026-11-14T10:00:00');
    relay.down = new Error('칸이 넘친다');
    await sentAt('2026-11-15T12:00:00');
    relay.down = undefined;
    await prisma.integration_message.updateMany({ where: { target_type_code: 'SHIPMENT', target_id: shipments.at(-1), status_code: 'FAILED' }, data: { status_code: 'PENDING' } });
    expect(await sentAt('2026-11-15T12:00:10')).toEqual(['S5']);
  });
});
