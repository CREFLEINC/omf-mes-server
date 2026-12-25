import { Prisma } from '@prisma/client';

import { crossesMidnight, shiftTimeOf } from '../../../core/calendar/shift-crossing';
import { isLastOperation } from '../../../core/work-order';
import { IF_WO_CLOSE } from '../../../core/outbox/outbox.service';
import { STOCK_DIRECT_REGISTRATION } from '../../../inventory/direct-registration/stock-direct-registration-rules';
import { localDate } from '../../../planning/production-plan/plan-window';
import { PrismaService } from '../../../prisma/prisma.service';
import { ACTIVE_RESULT_WHERE } from '../../../production/work-order/work-order-progress';
import { OutboundBuilder, OutboundMessage } from '../outbound-builder';
import { RelayValues, RowDraft } from '../outbound-rows';
import { PROD_RSLT } from '../rcv-tables';

/** 재작업 W/O 는 보내지 않는다 — 처음 W/O 가 불량으로 보낸 수량이 양품으로 한 번 더 간다. */
const SENT_WORK_ORDER_TYPES = ['NORMAL', 'EMERGENCY'];

/**
 * 생산입고(`T_IF_RCV_PROD_RSLT_KO324`) — W/O 마감 하나(`IF-WO-CLOSE-SEND`)를 양품 1행·불량 1행으로 바꾼다.
 * ERP 는 근무조로 실적을 나누지 않는다(2026-10-22 사용자 결정).
 * - 라우팅의 마지막 공정 W/O 만 보낸다 — ERP W/O 는 공정번호(OPR_NO)가 하나다.
 * - ERP W/O 에 붙지 않은 MES W/O 는 보낼 곳이 없다.
 * - 취소된 ERP W/O 면 보내지 않고 사람이 보게 남긴다(자재 소모와 같다). ERP 가 되살리면 다시 보내기로 나간다.
 * - 불량 = 불량 + 폐기. 보류(판정 전)·재작업(다시 양품이 될 수 있다)은 보내지 않는다.
 * - 실적일은 마감한 날(공장 현지)이다. 근무조는 W/O 계획 근무조가 자정을 넘으면 N, 아니면 D.
 * - 고정값은 9/3 고객 답(INPUT_TYPE D · TRACKING_NO * · JOB_STATUS P · 외주가공 단가 0 · 금형 차수 빈 값)이다.
 *   불량유형(REASON_CD)은 varchar(2) 라 3자리 코드(B01)가 안 들어가 비운다(고객 질문 3).
 */
export function productionReceiptBuilder(prisma: PrismaService): OutboundBuilder {
  return { interfaceCode: IF_WO_CLOSE, build: (message) => build(prisma, message) };
}

const ORDER_CANCELLED = 'ERP W/O가 취소되어 생산입고 송신을 보류했습니다.';

/** ERP 가 받는 고정값(9/3 고객 답) — W/O 마감과 재고 직접 등록이 같이 쓴다. */
const FIXED: RelayValues = {
  REASON_CD: null,
  LOT_NO: '',
  LOT_SUB_NO: 0,
  JOB_STATUS: 'P',
  INPUT_TYPE: 'D',
  TRACKING_NO: '*',
  SUBCONTRACT_PRC: 0,
  MOLD_BASE_SEQ: '',
};

async function build(prisma: PrismaService, message: OutboundMessage): Promise<RowDraft[]> {
  if (message.targetTypeCode === STOCK_DIRECT_REGISTRATION) return directRegistrationRows(prisma, message.targetId);
  const workOrder = await prisma.work_order.findUniqueOrThrow({
    where: { work_order_id: message.targetId },
    select: {
      work_order_no: true,
      work_order_type_code: true,
      closed_at: true,
      item: { select: { base_uom_id: true } },
      shift: { select: { start_time: true, end_time: true } },
      routing_operation: { select: { routing_id: true, operation_seq: true } },
      production_plan: {
        select: {
          production_order: {
            select: {
              erp_order_no: true,
              erp_linked_at: true,
              status_code: true,
              erp_operation_no: true,
              uom_id: true,
              plant: { select: { plant_code: true, timezone_code: true } },
            },
          },
        },
      },
    },
  });
  const order = workOrder.production_plan?.production_order;
  if (!SENT_WORK_ORDER_TYPES.includes(workOrder.work_order_type_code)) return [];
  if (order?.erp_order_no === null || order?.erp_order_no === undefined) return [];
  const backfill = message.payload !== null && typeof message.payload === 'object' &&
    !Array.isArray(message.payload) && message.payload.mesLinkBackfill === true;
  if (order.erp_linked_at && workOrder.closed_at && workOrder.closed_at <= order.erp_linked_at && !backfill) return [];
  if (!(await isLastOperation(prisma, workOrder.routing_operation))) return [];
  if (order.erp_operation_no === null) {
    throw new Error(`ERP W/O ${order.erp_order_no} 에 공정번호(OPR_NO)가 없다`);
  }
  if (workOrder.closed_at === null) throw new Error(`MES W/O ${workOrder.work_order_no} 가 마감되지 않았다`);

  const where = { work_order_id: message.targetId, ...ACTIVE_RESULT_WHERE };
  const units = await prisma.production_result.findMany({ where, select: { uom_id: true }, distinct: ['uom_id'] });
  // 수불은 품목 기본단위로 한다(9/3 고객 답). 오더단위가 다르면 환산표가 필요하다 — 받은 환산표는 아직 쓰지 않는다.
  if ([order.uom_id, ...units.map((unit) => unit.uom_id)].some((uom) => uom !== workOrder.item.base_uom_id)) {
    throw new Error(`ERP W/O ${order.erp_order_no} 의 단위가 품목 기본단위와 달라 환산이 필요하다`);
  }
  const sums = await prisma.production_result.aggregate({
    where,
    _sum: { good_qty: true, defect_qty: true, scrap_qty: true },
  });
  const good = sums._sum.good_qty ?? new Prisma.Decimal(0);
  const bad = (sums._sum.defect_qty ?? new Prisma.Decimal(0)).plus(sums._sum.scrap_qty ?? 0);

  const common: RelayValues = {
    PLANT_CD: order.plant.plant_code,
    PRODT_ORDER_NO: order.erp_order_no,
    OPR_NO: order.erp_operation_no,
    REPORT_DT: localDate(workOrder.closed_at, order.plant.timezone_code),
    SHIFT_CD: workOrder.shift !== null && crossesMidnight(shiftTimeOf(workOrder.shift.start_time), shiftTimeOf(workOrder.shift.end_time)) ? 'N' : 'D',
    // ERP 에서 MES W/O 를 찾아올 실마리 — 칸이 varchar(20) 이다.
    REMARK: workOrder.work_order_no.slice(0, 20),
    ...FIXED,
  };
  const rows = [...(good.isZero() ? [] : [resultRow(common, 'G', good)]), ...(bad.isZero() ? [] : [resultRow(common, 'B', bad)])];
  // 보낼 실적이 있을 때만 붙잡는다 — 앞 공정 W/O 와 실적 없이 마감한 W/O 까지 실패로 남으면 볼 것이 없는 줄만 쌓인다.
  if (rows.length > 0 && order.status_code === 'CANCELLED') throw new Error(ORDER_CANCELLED);
  return rows;
}

function resultRow(common: RelayValues, reportType: 'G' | 'B', qty: Prisma.Decimal): RowDraft {
  return {
    table: PROD_RSLT,
    values: {
      ...common,
      REPORT_TYPE: reportType,
      PROD_QTY_IN_ORDER_UNIT: qty.toFixed(),
      PROD_QTY_IN_BASE_UNIT: qty.toFixed(),
    },
  };
}

/**
 * 재고 직접 등록을 [작업지시 연결]한 것(omf-all-around#383) — 이은 ERP W/O 에 등록 수량을 양품 한 행으로.
 * 실적일은 이은 날(공장 현지)이고 근무조는 주간(D)이다 — 근무조를 정할 MES W/O 가 없다. REMARK 는 등록번호다.
 */
async function directRegistrationRows(prisma: PrismaService, id: bigint): Promise<RowDraft[]> {
  const registration = await prisma.stock_direct_registration.findUniqueOrThrow({
    where: { stock_direct_registration_id: id },
    select: {
      registration_no: true, item_id: true, qty: true, uom_id: true, linked_at: true, production_order_id: true,
    },
  });
  const at = `재고 직접 등록 ${registration.registration_no}`;
  if (registration.production_order_id === null || registration.linked_at === null) throw new Error(`${at} — 이은 ERP W/O 가 없다`);
  const order = await prisma.production_order.findUniqueOrThrow({
    where: { production_order_id: registration.production_order_id },
    select: {
      erp_order_no: true, erp_operation_no: true, status_code: true, uom_id: true,
      plant: { select: { plant_code: true, timezone_code: true } },
    },
  });
  if (order.erp_order_no === null) return [];
  if (order.status_code === 'CANCELLED') throw new Error(ORDER_CANCELLED);
  if (order.erp_operation_no === null) throw new Error(`ERP W/O ${order.erp_order_no} 에 공정번호(OPR_NO)가 없다`);
  const item = await prisma.item.findUniqueOrThrow({ where: { item_id: registration.item_id }, select: { base_uom_id: true } });
  if (order.uom_id !== item.base_uom_id || registration.uom_id !== item.base_uom_id) {
    throw new Error(`ERP W/O ${order.erp_order_no} 의 단위가 품목 기본단위와 달라 환산이 필요하다`);
  }
  const common: RelayValues = {
    PLANT_CD: order.plant.plant_code,
    PRODT_ORDER_NO: order.erp_order_no,
    OPR_NO: order.erp_operation_no,
    REPORT_DT: localDate(registration.linked_at, order.plant.timezone_code),
    SHIFT_CD: 'D',
    REMARK: registration.registration_no.slice(0, 20),
    ...FIXED,
  };
  return [resultRow(common, 'G', registration.qty)];
}
