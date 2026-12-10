import { IF_OTHER_ISSUE } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { OutboundBuilder, OutboundMessage } from '../outbound-builder';
import { RowDraft } from '../outbound-rows';
import { OTHER_ISSUE } from '../rcv-tables';
import { relayDateTime } from './relay-time';
import { StockLedger, cancelRows, readLedger, stockDrafts } from './stock-ledger';

/** 무엇으로 나갔나 — ERP 수불유형과, 생산 소모면 그 ERP W/O. */
interface Purpose {
  movType: string;
  orderNo: string | null;
}

/**
 * 기타출고(`T_IF_RCV_OTHER_ISSUE_KO324`) — 창고에서 빠지기만 한 원장 거래 하나(`IF-OTHER-ISSUE-SEND`)를 품목마다 한 행으로.
 * 수불유형(2026-12-11 사용자 결정): W/O 출고·flowtrack 백플러시 I01 · W/O 마감 채움 I03 · 폐기 I96 ·
 * 재고조정 감소 — 정기 실사 차이 I91, 그 밖 I90.
 * - 보내지 않는다: 출하(제품출하가 따로 간다) · 공급사 반품 · 거래처로 나간 기타출고 · 재공창고에서 나간 것(반제품은 ERP 에 없다) ·
 *   ERP W/O 없는 W/O 의 소모(생산입고와 같다).
 * - 되돌린 거래는 원 거래 행마다 취소 행(C)이다.
 */
export function otherIssueBuilder(prisma: PrismaService): OutboundBuilder {
  return { interfaceCode: IF_OTHER_ISSUE, build: (message) => build(prisma, message) };
}

async function build(prisma: PrismaService, message: OutboundMessage): Promise<RowDraft[]> {
  const ledger = await readLedger(prisma, message);
  if (ledger.reversalOf !== null) return cancelRows(prisma, OTHER_ISSUE, IF_OTHER_ISSUE, ledger.reversalOf);
  if (ledger.reversed) return [];
  const lines = ledger.lines.flatMap((line) =>
    line.from !== null && line.to === null && line.from.typeCode !== 'IN_PROCESS' ? [{ ...line, from: line.from }] : [],
  );
  if (lines.length === 0) return [];
  const purpose = await purposeOf(prisma, ledger);
  if (purpose === null) return [];
  if (lines.some((line) => !line.inBaseUnit)) throw new Error(`원장 ${ledger.transactionNo} 의 단위가 품목 기본단위와 달라 환산이 필요하다`);

  return stockDrafts(
    OTHER_ISSUE,
    { documentNo: 'OTHRER_ISSUE_NO', qty: 'ISSUE_QTY' },
    'MI',
    ledger.id,
    {
      PLANT_CD: ledger.plantCode,
      // 기타출고의 이동유형은 MES 가 정할 값인데 소모는 이동이 아니다 — erp-mock 기본값(빈 값) 그대로.
      MOVE_TYPE: '',
      LOT_NO: '',
      LOT_SUB_NO: 0,
      ISSUE_DT: relayDateTime(ledger.occurredAt, ledger.timezone),
      COST_CD: null,
      REMARK: ledger.transactionNo.slice(0, 100),
    },
    lines.map((line) => ({
      document: { SL_CD: line.from.code, ERP_MOV_TYPE: purpose.movType, PRODT_ORDER_NO: purpose.orderNo },
      itemCode: line.itemCode,
      qty: line.qty,
    })),
  );
}

async function purposeOf(prisma: PrismaService, ledger: StockLedger): Promise<Purpose | null> {
  switch (ledger.typeCode) {
    case 'GOODS_ISSUE':
      return issuePurpose(prisma, ledger.sourceId);
    case 'CLOSE_FILL': {
      const adjustment = await prisma.work_order_close_adjustment.findUniqueOrThrow({
        where: { work_order_close_adjustment_id: ledger.sourceId },
        select: { work_order_id: true },
      });
      return consumption(prisma, adjustment.work_order_id, 'I03');
    }
    case 'INVENTORY_ADJUSTMENT': {
      const adjustment = await prisma.inventory_adjustment.findUniqueOrThrow({
        where: { inventory_adjustment_id: ledger.sourceId },
        select: { reason_code: true },
      });
      return { movType: adjustment.reason_code === 'COUNT_VARIANCE' ? 'I91' : 'I90', orderNo: null };
    }
    default:
      return null;
  }
}

async function issuePurpose(prisma: PrismaService, goodsIssueId: bigint): Promise<Purpose | null> {
  const issue = await prisma.goods_issue.findUniqueOrThrow({
    where: { goods_issue_id: goodsIssueId },
    select: { issue_type_code: true, destination_type_code: true, source_document_type_code: true, source_document_id: true },
  });
  if (issue.issue_type_code === 'OTHER') {
    // 도착지가 없으면 자체 폐기다(goods-issue-rules.ts). 거래처로 나간 것은 공급사 반품처럼 보내지 않는다.
    const scrapped = issue.destination_type_code === null || issue.destination_type_code === 'DISPOSAL_SITE';
    return scrapped ? { movType: 'I96', orderNo: null } : null;
  }
  if (issue.issue_type_code !== 'PRODUCTION') return null;
  const workOrderId = await issuedWorkOrder(prisma, issue.source_document_type_code, issue.source_document_id);
  return workOrderId === null ? null : consumption(prisma, workOrderId, 'I01');
}

/** 생산 출고가 어느 W/O 의 것인가 — 피킹(자재 출고요청)이나 flowtrack 실적(백플러시). */
async function issuedWorkOrder(prisma: PrismaService, sourceType: string, sourceId: bigint): Promise<bigint | null> {
  if (sourceType === 'PRODUCTION_RESULT') {
    const result = await prisma.production_result.findUniqueOrThrow({
      where: { production_result_id: sourceId },
      select: { work_order_id: true },
    });
    return result.work_order_id;
  }
  if (sourceType !== 'PICKING_ORDER') return null;
  const picking = await prisma.picking_order.findUniqueOrThrow({
    where: { picking_order_id: sourceId },
    select: { source_document_type_code: true, source_document_id: true },
  });
  if (picking.source_document_type_code !== 'MATERIAL_ISSUE_REQUEST') return null;
  const request = await prisma.material_issue_request.findUniqueOrThrow({
    where: { material_issue_request_id: picking.source_document_id },
    select: { work_order_id: true },
  });
  return request.work_order_id;
}

/** W/O 의 ERP W/O. 없으면 보낼 곳이 없다. 취소된 ERP W/O 면 보내지 않고 사람이 보게 남긴다(생산입고와 같다). */
async function consumption(prisma: PrismaService, workOrderId: bigint, movType: string): Promise<Purpose | null> {
  const workOrder = await prisma.work_order.findUniqueOrThrow({
    where: { work_order_id: workOrderId },
    select: { production_plan: { select: { production_order: { select: { erp_order_no: true, status_code: true } } } } },
  });
  const order = workOrder.production_plan?.production_order;
  if (order?.erp_order_no === null || order?.erp_order_no === undefined) return null;
  if (order.status_code === 'CANCELLED') throw new Error(`ERP W/O ${order.erp_order_no} 가 취소되어 자재 소모 송신을 보류했습니다.`);
  return { movType, orderNo: order.erp_order_no };
}
