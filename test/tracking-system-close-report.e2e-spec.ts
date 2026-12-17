/**
 * 추적 시스템 연동 — 마감 보고 처리(flowtrack 연동 제안 §3-5 · §8 의 10-3 · HTTP 입구 10-4).
 *
 * 한 트랜잭션에서 `qty` 만큼 실적 → 제품 입고 → 자재 차감 → 마감. S410 은 만든 수, 시리얼 품목은 0(양품은 입고이동으로 왔다).
 * 양품 합이 0 이면 마감 대신 취소하고, 취소 사유는 같은 코드가 없으면 「기타」다. 거절한 전송은 아무것도 남기지 않는다.
 * HTTP 입구는 연동 단말 토큰만 받는다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { IF_OTHER_ISSUE } from '../src/core/outbox';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { StockMoveService } from '../src/integration/tracking-system/stock-move.service';
import { SYSTEM_WORKER_NO } from '../src/integration/tracking-system/tracking-production';
import { WorkOrderCloseReport, WorkOrderCloseReportService } from '../src/integration/tracking-system/work-order-close-report.service';
import { IF_WO_CLOSE } from '../src/core/outbox';
import { productionReceiptBuilder } from '../src/integration/erp/send/production-receipt.send';
import { PrismaService } from '../src/prisma/prisma.service';
import { finalClosePreview } from '../src/production/work-order/final-close-preview';
import { WorkOrderAutoFinalizeRunner } from '../src/production/work-order/work-order-auto-finalize.runner';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';

const PREFIX = `E2E_TCR_${randomUUID().slice(0, 8)}`;
const OCCURRED = new Date('2026-11-16T03:00:00.000Z');

interface Case {
  workOrderId: bigint;
  workOrderNo: string;
  itemCode: string;
  lotId: bigint;
}

describe('추적 시스템 연동 — 마감 보고 처리 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let reports: WorkOrderCloseReportService;
  let moves: StockMoveService;
  let seq = 0;
  const ids: Record<string, bigint> = {};
  const callers: Record<string, [string, string]> = {};

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    reports = app.get(WorkOrderCloseReportService);
    moves = app.get(StockMoveService);
    await fixtures();
  });

  afterAll(async () => {
    await app.close();
  });

  const report = (target: Case, qty: number, patch: Partial<WorkOrderCloseReport> = {}): WorkOrderCloseReport => ({
    transmissionId: randomUUID(), workOrderNo: target.workOrderNo, mesWorkOrderId: Number(target.workOrderId), itemCode: target.itemCode,
    qty, businessDate: '2026-11-16', ...patch,
  });
  const workOrder = (target: Case) => prisma.work_order.findUniqueOrThrow({ where: { work_order_id: target.workOrderId } });

  it('S410·Q20·FR-024 — 만든 수만큼 실적·제품 입고·자재 차감 뒤 마감하고 최종 마감(TRACKING)까지 한다 · 같은 전송은 다시 처리하지 않는다', async () => {
    const target = await released('fru');
    const input = report(target, 10);

    expect(await reports.receive(input, ids.plant)).toEqual({ replayed: false });

    const result = await prisma.production_result.findFirstOrThrow({ where: { work_order_id: target.workOrderId } });
    expect(result).toMatchObject({ result_source_code: 'TRACKING_SYSTEM', worker_id: ids.worker });
    expect(result.good_qty.toNumber()).toBe(10);
    expect((await prisma.inventory_balance.findFirstOrThrow({ where: { lot_id: target.lotId, location_id: ids.location } })).on_hand_qty.toNumber()).toBe(10);
    expect((await prisma.inventory_balance.findUniqueOrThrow({ where: { inventory_balance_id: ids.materialBalance } })).on_hand_qty.toNumber()).toBe(90);
    expect(await workOrder(target)).toMatchObject({ status_code: 'CLOSED', close_judgment_code: 'NORMAL', closed_worker_id: ids.worker });
    const transmission = await prisma.tracking_transmission.findUniqueOrThrow({
      where: { transmission_id: input.transmissionId }, include: { tracking_transmission_document: { orderBy: { document_type_code: 'asc' } } },
    });
    expect(transmission.kind_code).toBe('WORK_ORDER_CLOSE');
    expect(transmission.tracking_transmission_document.map((doc) => doc.document_type_code)).toEqual(['GOODS_ISSUE', 'GOODS_RECEIPT', 'PRODUCTION_RESULT']);
    // 피처 017 — 연동 마감이 곧 최종 마감이다. 재료는 시스템 백플러시 투입(투입 스캔 순서)이다.
    expect(await prisma.work_order_final_close.findUniqueOrThrow({ where: { work_order_id: target.workOrderId } }))
      .toMatchObject({ method_code: 'TRACKING', finalized_by: null, matched_relation_count: 1 });
    const matched = await prisma.lot_relation.findMany({ where: { target_lot_id: target.lotId, relation_type_code: 'CONSUMED' } });
    expect(matched.map((row) => [row.allocation_method_code, Number(row.material_qty)])).toEqual([['FINAL_CLOSE_INPUT_ORDER', 10]]);
    // ERP 자재 소모는 백플러시 출고의 것 하나다 — 최종 마감은 보낼 피킹 출고가 없어 빈 대기를 쌓지 않는다(사용자 결정 2026-12-17).
    const issued = await prisma.inventory_transaction.findFirstOrThrow({
      where: {
        source_document_type_code: 'GOODS_ISSUE',
        source_document_id: transmission.tracking_transmission_document.find((doc) => doc.document_type_code === 'GOODS_ISSUE')?.document_id,
      },
    });
    const sends = await prisma.integration_message.findMany({
      where: {
        interface_code: IF_OTHER_ISSUE,
        OR: [
          { target_type_code: 'INVENTORY_TRANSACTION', target_id: issued.inventory_transaction_id },
          { target_type_code: 'WORK_ORDER', target_id: target.workOrderId },
        ],
      },
    });
    expect(sends.map((send) => send.target_type_code)).toEqual(['INVENTORY_TRANSACTION']);

    expect(await reports.receive(input, ids.plant)).toEqual({ replayed: true });
    expect(await prisma.production_result.count({ where: { work_order_id: target.workOrderId } })).toBe(1);
  });

  it('자동 W/O 라도 출고 요청이 있으면 최종 마감 자재 소모를 쌓는다 — 피킹 출고분은 그때 나간다', async () => {
    const target = await released('fru');
    await prisma.material_issue_request.create({ data: {
      issue_request_no: `${PREFIX}-MIR-${++seq}`, work_order_id: target.workOrderId, status_code: 'ISSUED',
    } });

    await reports.receive(report(target, 10), ids.plant);

    expect(await prisma.integration_message.count({
      where: { interface_code: IF_OTHER_ISSUE, target_type_code: 'WORK_ORDER', target_id: target.workOrderId },
    })).toBe(1);
  });

  it('FR-024 — 배포 전에 남은 승인 대기 실적 정정이 있어도 연동 마감이 곧 최종 마감이다(실적 정정 승인이 없어졌다)', async () => {
    const target = await released('fru');
    const earlier = await prisma.production_result.create({ data: {
      production_result_no: `${PREFIX}-PR-${++seq}`, work_order_id: target.workOrderId, result_sequence: 1, good_qty: 0, defect_qty: 1, uom_id: ids.uom,
      result_source_code: 'MANUAL', occurred_at: OCCURRED, worker_id: ids.worker, status_code: 'CONFIRMED', idempotency_key: randomUUID(),
    } });
    const requester = await prisma.app_user.create({ data: { login_id: `${PREFIX}-AP-${seq}`, user_name: PREFIX, status_code: 'EMPLOYED' } });
    await prisma.approval_request.create({ data: {
      approval_request_no: `${PREFIX}-AP-${seq}`, approval_type_code: 'PRODUCTION_RESULT_CORRECT', target_type_code: 'PRODUCTION_RESULT',
      target_id: earlier.production_result_id, requested_at: new Date(), status_code: 'PENDING', reason: '수량 정정', requested_by: requester.app_user_id,
    } });

    expect(await reports.receive(report(target, 10), ids.plant)).toEqual({ replayed: false });

    expect(await workOrder(target)).toMatchObject({ status_code: 'CLOSED', close_judgment_code: 'NORMAL', closed_worker_id: ids.worker });
    expect(await prisma.work_order_final_close.findUniqueOrThrow({ where: { work_order_id: target.workOrderId } }))
      .toMatchObject({ method_code: 'TRACKING', finalized_by: null });
  });

  describe('Q15·US5-2·FR-017 연동 W/O 는 소모 대조 없이 최종 마감 — 020 뒤 배포(consumption_reconcile=true)이고 소모가 맞지 않아도', () => {
    // 기대 소모 = BOM 1 × 실적 10 = 10 인데 이 W/O 로 출고된 자재가 없다(백플러시) — 대조 대상이면 모자람 10 으로 막힐 W/O 다.
    // 기대 소모는 «이 공정» BOM 줄만 센다 — 공용 BOM 은 공정이 비어 있어, 공정을 지정한 BOM 을 따로 쓴다.
    const mismatched = async (): Promise<Case> => {
      const target = await released('fru');
      ids.fruBomOp ??= (await prisma.bom.create({ data: {
        parent_item_id: ids.fru, plant_id: ids.plant, bom_code: `ERP-${PREFIX}-fruBomOp`, bom_version: 1, status_code: 'CONFIRMED',
        effective_from: OCCURRED, base_qty: 1, base_uom_id: ids.uom,
        bom_component: { create: [{ component_item_id: ids.material, required_qty: 1, uom_id: ids.uom, sequence_no: 1, routing_operation_id: ids.operation }] },
      } })).bom_id;
      const wo = await prisma.work_order.update({ where: { work_order_id: target.workOrderId }, data: { consumption_reconcile: true } });
      await prisma.production_plan.update({ where: { production_plan_id: wo.production_plan_id as bigint }, data: { bom_id: ids.fruBomOp } });
      return target;
    };
    const matchedOrder = async (target: Case) => {
      const rows = await prisma.lot_relation.findMany({ where: { target_lot_id: target.lotId, relation_type_code: 'CONSUMED' } });
      return rows.map((row) => [row.allocation_method_code, Number(row.material_qty)]);
    };

    it('연동 마감 보고 — 409 없이 최종 마감(TRACKING) · 매칭 FINAL_CLOSE_INPUT_ORDER', async () => {
      const target = await mismatched();

      expect(await reports.receive(report(target, 10), ids.plant)).toEqual({ replayed: false });

      expect(await workOrder(target)).toMatchObject({ status_code: 'CLOSED', consumption_reconcile: true });
      expect(await prisma.work_order_final_close.findUniqueOrThrow({ where: { work_order_id: target.workOrderId } }))
        .toMatchObject({ method_code: 'TRACKING', finalized_by: null });
      expect(await matchedOrder(target)).toEqual([['FINAL_CLOSE_INPUT_ORDER', 10]]);
      const preview = await finalClosePreview(prisma, Number(target.workOrderId));
      expect(preview).toMatchObject({ finalized: true, reconcileTarget: false, trackingSystem: true, blockers: [] });
    });

    it('미리보기 reconcileTarget=false·trackingSystem=true·blockers=[] (대조 줄은 모자람) → 자동 러너가 409 없이 최종 마감(AUTO)', async () => {
      const target = await mismatched();
      await prisma.production_result.create({ data: {
        production_result_no: `${PREFIX}-PR-${++seq}`, work_order_id: target.workOrderId, result_sequence: 1, good_qty: 0, defect_qty: 1, uom_id: ids.uom,
        result_source_code: 'MANUAL', occurred_at: OCCURRED, worker_id: ids.worker, status_code: 'CONFIRMED', idempotency_key: randomUUID(),
      } });
      await reports.receive(report(target, 10), ids.plant);
      // 연동 마감이 최종 마감까지 한다 — 마감만 되고 최종 마감 전인 연동 W/O(배포 전 자료)를 만들려고 최종 마감 줄·매칭을 걷는다.
      await prisma.lot_relation.deleteMany({ where: { target_lot_id: target.lotId, relation_type_code: 'CONSUMED' } });
      await prisma.work_order_final_close.delete({ where: { work_order_id: target.workOrderId } });
      const closed = await workOrder(target);
      expect(closed.status_code).toBe('CLOSED');

      const preview = await finalClosePreview(prisma, Number(target.workOrderId));
      expect(preview).toMatchObject({ finalized: false, reconcileTarget: false, trackingSystem: true, blockers: [] });
      // 대조 대상이었다면 막혔을 W/O 다 — 기대 11(양품 10 + 앞 실적 불량 1) · 출고 0 · 차이 −11.
      expect(preview.materials).toEqual([expect.objectContaining({ itemId: Number(ids.material), expectedQty: 11, issuedQty: 0, diffQty: -11, judgement: 'SHORTAGE' })]);

      const runner = new WorkOrderAutoFinalizeRunner(true, prisma, { acquire: async () => true, release: async () => undefined }, app.get(WorkOrderFinalizeService));
      expect(await runner.tick(new Date((closed.closed_at as Date).getTime() + 4 * 86_400_000), [ids.plant])).toBe(1);
      expect(await prisma.work_order_final_close.findUniqueOrThrow({ where: { work_order_id: target.workOrderId } }))
        .toMatchObject({ method_code: 'AUTO', finalized_by: null });
      expect(await matchedOrder(target)).toEqual([['FINAL_CLOSE_INPUT_ORDER', 10]]);
    });
  });

  it('S410 — 적게 만들고 끝내면 처분·사유·비고와 함께 미달 마감한다', async () => {
    const target = await released('fru');

    await reports.receive(report(target, 6, { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'PLAN_CHANGE', remarks: 'flowtrack 마감: 관리자' }), ids.plant);

    expect(await workOrder(target)).toMatchObject({
      status_code: 'CLOSED', close_judgment_code: 'UNDER', close_disposition_code: 'WRITE_OFF', completion_variance_reason_code: 'PLAN_CHANGE',
      remarks: 'flowtrack 마감: 관리자', closed_worker_id: ids.worker,
    });
  });

  it('시리얼 품목 — 입고이동으로 받은 양품으로 qty 0 조기 마감한다', async () => {
    const target = await released('serial');
    await pack(target, 3);

    await reports.receive(report(target, 0, { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'EQUIPMENT_FAILURE', remarks: null }), ids.plant);

    expect(await workOrder(target)).toMatchObject({ status_code: 'CLOSED', close_judgment_code: 'UNDER', completion_variance_reason_code: 'EQUIPMENT_FAILURE' });
    expect(await prisma.production_result.count({ where: { work_order_id: target.workOrderId } })).toBe(1);
  });

  it.each([['PLAN_CHANGE', 'PLAN_CHANGE'], ['QUALITY_DEFECT', 'OTHER']])(
    '양품 없이 끝내면 마감하지 않고 취소한다 · 생산 LOT 폐번 — 마감 사유 %s → 취소 사유 %s',
    async (reasonCode, cancellation) => {
      const target = await released('serial');

      await reports.receive(report(target, 0, { remainderDispositionCode: 'WRITE_OFF', reasonCode }), ids.plant);

      expect(await workOrder(target)).toMatchObject({ status_code: 'CANCELLED', cancellation_reason_code: cancellation, closed_at: null });
      expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: target.lotId } })).lifecycle_status_code).toBe('VOIDED');
    },
  );

  describe('ERP 생산입고(사용자 결정 2026-12-17)', () => {
    const receipts = async (target: Case) => {
      const messages = await prisma.integration_message.findMany({
        where: { interface_code: IF_WO_CLOSE, target_type_code: 'WORK_ORDER', target_id: target.workOrderId },
      });
      const rows = await Promise.all(messages.map((message) => productionReceiptBuilder(prisma).build({
        id: message.integration_message_id, interfaceCode: message.interface_code, targetTypeCode: message.target_type_code,
        targetId: message.target_id, payload: message.payload,
      })));
      return { statuses: messages.map((message) => message.status_code), rows: rows.flat().map((row) => row.values) };
    };
    const good = (qty: string) => expect.objectContaining({
      PLANT_CD: `${PREFIX}-plant`, OPR_NO: '1', REPORT_TYPE: 'G', PROD_QTY_IN_BASE_UNIT: qty, SHIFT_CD: 'D',
    });

    it('입고이동으로 지시수량이 다 차면 마감하며 한 번 쌓는다 — 양품 전부, 근무조가 없으면 주간', async () => {
      const target = await released('serial');
      await pack(target, 4);
      expect((await receipts(target)).statuses).toEqual([]);

      await pack(target, 6);

      expect(await receipts(target)).toEqual({ statuses: ['PENDING'], rows: [good('10')] });
    });

    it('모자란 채 마감 보고로 닫으면 실제 양품 수량으로 쌓는다', async () => {
      const target = await released('serial');
      await pack(target, 3);

      await reports.receive(report(target, 0, { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'PLAN_CHANGE' }), ids.plant);

      expect(await receipts(target)).toEqual({ statuses: ['PENDING'], rows: [good('3')] });
    });

    it('양품 없이 취소되면 쌓지 않는다', async () => {
      const target = await released('serial');

      await reports.receive(report(target, 0, { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'PLAN_CHANGE' }), ids.plant);

      expect((await receipts(target)).statuses).toEqual([]);
    });
  });

  const rejections: [string, string, () => Promise<{ target: Case; input: WorkOrderCloseReport }>][] = [
    ['모르는 W/O', 'INVALID', async () => {
      const target = await released('fru');
      return { target, input: report(target, 10, { mesWorkOrderId: 2 ** 40 }) };
    }],
    ['품목이 W/O 와 다름', 'INVALID', async () => {
      const target = await released('fru');
      return { target, input: report(target, 10, { itemCode: `${PREFIX}-serial` }) };
    }],
    ['마감된 W/O', 'STATE_LOCKED', async () => {
      const target = await released('fru');
      await prisma.work_order.update({ where: { work_order_id: target.workOrderId }, data: { status_code: 'CLOSED', closed_at: OCCURRED } });
      return { target, input: report(target, 0) };
    }],
    ['양품 합이 지시수량을 넘음', 'RANGE', async () => {
      const target = await released('fru');
      return { target, input: report(target, 11) };
    }],
    ['미달인데 처분이 없음', 'REMAINDER_DISPOSITION_REQUIRED', async () => {
      const target = await released('fru');
      return { target, input: report(target, 6, { reasonCode: 'PLAN_CHANGE' }) };
    }],
    ['쓰지 않는 사유', 'INVALID', async () => {
      const target = await released('fru');
      return { target, input: report(target, 6, { remainderDispositionCode: 'WRITE_OFF', reasonCode: `${PREFIX}-NONE` }) };
    }],
    ['시리얼 품목인데 qty 가 있음', 'INVALID', async () => {
      const target = await released('serial');
      await pack(target, 1);
      return { target, input: report(target, 2, { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'PLAN_CHANGE' }) };
    }],
    ['양품 없이 끝내는데 사유가 없음', 'REQUIRED', async () => {
      const target = await released('serial');
      return { target, input: report(target, 0, { remainderDispositionCode: 'WRITE_OFF' }) };
    }],
    ['양품 없이 끝내는데 쓰지 않는 사유', 'INVALID', async () => {
      const target = await released('serial');
      return { target, input: report(target, 0, { remainderDispositionCode: 'WRITE_OFF', reasonCode: `${PREFIX}-NONE` }) };
    }],
  ];

  it.each(rejections)('거절하면 아무것도 남기지 않는다 — %s', async (_name, code, arrange) => {
    const { target, input } = await arrange();
    const before = await workOrder(target);
    const results = await prisma.production_result.count({ where: { work_order_id: target.workOrderId } });

    await expect(reports.receive(input, ids.plant)).rejects.toMatchObject({ errors: [expect.objectContaining({ code })] });

    expect(await prisma.tracking_transmission.count({ where: { transmission_id: input.transmissionId } })).toBe(0);
    expect((await workOrder(target)).status_code).toBe(before.status_code);
    expect(await prisma.production_result.count({ where: { work_order_id: target.workOrderId } })).toBe(results);
  });

  const post = (input: WorkOrderCloseReport, caller: [string, string], key = input.transmissionId) => request(app.getHttpServer())
    .post('/api/integration/tracking-system/work-order-closes').set(...caller).set('Idempotency-Key', key).send(input);

  it('HTTP — 연동 토큰으로 보내면 받고(비울 칸은 null 로 와도 된다), 같은 전송을 다시 보내면 200 에 replayed 로 답한다', async () => {
    const target = await released('fru');
    const input = report(target, 10, { remainderDispositionCode: null, reasonCode: null, remarks: null });

    expect((await post(input, callers.tracking).expect(200)).body).toEqual({ replayed: false });
    expect((await post(input, callers.tracking).expect(200)).body).toEqual({ replayed: true });
    expect((await workOrder(target)).status_code).toBe('CLOSED');
  });

  it.each([
    ['헤더 요청 키와 전송 번호가 다름', (input: WorkOrderCloseReport) => post(input, callers.tracking, randomUUID()), 400],
    ['처분 값이 계약 밖', (input: WorkOrderCloseReport) => post({ ...input, remainderDispositionCode: 'KEEP' }, callers.tracking), 400],
    ['계정 세션', (input: WorkOrderCloseReport) => post(input, callers.web), 401],
    ['POP 토큰', (input: WorkOrderCloseReport) => post(input, callers.pop), 401],
  ] as const)('HTTP — %s 이면 거절하고 아무것도 남기지 않는다', async (_name, send, status) => {
    const target = await released('fru');
    const input = report(target, 6, { remainderDispositionCode: 'WRITE_OFF', reasonCode: 'PLAN_CHANGE' });

    await send(input).expect(status);

    expect(await prisma.tracking_transmission.count({ where: { transmission_id: input.transmissionId } })).toBe(0);
    expect((await workOrder(target)).status_code).toBe('RELEASED');
  });

  async function pack(target: Case, count: number): Promise<void> {
    await moves.receive({
      transmissionId: randomUUID(), workOrderNo: target.workOrderNo, mesWorkOrderId: Number(target.workOrderId), itemCode: target.itemCode,
      qty: count, serialNos: Array.from({ length: count }, (_, index) => `${PREFIX}-SN-${++seq}-${index}`),
      packedFrom: '2026-11-16T01:00:00.000Z', packedTo: '2026-11-16T03:00:00.000Z', businessDate: '2026-11-16',
    }, ids.plant);
  }

  /** 자동 계획 W/O(지시수량 10)와 그 생산 LOT 하나 — `fru` 는 시리얼 없는 S410 품목(자재 하나 · 1개당 1), `serial` 은 시리얼 품목. */
  async function released(kind: 'fru' | 'serial'): Promise<Case> {
    const key = ++seq;
    const itemId = kind === 'fru' ? ids.fru : ids.serial;
    const itemCode = kind === 'fru' ? `${PREFIX}-fru` : `${PREFIX}-serial`;
    const order = await prisma.production_order.create({ data: {
      production_order_no: `${PREFIX}-PO-${key}`, erp_order_no: `${PREFIX}-PO-${key}`, erp_operation_no: '1', business_unit_id: ids.unit, plant_id: ids.plant, item_id: itemId,
      order_qty: 10, uom_id: ids.uom, status_code: 'RECEIVED',
    } });
    const plan = await prisma.production_plan.create({ data: {
      production_order_id: order.production_order_id, plan_no: `${PREFIX}-PP-${key}`, plan_date: OCCURRED, planned_qty: 10,
      uom_id: ids.uom, bom_id: kind === 'fru' ? ids.fruBom : ids.serialBom, routing_id: ids.routing, status_code: 'CONFIRMED',
      confirmed_at: OCCURRED, created_automatically: true,
    } });
    const row = await prisma.work_order.create({ data: {
      work_order_no: `${PREFIX}-WO-${key}`, production_plan_id: plan.production_plan_id, routing_operation_id: ids.operation,
      item_id: itemId, order_qty: 10, uom_id: ids.uom, status_code: 'RELEASED', released_at: OCCURRED, default_fg_location_id: ids.location,
    } });
    const lot = await prisma.lot.create({ data: {
      lot_no: `${PREFIX}-LOT-${key}`, item_id: itemId, lot_type_code: 'PRODUCTION', plant_id: ids.plant, initial_qty: 10,
      uom_id: ids.uom, source_type_code: 'WORK_ORDER', source_id: row.work_order_id, status_code: 'INSPECTION_PENDING',
      lifecycle_status_code: 'WAITING', work_order_lot_seq: 1,
    } });
    return { workOrderId: row.work_order_id, workOrderNo: row.work_order_no, itemCode, lotId: lot.lot_id };
  }

  async function fixtures(): Promise<void> {
    const base = await prisma.plant.findFirstOrThrow({ orderBy: { plant_id: 'asc' } });
    ids.unit = base.business_unit_id ?? (await prisma.business_unit.findFirstOrThrow()).business_unit_id;
    ids.plant = (await prisma.plant.create({ data: {
      plant_code: `${PREFIX}-plant`, plant_name: PREFIX, legal_entity_id: base.legal_entity_id, business_unit_id: ids.unit, timezone_code: 'Asia/Ho_Chi_Minh',
    } })).plant_id;
    ids.uom = (await prisma.uom.findFirstOrThrow({ where: { decimal_scale: 0 } })).uom_id;
    for (const [key, type] of [['fru', 'FINISHED'], ['serial', 'FINISHED'], ['material', 'RAW_MATERIAL']]) {
      ids[key] = (await prisma.item.create({ data: { item_code: `${PREFIX}-${key}`, item_name: key, item_type_code: type, base_uom_id: ids.uom } })).item_id;
    }
    const process = await prisma.process.create({ data: { plant_id: ids.plant, process_code: PREFIX, process_name: '조립', process_type_code: 'ASSEMBLY' } });
    ids.routing = (await prisma.routing.create({ data: {
      item_id: ids.fru, routing_code: `RT-${PREFIX}`, routing_version: 1, status_code: 'CONFIRMED',
    } })).routing_id;
    ids.operation = (await prisma.routing_operation.create({ data: {
      routing_id: ids.routing, operation_seq: 10, process_id: process.process_id, operation_name: '조립',
    } })).routing_operation_id;
    for (const [key, itemKey] of [['fruBom', 'fru'], ['serialBom', 'serial']]) {
      ids[key] = (await prisma.bom.create({ data: {
        parent_item_id: ids[itemKey], plant_id: ids.plant, bom_code: `ERP-${PREFIX}-${key}`, bom_version: 1, status_code: 'CONFIRMED', is_default: true,
        effective_from: OCCURRED, base_qty: 1, base_uom_id: ids.uom,
        ...(key === 'fruBom' ? { bom_component: { create: [{ component_item_id: ids.material, required_qty: 1, uom_id: ids.uom, sequence_no: 1 }] } } : {}),
      } })).bom_id;
    }
    for (const [key, code, type] of [['warehouse', 'S410', 'FINISHED'], ['rm', 'RM', 'MATERIAL']]) {
      ids[key] = (await prisma.warehouse.create({ data: {
        plant_id: ids.plant, business_unit_id: ids.unit, warehouse_code: `${PREFIX}-${code}`, warehouse_name: code, warehouse_type_code: type,
        management_level_code: 'LOCATION',
      } })).warehouse_id;
    }
    for (const [key, warehouseKey] of [['location', 'warehouse'], ['rmLocation', 'rm']]) {
      ids[key] = (await prisma.location.create({ data: {
        warehouse_id: ids[warehouseKey], location_code: `${PREFIX}-${key}`, location_name: key, location_type_code: 'BIN',
      } })).location_id;
    }
    await prisma.operation_policy.create({ data: {
      policy_code: 'BACKFLUSH_WAREHOUSE', plant_id: ids.plant, value_text: `${PREFIX}-RM`, effective_from: new Date('2026-01-01'),
    } });
    const materialLot = await prisma.lot.create({ data: {
      lot_no: `${PREFIX}-ML`, item_id: ids.material, lot_type_code: 'MATERIAL', plant_id: ids.plant, initial_qty: 100, uom_id: ids.uom,
      source_type_code: 'GOODS_RECEIPT', source_id: 0, status_code: 'NORMAL',
    } });
    ids.materialBalance = (await prisma.inventory_balance.create({ data: {
      legal_entity_id: base.legal_entity_id, business_unit_id: ids.unit, plant_id: ids.plant, warehouse_id: ids.rm, location_id: ids.rmLocation,
      item_id: ids.material, lot_id: materialLot.lot_id, quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE',
      ownership_type_code: 'OWNED', on_hand_qty: 100, uom_id: ids.uom,
    } })).inventory_balance_id;
    // 사번은 전역 유일이고 서버가 고정 사번으로 찾는다 — 이 DB 에 없으면 만든다.
    ids.worker = (await prisma.worker.upsert({
      where: { worker_no: SYSTEM_WORKER_NO },
      create: { worker_no: SYSTEM_WORKER_NO, worker_name: 'flowtrack', plant_id: ids.plant, business_unit_id: ids.unit, status_code: 'EMPLOYED' },
      update: { is_active: true },
    })).worker_id;

    // 단말 토큰은 `terminal.service.ts` 가 서명하는 클레임 그대로 직접 낸다(다른 단말 e2e 와 같은 관례).
    const jwt = app.get(JwtService);
    for (const [caller, type] of [['tracking', 'TRACKING_SYSTEM'], ['pop', 'POP']]) {
      const terminal = await prisma.terminal.create({ data: {
        terminal_code: `${PREFIX}-${type}`, plant_id: ids.plant, terminal_type_code: type, status_code: 'RUNNING',
      } });
      callers[caller] = ['Authorization', `Bearer ${jwt.sign({
        sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(ids.plant),
      })}`];
    }
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-WEB`, user_name: PREFIX, status_code: 'EMPLOYED' } });
    callers.web = ['Cookie', `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`];
  }
});
