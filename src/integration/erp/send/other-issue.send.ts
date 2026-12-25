import { CONSUMPTION_SEND_TARGET } from '../../../core/inventory-posting';
import { IF_OTHER_ISSUE } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { OutboundBuilder, OutboundMessage } from '../outbound-builder';
import { RowDraft } from '../outbound-rows';
import { OTHER_ISSUE } from '../rcv-tables';
import { ofIncomingRejection } from './incoming-rejection';
import { fromErpWarehouse, lastReceivedAt } from './produced-stock';
import { relayDateTime } from './relay-time';
import { StockLedger, cancelRows, readLedger, stockDrafts } from './stock-ledger';
import { SHORTAGE_SEND_TARGET, shortageRows } from './tracking-shortage.send';
import { Purpose, consumption, finalConsumptionRows, sentPerIssue } from './work-order-consumption';

/** 이동 중 분실 원장 유형 — 물류 도메인 상수(`movement-difference.service.ts`)와 같은 값이다. */
const IN_TRANSIT_LOSS = 'IN_TRANSIT_LOSS';

/** W/O 가 쓴 것 — 출고 · 마감 채움. */
const CONSUMED: readonly string[] = ['I01', 'I03'];

/**
 * 기타출고(`T_IF_RCV_OTHER_ISSUE_KO324`) — 창고에서 빠지기만 한 원장 거래 하나(`IF-OTHER-ISSUE-SEND`)를 품목마다 한 행으로.
 * 수불유형(2026-12-11 사용자 결정): W/O 출고·flowtrack 백플러시(못 뺀 몫 포함 · `tracking-shortage.send.ts`) I01 · W/O 마감 채움 I03 · 폐기 I96 ·
 * 재고조정 감소 — 정기 실사 차이 I91, 그 밖 I90.
 * - W/O 피킹 출고는 W/O 최종 마감 때 실제 소모로 한 번 보낸다(대상 W/O · 2026-12-14 사용자 결정 · `work-order-consumption.ts`).
 *   취소된 W/O 는 정산한 폐기분을 I96 으로 보낸다.
 *   출고 때 이미 보낸 W/O 만 끝까지 출고 때 보낸다.
 * - 보내지 않는다: 출하(제품출하가 따로 간다) · 공급사 반품 · 거래처로 나간 기타출고 · 재공창고에서 투입한 반제품(ERP 에 없다) ·
 *   ERP W/O 없는 W/O 의 소모(생산입고와 같다) · 수입검사 불합격 자재의 폐기(구매입고가 나간 적 없는 재고다 · `incoming-rejection.ts`).
 * - 재공창고에서 폐기하거나 조정한 제품은 ERP W/O 의 창고에서 뺀다(`produced-stock.ts`).
 * - 되돌린 거래는 원 거래 행마다 취소 행(C)이다.
 * - 이동 중 파손 · 분실 I90 — 하루 합산 이동이면 보낸 창고에서 뺀다(`lossSender`).
 */
export function otherIssueBuilder(prisma: PrismaService): OutboundBuilder {
  return { interfaceCode: IF_OTHER_ISSUE, build: (message) => build(prisma, message) };
}

async function build(prisma: PrismaService, message: OutboundMessage): Promise<RowDraft[]> {
  if (message.targetTypeCode === CONSUMPTION_SEND_TARGET) return finalConsumptionRows(prisma, message.targetId);
  if (message.targetTypeCode === SHORTAGE_SEND_TARGET) return shortageRows(prisma, message);
  const ledger = await readLedger(prisma, message);
  if (ledger.reversalOf !== null) return cancelRows(prisma, OTHER_ISSUE, IF_OTHER_ISSUE, ledger.reversalOf);
  if (ledger.reversed) return [];
  const leaving = ledger.lines.filter((line) => line.from !== null && line.to === null);
  if (leaving.length === 0) return [];
  const purpose = await purposeOf(prisma, ledger);
  if (purpose === null) return [];
  const lines = await fromErpWarehouse(
    prisma, CONSUMED.includes(purpose.movType) ? leaving.filter((line) => line.from?.typeCode !== 'IN_PROCESS') : leaving,
  );
  if (lines.length === 0) return [];
  if (lines.some((line) => !line.inBaseUnit)) throw new Error(`원장 ${ledger.transactionNo} 의 단위가 품목 기본단위와 달라 환산이 필요하다`);
  const sender = ledger.typeCode === IN_TRANSIT_LOSS ? await lossSender(prisma, ledger.sourceId) : null;

  const notBefore = lastReceivedAt(lines);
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
      document: { SL_CD: sender ?? line.from.code, ERP_MOV_TYPE: purpose.movType, PRODT_ORDER_NO: purpose.orderNo },
      itemCode: line.itemCode,
      qty: line.qty,
    })),
  ).map((draft) => ({ ...draft, notBefore }));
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
    // 이동 중 파손 · 분실 — 재고 조정 결재로 뺀 감소다.
    case IN_TRANSIT_LOSS:
      return { movType: 'I90', orderNo: null };
    default:
      return null;
  }
}

/**
 * 이동 중 분실을 뺄 ERP 창고 — 하루 합산 이동이면 보낸 창고다(ERP 는 받은 양만 옮겨 남은 양이 아직 보낸 창고에 있다 · 사용자 결정
 * 2026-12-21). 반출 때 이미 보낸 이동이면 null — 원장 그대로 받을 창고에서 뺀다.
 */
async function lossSender(prisma: PrismaService, resolutionId: bigint): Promise<string | null> {
  const resolution = await prisma.in_transit_resolution.findUniqueOrThrow({
    where: { in_transit_resolution_id: resolutionId },
    select: {
      goods_issue_line: { select: { goods_issue: { select: { warehouse: { select: { warehouse_code: true } } } } } },
      stock_transfer_line: {
        select: { stock_transfer: { select: { erp_move_daily: true, warehouse_stock_transfer_from_warehouse_idTowarehouse: { select: { warehouse_code: true } } } } },
      },
    },
  });
  if (resolution.goods_issue_line !== null) return resolution.goods_issue_line.goods_issue.warehouse.warehouse_code;
  const transfer = resolution.stock_transfer_line?.stock_transfer;
  return transfer?.erp_move_daily === true ? transfer.warehouse_stock_transfer_from_warehouse_idTowarehouse.warehouse_code : null;
}

async function issuePurpose(prisma: PrismaService, goodsIssueId: bigint): Promise<Purpose | null> {
  const issue = await prisma.goods_issue.findUniqueOrThrow({
    where: { goods_issue_id: goodsIssueId },
    select: { issue_type_code: true, destination_type_code: true, source_document_type_code: true, source_document_id: true },
  });
  if (issue.issue_type_code === 'OTHER') {
    // 도착지가 없으면 자체 폐기다(goods-issue-rules.ts). 거래처로 나간 것은 공급사 반품처럼 보내지 않는다.
    const scrapped = issue.destination_type_code === null || issue.destination_type_code === 'DISPOSAL_SITE';
    if (!scrapped) return null;
    const byDecision = issue.source_document_type_code === 'DISPOSITION_DECISION' ? issue.source_document_id : null;
    return (await ofIncomingRejection(prisma, byDecision)) ? null : { movType: 'I96', orderNo: null };
  }
  if (issue.issue_type_code !== 'PRODUCTION') return null;
  const workOrderId = await issuedWorkOrder(prisma, issue.source_document_type_code, issue.source_document_id);
  if (workOrderId === null) return null;
  // 피킹 출고는 최종 마감 때 보낸다 — 출고 때 이미 보낸 W/O 만 출고 때 계속 보낸다. 백플러시는 실적이라 그대로다.
  if (issue.source_document_type_code === 'PICKING_ORDER' && !(await sentPerIssue(prisma, [workOrderId])).has(workOrderId)) return null;
  return consumption(prisma, workOrderId, 'I01');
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
