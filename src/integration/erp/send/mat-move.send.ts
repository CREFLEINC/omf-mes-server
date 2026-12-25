import { CONSUMPTION_SEND_TARGET } from '../../../core/inventory-posting';
import { IF_MAT_MOVE } from '../../../core/outbox';
import { PrismaService } from '../../../prisma/prisma.service';
import { MOVE_DAY_TARGET } from '../move-day/move-day-close';
import { moveDayRows } from '../move-day/move-day-rows';
import { OutboundBuilder, OutboundMessage } from '../outbound-builder';
import { RowDraft } from '../outbound-rows';
import { MAT_MOVE } from '../rcv-tables';
import { ofIncomingRejection } from './incoming-rejection';
import { fromErpWarehouse, lastReceivedAt } from './produced-stock';
import { sentWarehouses } from './received-move';
import { relayDateTime } from './relay-time';
import { cancelRows, moveTypeOf, readLedger, stockDrafts } from './stock-ledger';
import { finalReturnMoveRows } from './work-order-consumption';

/**
 * 재고이동(`T_IF_RCV_MAT_MOVE_KO324`) — 다른 창고로 옮긴 원장 거래 하나(`IF-MAT-MOVE-SEND`)를 품목마다 한 행으로.
 * 수불유형(2026-12-11 사용자 결정): 자재창고 → 생산창고(창고 보충 출고) T02, 그 밖의 창고 간 이동(재고이동 반출 · 다른 창고로
 * 보내는 출고 · 불량 재등록) T01. 창고 유형은 사람이 정한 MES 창고 유형이다. 공장이 다른 창고로 가면 T21(2026-12-24).
 * - 재공창고에서 나간 제품과 ERP W/O 의 창고가 아닌 곳으로 넣은 제품 입고는 ERP W/O 의 창고에서 나간 것으로 보낸다(`produced-stock.ts`).
 * - 수입검사 불합격 자재의 재등록은 보내지 않는다(구매입고가 나간 적 없는 재고다 · `incoming-rejection.ts`).
 * - 이동유형(MOVE_TYPE)은 MES 가 정할 값이다 — 창고간이동 '1'(erp-mock 기본값). 품목은 바뀌지 않아 도착 품목은 빈 값.
 * - 되돌린 거래는 원 거래 행마다 취소 행(C)이다.
 * - 자재 창고 ↔ 생산 창고 이동 · 공장이 다른 재고 이동은 받은 거래가 받은 양을 보낸다(사용자 결정 2026-12-21). 그 송신을 넣기
 *   전 버전에서 받은 것은 하루 합산(대상 MOVE_DAY · `move-day-rows.ts`)으로 나간다.
 * - W/O 최종 마감이 넣은 송신(대상 W/O)은 나간 창고가 아닌 창고로 반납한 양이다(`work-order-consumption.ts` · 2026-12-14 사용자 결정).
 */
export function matMoveBuilder(prisma: PrismaService): OutboundBuilder {
  return { interfaceCode: IF_MAT_MOVE, build: (message) => build(prisma, message) };
}

async function build(prisma: PrismaService, message: OutboundMessage): Promise<RowDraft[]> {
  if (message.targetTypeCode === CONSUMPTION_SEND_TARGET) return finalReturnMoveRows(prisma, message.targetId);
  if (message.targetTypeCode === MOVE_DAY_TARGET) return moveDayRows(prisma, message.targetId);
  const ledger = await readLedger(prisma, message);
  if (ledger.reversalOf !== null) return cancelRows(prisma, MAT_MOVE, IF_MAT_MOVE, ledger.reversalOf);
  if (ledger.reversed) return [];
  const sent = await sentWarehouses(prisma, ledger.lines);
  const moved = await fromErpWarehouse(
    prisma, ledger.lines.filter(({ to }) => to !== null).map((line) => ({ ...line, from: sent.get(line.id) ?? line.from })),
  );
  const lines = moved.flatMap(({ to, ...line }) => (to !== null && line.from.id !== to.id ? [{ ...line, to }] : []));
  if (lines.length === 0) return [];
  if (ledger.sourceTypeCode === 'STOCK_TRANSFER') {
    const transfer = await prisma.stock_transfer.findUnique({ where: { stock_transfer_id: ledger.sourceId }, select: { disposition_decision_id: true } });
    if (await ofIncomingRejection(prisma, transfer?.disposition_decision_id ?? null)) return [];
  }
  if (lines.some((line) => !line.inBaseUnit)) throw new Error(`원장 ${ledger.transactionNo} 의 단위가 품목 기본단위와 달라 환산이 필요하다`);

  const notBefore = lastReceivedAt(lines);
  return stockDrafts(
    MAT_MOVE,
    { documentNo: 'MAT_MOVE_NO', qty: 'MOVE_QTY' },
    'MM',
    ledger.id,
    {
      MOVE_TYPE: '1',
      MOVE_DT: relayDateTime(ledger.occurredAt, ledger.timezone),
      LOT_NO: '',
      LOT_SUB_NO: 0,
      TO_ITEM_CD: '',
    },
    lines.map((line) => ({
      document: {
        PLANT_CD: line.from.plantCode,
        FROM_SL_CD: line.from.code,
        TO_PLANT_CD: line.to.plantCode,
        TO_SL_CD: line.to.code,
        ERP_MOV_TYPE: moveTypeOf(line.from, line.to),
      },
      itemCode: line.itemCode,
      qty: line.qty,
    })),
  ).map((draft) => ({ ...draft, notBefore }));
}
