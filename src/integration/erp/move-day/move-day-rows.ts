import { Prisma } from '@prisma/client';

import { IF_MAT_MOVE, outboxMessageKey } from '../../../core/outbox';
import { zonedToUtc } from '../../../planning/production-plan/plan-window';
import { PrismaService } from '../../../prisma/prisma.service';
import { OutboundRows, RowDraft } from '../outbound-rows';
import { MAT_MOVE } from '../rcv-tables';
import { relayDateTime } from '../send/relay-time';
import { moveTypeOf, stockDrafts } from '../send/stock-ledger';
import { MOVE_DAY_TARGET } from './move-day-close';

const ZERO = new Prisma.Decimal(0);

/** 하루 합산 한 장의 송신 키. */
export const moveDayMessageKey = (moveDayId: bigint): string => outboxMessageKey(IF_MAT_MOVE, `${MOVE_DAY_TARGET}:${moveDayId}`);

/**
 * 하루 합산 한 장(`erp_move_day`)을 재고이동(`T_IF_RCV_MAT_MOVE_KO324`) 행으로(사용자 결정 2026-12-21). ERP 에는 열쇠
 * (공장 · 수령 업무일 · 보낸 창고 · 받은 창고)와 품목마다 살아 있는 행이 하나다 — 이 회차에 줄이 든 품목만 다시 낸다:
 * 앞 회차가 낸 그 품목 행을 취소 행(C)으로 지우고, 이 회차까지의 하루 합계가 0 보다 크면 그 양으로 새 행을 낸다.
 * 받은 줄은 더하고 수령 취소(되돌림 줄)는 뺀다. 앞 회차가 아직 안 나갔으면 실행기가 이 회차를 잡지 않는다(`erp-send.runner`).
 * 수불유형: 자재 창고 → 생산 창고 T02, 생산 창고 → 자재 창고 T01, 공장이 다른 창고 사이 T21. 이동일은 수령 업무일(받은 공장 현지 0시).
 */
export async function moveDayRows(prisma: PrismaService, moveDayId: bigint): Promise<RowDraft[]> {
  const day = await prisma.erp_move_day.findUniqueOrThrow({
    where: { erp_move_day_id: moveDayId },
    include: { plant: { select: { plant_code: true, timezone_code: true } } },
  });
  const rounds = await prisma.erp_move_day.findMany({
    where: {
      plant_id: day.plant_id, business_date: day.business_date, from_warehouse_id: day.from_warehouse_id,
      to_warehouse_id: day.to_warehouse_id, round_no: { lte: day.round_no },
    },
    orderBy: { round_no: 'asc' },
    select: {
      erp_move_day_id: true,
      erp_move_day_line: {
        select: {
          inventory_transaction_line: {
            select: {
              qty: true, uom_id: true,
              item: { select: { item_code: true, base_uom_id: true } },
              inventory_transaction: { select: { transaction_no: true, reversal_of_transaction_id: true } },
            },
          },
        },
      },
    },
  });

  const totals = new Map<string, Prisma.Decimal>();
  const touched = new Set<string>();
  for (const round of rounds) {
    for (const { inventory_transaction_line: line } of round.erp_move_day_line) {
      if (line.uom_id !== line.item.base_uom_id) {
        throw new Error(`원장 ${line.inventory_transaction.transaction_no} 의 단위가 품목 기본단위와 달라 환산이 필요하다`);
      }
      const signed = line.inventory_transaction.reversal_of_transaction_id === null ? line.qty : line.qty.negated();
      totals.set(line.item.item_code, (totals.get(line.item.item_code) ?? ZERO).plus(signed));
      if (round.erp_move_day_id === moveDayId) touched.add(line.item.item_code);
    }
  }

  const sent = new OutboundRows(prisma);
  const cancels: RowDraft[] = [];
  for (const round of rounds.filter((row) => row.erp_move_day_id !== moveDayId)) {
    for (const row of await sent.uncancelledOf(moveDayMessageKey(round.erp_move_day_id))) {
      if (row.tableName === MAT_MOVE.name && touched.has(String(row.values.ITEM_CD))) cancels.push({ table: MAT_MOVE, values: row.values, cancels: row });
    }
  }

  const pieces = [...touched].sort().flatMap((itemCode) => {
    const qty = totals.get(itemCode) ?? ZERO;
    if (qty.isNegative()) throw new Error(`하루 합산 ${moveDayId} 의 품목 ${itemCode} 합계가 음수다(${qty.toFixed()})`);
    return qty.isZero() ? [] : [{ itemCode, qty }];
  });
  if (pieces.length === 0) return cancels;

  const warehouses = new Map((await prisma.warehouse.findMany({
    where: { warehouse_id: { in: [day.from_warehouse_id, day.to_warehouse_id] } },
    select: { warehouse_id: true, warehouse_code: true, warehouse_type_code: true, plant: { select: { plant_code: true } } },
  })).map((row) => [row.warehouse_id, row]));
  const from = warehouses.get(day.from_warehouse_id);
  const to = warehouses.get(day.to_warehouse_id);
  if (from === undefined || to === undefined) throw new Error(`하루 합산 ${moveDayId} 의 창고가 없다`);
  const businessDate = day.business_date.toISOString().slice(0, 10);

  const document = {
    FROM_SL_CD: from.warehouse_code,
    TO_PLANT_CD: to.plant.plant_code,
    TO_SL_CD: to.warehouse_code,
    ERP_MOV_TYPE: moveTypeOf(
      { typeCode: from.warehouse_type_code, plantCode: from.plant.plant_code },
      { typeCode: to.warehouse_type_code, plantCode: to.plant.plant_code },
    ),
  };
  return [
    ...cancels,
    ...stockDrafts(
      MAT_MOVE,
      { documentNo: 'MAT_MOVE_NO', qty: 'MOVE_QTY' },
      'MD',
      moveDayId,
      {
        // 한 장의 공장은 받은 창고의 공장이다 — 공장이 다른 이동은 보낸 공장이 전표의 공장이다.
        PLANT_CD: from.plant.plant_code,
        MOVE_TYPE: '1',
        MOVE_DT: relayDateTime(zonedToUtc(businessDate, '00:00:00', day.plant.timezone_code), day.plant.timezone_code),
        LOT_NO: '',
        LOT_SUB_NO: 0,
        TO_ITEM_CD: '',
      },
      pieces.map((piece) => ({ document, ...piece })),
    ),
  ];
}
