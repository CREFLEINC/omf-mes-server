/**
 * ERP 보내기 — 생산입고 바꾸개를 로컬 DB 의 실제 W/O·실적으로 돌린다. 만든 행은 실제 MSSQL 사본 표에 넣어 본다
 * (`ERP_RELAY_E2E=1`) — 중계 표의 NOT NULL 칸이 다 차는지가 여기서만 드러난다.
 */
import * as mssql from 'mssql';

import { IF_WO_CLOSE, OutboxService, outboxMessageKey } from '../src/core/outbox';
import { InternalOrderLinkService } from '../src/planning/production-order/internal-order-link.service';
import { OutboundMessage } from '../src/integration/erp/outbound-builder';
import { RowDraft } from '../src/integration/erp/outbound-rows';
import { PROD_RSLT } from '../src/integration/erp/rcv-tables';
import { RelayClient } from '../src/integration/erp/relay-client';
import { productionReceiptBuilder } from '../src/integration/erp/send/production-receipt.send';
import { PrismaService } from '../src/prisma/prisma.service';
import { RELAY, connectSa, createCopy, describeRelay, dropCopy, ensurePlant } from './erp-relay.fixture';

const PREFIX = `PR${Date.now().toString(36).toUpperCase()}`;
// 하노이 2026-10-22 01:30 — UTC 로는 아직 21일이다.
const CLOSED_AT = new Date('2026-10-21T18:30:00.000Z');

describe('ERP 보내기 — 생산입고 바꾸개 (e2e)', () => {
  let prisma: PrismaService;
  const createdPlants: bigint[] = [];
  const ids: Record<string, bigint> = {};

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    await ensurePlant(prisma, 'PL11', createdPlants);
    await seed();
  });

  afterAll(async () => {
    const made = { startsWith: `${PREFIX}-` };
    await prisma.production_result.deleteMany({ where: { production_result_no: made } });
    await prisma.work_order.deleteMany({ where: { work_order_no: made, work_order_type_code: 'REWORK' } });
    await prisma.nonconformance.deleteMany({ where: { nonconformance_no: made } });
    await prisma.inspection_result.deleteMany({ where: { inspection_result_no: made } });
    await prisma.inspection_request.deleteMany({ where: { inspection_request_no: made } });
    await prisma.goods_receipt_line.deleteMany({ where: { goods_receipt: { goods_receipt_no: made } } });
    await prisma.goods_receipt.deleteMany({ where: { goods_receipt_no: made } });
    await prisma.lot.deleteMany({ where: { lot_no: made } });
    await prisma.location.deleteMany({ where: { location_code: made } });
    await prisma.warehouse.deleteMany({ where: { warehouse_code: made } });
    await prisma.work_order.deleteMany({ where: { work_order_no: made } });
    await prisma.production_plan.deleteMany({ where: { production_plan_id: ids.plan } });
    await prisma.production_order.deleteMany({ where: { production_order_id: ids.order } });
    await prisma.bom.deleteMany({ where: { bom_id: ids.bom } });
    await prisma.routing_operation.deleteMany({ where: { routing_id: ids.routing } });
    await prisma.routing.deleteMany({ where: { routing_id: ids.routing } });
    await prisma.process.deleteMany({ where: { process_id: ids.process } });
    await prisma.item.deleteMany({ where: { item_id: ids.item } });
    await prisma.shift.deleteMany({ where: { shift_id: ids.shift } });
    await prisma.worker.deleteMany({ where: { worker_id: ids.worker } });
    await prisma.plant.deleteMany({ where: { plant_id: { in: createdPlants } } });
    await prisma.$disconnect();
  });

  async function seed(): Promise<void> {
    const plant = await prisma.plant.findFirstOrThrow({ where: { plant_code: 'PL11' } });
    const businessUnitId = plant.business_unit_id ?? (await prisma.business_unit.findFirstOrThrow()).business_unit_id;
    const uom = await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } });
    const item = await prisma.item.create({
      data: { item_code: `${PREFIX}-IT`, item_name: '생산입고 검사 품목', item_type_code: 'FINISHED_GOODS', base_uom_id: uom.uom_id },
    });
    ids.item = item.item_id;
    ids.plant = plant.plant_id;
    ids.uom = uom.uom_id;
    ids.process = (
      await prisma.process.create({ data: { plant_id: plant.plant_id, process_code: `${PREFIX}-PR`, process_name: '조립', process_type_code: 'ASSEMBLY' } })
    ).process_id;
    ids.routing = (
      await prisma.routing.create({
        data: { item_id: item.item_id, routing_code: `${PREFIX}-RT`, routing_version: 1, status_code: 'ACTIVE' },
      })
    ).routing_id;
    const operations: { routing_operation_id: bigint }[] = [];
    for (const seq of [10, 20]) {
      operations.push(
        await prisma.routing_operation.create({
          data: { routing_id: ids.routing, operation_seq: seq, process_id: ids.process, operation_name: `공정${seq}` },
        }),
      );
    }
    ids.bom = (
      await prisma.bom.create({
        data: {
          parent_item_id: item.item_id,
          bom_code: `${PREFIX}-BOM`,
          bom_version: 1,
          status_code: 'ACTIVE',
          effective_from: new Date('2026-01-01T00:00:00.000Z'),
          base_qty: 1,
          base_uom_id: uom.uom_id,
        },
      })
    ).bom_id;
    ids.order = (
      await prisma.production_order.create({
        data: {
          production_order_no: `${PREFIX}-PD`,
          erp_order_no: `${PREFIX}-PD`,
          erp_operation_no: '020',
          business_unit_id: businessUnitId,
          plant_id: plant.plant_id,
          item_id: item.item_id,
          order_qty: 100,
          uom_id: uom.uom_id,
          status_code: 'CONFIRMED',
        },
      })
    ).production_order_id;
    ids.plan = (
      await prisma.production_plan.create({
        data: {
          production_order_id: ids.order,
          plan_no: `${PREFIX}-PP`,
          plan_date: new Date('2026-10-21T00:00:00.000Z'),
          planned_qty: 100,
          uom_id: uom.uom_id,
          bom_id: ids.bom,
          routing_id: ids.routing,
          status_code: 'CONFIRMED',
        },
      })
    ).production_plan_id;
    ids.shift = (
      await prisma.shift.create({
        data: {
          plant_id: plant.plant_id,
          shift_code: `${PREFIX}-N`,
          shift_name: '야간',
          start_time: new Date('1970-01-01T20:00:00.000Z'),
          end_time: new Date('1970-01-01T08:00:00.000Z'),
          crosses_midnight: true,
        },
      })
    ).shift_id;
    ids.worker = (
      await prisma.worker.create({
        data: {
          worker_no: `${PREFIX}-WK`,
          worker_name: '생산입고 검사 작업자',
          business_unit_id: businessUnitId,
          plant_id: plant.plant_id,
          status_code: 'EMPLOYED',
        },
      })
    ).worker_id;

    const workOrder = async (key: string, operation: number): Promise<bigint> => {
      const created = await prisma.work_order.create({
        data: {
          work_order_no: `${PREFIX}-${key}`,
          work_order_type_code: 'NORMAL',
          production_plan_id: ids.plan,
          routing_operation_id: operations[operation].routing_operation_id,
          item_id: item.item_id,
          order_qty: 100,
          uom_id: uom.uom_id,
          planned_shift_id: ids.shift,
          status_code: 'IN_PROGRESS',
        },
      });
      return created.work_order_id;
    };
    ids.firstWorkOrder = await workOrder('WO10', 0);
    ids.lastWorkOrder = await workOrder('WO20', 1);

    let sequence = 0;
    const result = async (
      workOrderId: bigint,
      qty: Partial<Record<'good_qty' | 'defect_qty' | 'hold_qty' | 'scrap_qty' | 'rework_qty', number>>,
      corrects?: bigint,
    ): Promise<bigint> => {
      sequence += 1;
      const created = await prisma.production_result.create({
        data: {
          production_result_no: `${PREFIX}-R${sequence}`,
          work_order_id: workOrderId,
          result_sequence: sequence,
          corrects_production_result_id: corrects,
          ...qty,
          uom_id: uom.uom_id,
          result_source_code: 'MANUAL',
          occurred_at: new Date('2026-10-21T15:00:00.000Z'),
          worker_id: ids.worker,
          status_code: 'CONFIRMED',
          idempotency_key: `${PREFIX}-R${sequence}`,
        },
      });
      return created.production_result_id;
    };
    // 정정된 원본(50)은 빼고 정정본(45)을 센다.
    const original = await result(ids.lastWorkOrder, { good_qty: 50 });
    await result(ids.lastWorkOrder, { good_qty: 45, defect_qty: 2, scrap_qty: 1 }, original);
    await result(ids.lastWorkOrder, { good_qty: 40, hold_qty: 3, rework_qty: 1 });
    await result(ids.firstWorkOrder, { good_qty: 100 });

    await prisma.work_order.updateMany({
      where: { work_order_id: { in: [ids.firstWorkOrder, ids.lastWorkOrder] } },
      data: { status_code: 'CLOSED', closed_at: CLOSED_AT },
    });
  }

  const build = (workOrderId: bigint): Promise<RowDraft[]> => {
    const message: OutboundMessage = {
      id: 1n,
      interfaceCode: 'IF-WO-CLOSE-SEND',
      targetTypeCode: 'WORK_ORDER',
      targetId: workOrderId,
      payload: {},
    };
    return productionReceiptBuilder(prisma).build(message);
  };

  it('마지막 공정 W/O 마감을 양품 한 행으로 — 정정된 원본은 빼고, 불량 2 · 폐기 1 · 보류 3 · 재작업 1 은 보내지 않는다', async () => {
    const rows = await build(ids.lastWorkOrder);

    expect(rows.map((row) => row.values)).toEqual([expect.objectContaining({ REPORT_TYPE: 'G', PROD_QTY_IN_ORDER_UNIT: '85' })]);
    expect(rows[0].values).toMatchObject({
      PLANT_CD: 'PL11',
      PRODT_ORDER_NO: `${PREFIX}-PD`,
      OPR_NO: '020',
      REPORT_DT: '2026-10-22',
      SHIFT_CD: 'N',
      REMARK: `${PREFIX}-WO20`,
    });
  });

  it('앞 공정 W/O 는 보내지 않는다', async () => {
    expect(await build(ids.firstWorkOrder)).toEqual([]);
  });

  it('재작업 W/O 는 처음 W/O 의 불량을 살린 양품 3 을 보낸다 — OQC 불합격 · 반품 LOT 은 이미 양품으로 갔고, 앞 공정의 불량은 ERP 가 모른다', async () => {
    const base = { item_id: ids.item, uom_id: ids.uom };
    const lotOf = async (key: string) => (await prisma.lot.create({ data: {
      ...base, lot_no: `${PREFIX}-${key}`, lot_type_code: 'PRODUCTION', plant_id: ids.plant, initial_qty: 3, status_code: 'DEFECTIVE',
      source_type_code: 'WORK_ORDER', source_id: ids.lastWorkOrder,
    } })).lot_id;
    const oqc = async (lotId: bigint, key: string) => (await prisma.inspection_request.create({ data: {
      ...base, inspection_request_no: `${PREFIX}-${key}`, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: lotId, lot_id: lotId,
      target_qty: 3, status_code: 'COMPLETED', requested_at: CLOSED_AT,
    } })).inspection_request_id;
    /** 그 처음 W/O 와 LOT 의 부적합을 손본 재작업 W/O 를 양품 3 으로 마감하고 보낼 행을 본다. `operationOf` 는 재작업 공정을 빌려 올 W/O. */
    const reworked = async (key: string, sourceWorkOrder: bigint, lotId: bigint, extra: { requestId?: bigint; operationOf?: bigint } = {}) => {
      const { nonconformance_id: nonconformanceId } = await prisma.nonconformance.create({ data: {
        nonconformance_no: `${PREFIX}-${key}`, item_id: ids.item, work_order_id: sourceWorkOrder, inspection_request_id: extra.requestId ?? null,
        severity_code: 'MAJOR', description: '불량', status_code: 'CLOSED', opened_at: CLOSED_AT,
      } });
      const like = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: extra.operationOf ?? ids.lastWorkOrder } });
      const { work_order_id: workOrderId } = await prisma.work_order.create({ data: {
        ...base, work_order_no: `${PREFIX}-${key}`, work_order_type_code: 'REWORK', production_plan_id: ids.plan, routing_operation_id: like.routing_operation_id,
        order_qty: 3, status_code: 'IN_PROGRESS', rework_source_nonconformance_id: nonconformanceId, rework_source_lot_id: lotId,
      } });
      await prisma.production_result.create({ data: {
        production_result_no: `${PREFIX}-${key}`, work_order_id: workOrderId, result_sequence: 1, good_qty: 3, uom_id: ids.uom, result_source_code: 'MANUAL',
        occurred_at: CLOSED_AT, worker_id: ids.worker, status_code: 'CONFIRMED', idempotency_key: `${PREFIX}-${key}`,
      } });
      await prisma.work_order.update({ where: { work_order_id: workOrderId }, data: { status_code: 'CLOSED', closed_at: CLOSED_AT } });
      return (await build(workOrderId)).map((row) => [row.values.REPORT_TYPE, row.values.PROD_QTY_IN_ORDER_UNIT, row.values.PRODT_ORDER_NO, row.values.REMARK]);
    };
    const sent = (key: string) => [['G', '3', `${PREFIX}-PD`, `${PREFIX}-${key}`]];
    const lineDefect = await lotOf('L1');
    expect(await reworked('RW1', ids.lastWorkOrder, lineDefect)).toEqual(sent('RW1'));
    expect(await reworked('RW2', ids.firstWorkOrder, lineDefect)).toEqual([]);
    // 수리용 공정(여기서는 앞 공정)으로 발행해도 처음 W/O 가 마지막 공정이면 보낸다.
    expect(await reworked('RW3', ids.lastWorkOrder, lineDefect, { operationOf: ids.firstWorkOrder })).toEqual(sent('RW3'));

    const rejected = await lotOf('L2');
    const requestId = await oqc(rejected, 'IR2');
    expect(await reworked('RW4', ids.lastWorkOrder, rejected, { requestId })).toEqual([]);
    // 부적합을 사람이 등록해 검사 의뢰가 안 붙었어도 LOT 이 OQC 불합격이면 이미 양품으로 보낸 제품이다 — 불합격 판정이 있어야 그렇다.
    expect(await reworked('RW5', ids.lastWorkOrder, rejected)).toEqual(sent('RW5'));
    await prisma.inspection_result.create({ data: {
      inspection_result_no: `${PREFIX}-IS2`, inspection_request_id: requestId, inspected_qty: 3, rejected_qty: 3, uom_id: ids.uom, inspector_id: ids.worker,
      inspected_at: CLOSED_AT, status_code: 'CONFIRMED', overall_judgment_code: 'REJECTED', idempotency_key: `${PREFIX}-IS2`,
    } });
    expect(await reworked('RW6', ids.lastWorkOrder, rejected)).toEqual([]);

    const returned = await lotOf('L3');
    const { business_unit_id: unitId } = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: ids.order } });
    const location = await prisma.location.create({ data: {
      location_code: `${PREFIX}-LC`, location_name: '불량창고', location_type_code: 'BIN',
      warehouse: { create: {
        plant_id: ids.plant, business_unit_id: unitId, warehouse_code: `${PREFIX}-WH`, warehouse_name: '불량창고', warehouse_type_code: 'DEFECT', management_level_code: 'LOCATION',
      } },
    } });
    await prisma.goods_receipt.create({ data: {
      goods_receipt_no: `${PREFIX}-GR3`, receipt_type_code: 'RETURN', plant_id: ids.plant, warehouse_id: location.warehouse_id, receipt_datetime: CLOSED_AT, status_code: 'POSTED',
      goods_receipt_line: { create: [{
        line_no: 1, item_id: ids.item, lot_id: returned, receipt_qty: 3, uom_id: ids.uom, quality_status_code: 'DEFECTIVE', inventory_status_code: 'HOLD',
        destination_location_id: location.location_id,
      }] },
    } });
    expect(await reworked('RW7', ids.lastWorkOrder, returned)).toEqual([]);
  });

  it('취소된 ERP W/O 는 마지막 공정 실적을 붙잡고, 되살리면 보낸다 — 앞 공정은 붙잡을 것이 없다', async () => {
    const setStatus = (status_code: string) => prisma.production_order.update({ where: { production_order_id: ids.order }, data: { status_code } });
    await setStatus('CANCELLED');
    try {
      await expect(build(ids.lastWorkOrder)).rejects.toThrow('송신을 보류');
      expect(await build(ids.firstWorkOrder)).toEqual([]);
    } finally {
      await setStatus('CONFIRMED');
    }
    expect(await build(ids.lastWorkOrder)).toHaveLength(1);
  });

  it('뒤 공정의 MES 관리를 끄면 앞 공정 W/O 가 마지막이라 보낸다(사용자 2026-12-16)', async () => {
    const later = { routing_id: ids.routing, operation_seq: 20 };
    await prisma.routing_operation.updateMany({ where: later, data: { mes_managed: false } });
    try {
      const rows = await build(ids.firstWorkOrder);

      expect(rows.map((row) => row.values)).toEqual([expect.objectContaining({ REPORT_TYPE: 'G', PROD_QTY_IN_ORDER_UNIT: '100', REMARK: `${PREFIX}-WO10` })]);
    } finally {
      await prisma.routing_operation.updateMany({ where: later, data: { mes_managed: true } });
    }
  });

  it('연결 전 실적이 승인·송신 대기·실패·완료 뒤에도 같은 행에 남는다', async () => {
    const order = await prisma.production_order.findUniqueOrThrow({ where: { production_order_id: ids.order } });
    const work = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: ids.lastWorkOrder } });
    const actor = await prisma.app_user.create({ data: { login_id: `${PREFIX}-review`, user_name: PREFIX } });
    const originalKey = outboxMessageKey(IF_WO_CLOSE, work.work_order_no);
    const backfillKey = originalKey + ':MES-LINK';
    const outbox = new OutboxService();
    const links = new InternalOrderLinkService(prisma, outbox);
    try {
      await prisma.user_data_scope.create({ data: { app_user_id: actor.app_user_id, plant_id: order.plant_id } });
      await prisma.production_order.update({
        where: { production_order_id: ids.order },
        data: { is_mes_internal: true, erp_linked_at: new Date(CLOSED_AT.getTime() + 1000) },
      });
      await outbox.enqueue(prisma, { interfaceCode: IF_WO_CLOSE, messageKey: originalKey,
        targetTypeCode: 'WORK_ORDER', targetId: work.work_order_id, payload: {} });
      const review = async () => (await links.review(Number(ids.order), Number(actor.app_user_id))).receipts;
      expect(await review()).toEqual([expect.objectContaining({ status: 'AWAITING_APPROVAL' })]);
      const queue = () => links.queueReceipts(Number(ids.order), [Number(work.work_order_id)], Number(actor.app_user_id));
      await queue();
      await queue();
      expect(await prisma.integration_message.count({ where: { message_key: backfillKey } })).toBe(1);
      expect(await review()).toEqual([expect.objectContaining({ status: 'QUEUED' })]);
      await prisma.integration_message.update({
        where: { message_key: backfillKey }, data: { status_code: 'FAILED', last_error_message: 'ERP 확인 필요' },
      });
      expect(await review()).toEqual([expect.objectContaining({ status: 'FAILED', error: 'ERP 확인 필요' })]);
      await prisma.integration_message.update({
        where: { message_key: backfillKey },
        data: { status_code: 'DONE', sent_at: new Date(), last_error_message: null },
      });
      expect(await review()).toEqual([expect.objectContaining({ status: 'SENT', error: null })]);
    } finally {
      await prisma.integration_message.deleteMany({ where: { message_key: { in: [originalKey, backfillKey] } } });
      await prisma.production_order.update({
        where: { production_order_id: ids.order }, data: { is_mes_internal: false, erp_linked_at: null },
      });
      await prisma.user_data_scope.deleteMany({ where: { app_user_id: actor.app_user_id } });
      await prisma.app_user.delete({ where: { app_user_id: actor.app_user_id } });
    }
  });

  describeRelay('중계 DB', () => {
    const COPY = { ...PROD_RSLT, name: 'E2E_IF_RCV_PROD_RSLT_RECEIPT' };
    let sa: mssql.ConnectionPool;
    let relay: RelayClient;

    beforeAll(async () => {
      sa = await connectSa();
      await createCopy(sa, COPY.name, PROD_RSLT.name);
      relay = new RelayClient(RELAY);
    });

    afterAll(async () => {
      await relay?.close();
      await dropCopy(sa, COPY.name);
      await sa?.close();
    });

    it('만든 행이 중계 표에 그대로 들어간다 — 비어서는 안 되는 칸이 다 찼다', async () => {
      const rows = await build(ids.lastWorkOrder);

      await relay.insertRows(
        rows.map((row, index) => ({
          table: COPY,
          values: { ...row.values, IF_SEQ: index + 1, CREATE_TYPE: 'A', ...PROD_RSLT.initialFlags },
        })),
      );

      const stored = await sa.request().query(
        `SELECT REPORT_TYPE, PROD_QTY_IN_ORDER_UNIT, PROD_QTY_IN_BASE_UNIT, REPORT_DT, SHIFT_CD, REASON_CD, ` +
          `INPUT_TYPE, TRACKING_NO, JOB_STATUS, SUBCONTRACT_PRC, MOLD_BASE_SEQ FROM dbo.${COPY.name} ORDER BY IF_SEQ`,
      );
      expect(stored.recordset).toEqual([
        {
          REPORT_TYPE: 'G', PROD_QTY_IN_ORDER_UNIT: 85, PROD_QTY_IN_BASE_UNIT: 85, REPORT_DT: '2026-10-22', SHIFT_CD: 'N',
          REASON_CD: null, INPUT_TYPE: 'D', TRACKING_NO: '*', JOB_STATUS: 'P', SUBCONTRACT_PRC: 0, MOLD_BASE_SEQ: '',
        },
        expect.objectContaining({ REPORT_TYPE: 'B', PROD_QTY_IN_ORDER_UNIT: 3 }),
      ]);
    });
  });
});
