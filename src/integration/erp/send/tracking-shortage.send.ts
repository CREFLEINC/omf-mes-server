import { Prisma } from '@prisma/client';

import { IF_OTHER_ISSUE, OutboxService, outboxMessageKey } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { OutboundMessage } from '../outbound-builder';
import { RowDraft } from '../outbound-rows';
import { OTHER_ISSUE } from '../rcv-tables';
import { relayDateTime } from './relay-time';
import { stockDrafts } from './stock-ledger';
import { consumption } from './work-order-consumption';

/** flowtrack 자재 차감에서 못 뺀 몫의 기타출고 송신 대상 — 전송 하나(사용자 결정 2026-12-22). */
export const SHORTAGE_SEND_TARGET = 'TRACKING_SHORTAGE';

/**
 * 못 뺀 몫을 기타출고 송신에 넣는다 — 자재 차감과 같은 트랜잭션에서. flowtrack 이 생산을 보냈으면 자재는 실제로 있었고 썼다:
 * MES 재고는 0 에서 멈추고 ERP 에는 BOM 대로 쓴 양 전부를 보낸다(사용자 결정 2026-12-22). 뺀 몫은 출고 전표 원장으로 따로 간다.
 */
export async function enqueueShortageSend(
  tx: Prisma.TransactionClient,
  outbox: OutboxService,
  input: { trackingTransmissionId: bigint; occurredAt: Date },
): Promise<void> {
  await outbox.enqueue(tx, {
    interfaceCode: IF_OTHER_ISSUE,
    messageKey: outboxMessageKey(IF_OTHER_ISSUE, `${SHORTAGE_SEND_TARGET}:${input.trackingTransmissionId}`),
    targetTypeCode: SHORTAGE_SEND_TARGET,
    targetId: input.trackingTransmissionId,
    payload: { occurredAt: input.occurredAt.toISOString() },
  });
}

/**
 * 전송 하나의 못 뺀 몫 — 품목·차감 창고마다 I01 한 행, 그 W/O 의 ERP W/O 번호, 출고 일시는 생산 시각(백플러시 출고와 같다).
 * 백플러시 출고처럼 재공창고에서 나간 것은 보내지 않고(반제품은 ERP 에 없다), 기본단위가 아니면 실패로 남긴다.
 */
export async function shortageRows(prisma: PrismaService, message: OutboundMessage): Promise<RowDraft[]> {
  const transmission = await prisma.tracking_transmission.findUniqueOrThrow({
    where: { tracking_transmission_id: message.targetId },
    select: {
      work_order: { select: { work_order_id: true, work_order_no: true } },
      plant: { select: { timezone_code: true } },
      tracking_transmission_shortage: {
        orderBy: { item_id: 'asc' },
        select: {
          shortage_qty: true, uom_id: true, item: { select: { item_code: true, base_uom_id: true } },
          warehouse: { select: { warehouse_code: true, warehouse_type_code: true, plant: { select: { plant_code: true } } } },
        },
      },
    },
  });
  const workOrder = transmission.work_order;
  if (workOrder === null) throw new Error(`flowtrack 전송 ${message.targetId} 에 W/O 가 없다`);
  const occurredAt = occurredAtOf(message.payload);
  if (occurredAt === null) throw new Error(`W/O ${workOrder.work_order_no} 의 부족분 송신에 생산 시각이 없다`);
  const lines = transmission.tracking_transmission_shortage.filter((line) => line.warehouse.warehouse_type_code !== 'IN_PROCESS');
  if (lines.length === 0) return [];
  const purpose = await consumption(prisma, workOrder.work_order_id, 'I01');
  if (purpose === null) return [];
  if (lines.some((line) => line.uom_id !== line.item.base_uom_id)) {
    throw new Error(`W/O ${workOrder.work_order_no} 의 자재 차감 부족분 단위가 품목 기본단위와 달라 환산이 필요하다`);
  }
  return stockDrafts(
    OTHER_ISSUE,
    { documentNo: 'OTHRER_ISSUE_NO', qty: 'ISSUE_QTY' },
    'MF',
    message.targetId,
    {
      MOVE_TYPE: '', LOT_NO: '', LOT_SUB_NO: 0, ISSUE_DT: relayDateTime(occurredAt, transmission.plant.timezone_code),
      COST_CD: null, REMARK: workOrder.work_order_no.slice(0, 100),
    },
    lines.map((line) => ({
      document: { PLANT_CD: line.warehouse.plant.plant_code, SL_CD: line.warehouse.warehouse_code, ERP_MOV_TYPE: purpose.movType, PRODT_ORDER_NO: purpose.orderNo },
      itemCode: line.item.item_code,
      qty: line.shortage_qty,
    })),
  );
}

function occurredAtOf(payload: Prisma.JsonValue): Date | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return typeof payload.occurredAt === 'string' ? new Date(payload.occurredAt) : null;
}
