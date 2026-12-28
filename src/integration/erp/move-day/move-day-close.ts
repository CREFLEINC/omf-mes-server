import { Prisma } from '@prisma/client';

import { IF_MAT_MOVE, OutboxService, outboxMessageKey } from '../../../core/outbox';
import { localDate, timeOfColumn, zonedToUtc } from '../../../planning/production-plan/plan-window';
import { PrismaService } from '../../../prisma/prisma.service';

/** 하루 합산 송신 메시지의 대상 — `erp_move_day` 한 장. */
export const MOVE_DAY_TARGET = 'MOVE_DAY';

const MIDNIGHT = '00:00:00';
const DAY_MS = 24 * 60 * 60 * 1000;

/** 그 공장이 마지막으로 하루를 닫은 때. `date` 날 `at` 에 닫았으면 `date` 앞의 업무일이 닫혔다. */
export interface Cutoff {
  date: string;
  at: Date;
}

/**
 * 하루는 다음 날 그 공장의 자정을 넘는 교대가 끝나는 시각에 닫는다(없으면 자정 · 사용자 결정 2026-12-21) — 야간조가 아직
 * 받는 수령을 빠뜨리지 않는다. `now` 까지 지나간 마지막 마감.
 */
export function lastCutoff(now: Date, timezone: string, closeTime: string): Cutoff {
  const today = localDate(now, timezone);
  const at = zonedToUtc(today, closeTime, timezone);
  if (at.getTime() <= now.getTime()) return { date: today, at };
  const yesterday = new Date(new Date(`${today}T00:00:00.000Z`).getTime() - DAY_MS).toISOString().slice(0, 10);
  return { date: yesterday, at: zonedToUtc(yesterday, closeTime, timezone) };
}

/** 묶을 원장 줄 — 열쇠는 공장 · 수령 업무일 · 보낸 창고 · 받은 창고. */
interface Candidate {
  line_id: bigint;
  day: Date;
  from_wh: bigint;
  to_wh: bigint;
}

/**
 * 자재 창고 ↔ 생산 창고 이동의 ERP 하루 합산(이동 중 재고 · 사용자 결정 2026-12-21). 공장마다 하루에 한 번, 닫힌 업무일의
 * 받은 원장 줄을 열쇠마다 한 장(`erp_move_day`)으로 묶어 재고이동 송신에 넣는다.
 * - 받은 줄: 이동 중 출고의 수령(수령 원장은 이동 중 출고에만 있다) · 하루 합산 재고 이동(`stock_transfer.erp_move_daily`)의 도착.
 * - 받은 뒤 취소한 수령(되돌림 줄)은 원 수령 업무일의 다음 회차에 들어간다. 아직 묶지 않은 수령과 그 취소는 같은 회차에 들어가 합이 0 이다.
 * - 마감 뒤에 들어온 줄은 그 날짜가 닫혔어도 다음 마감까지 기다린다 — 열쇠마다 하루 한 번이다.
 * - 이제 받은 거래마다 송신을 넣는다(`PostingInput.erpMove`) — 그 송신이 있는 거래는 여기서 묶지 않는다. 그 전 버전에서 받은 줄과 그 취소만 남는다.
 * 실행기가 회차마다 부르지만 공장마다 마감이 지난 첫 회차에만 묶는다(`closedAt`). 다시 떠도 같은 줄은 한 번만 들어간다(`uq_erp_move_day_line_transaction`).
 */
export class MoveDayCloser {
  private readonly closedAt = new Map<bigint, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  /** 새로 만든 장 수. */
  async close(now: Date): Promise<number> {
    const plants = await this.prisma.plant.findMany({
      select: { plant_id: true, timezone_code: true, shift: { where: { crosses_midnight: true, is_active: true }, select: { end_time: true } } },
    });
    let made = 0;
    for (const plant of plants) {
      const closeTime = plant.shift.map((shift) => timeOfColumn(shift.end_time)).sort().at(-1) ?? MIDNIGHT;
      const cutoff = lastCutoff(now, plant.timezone_code, closeTime);
      if ((this.closedAt.get(plant.plant_id) ?? 0) >= cutoff.at.getTime()) continue;
      made += await this.closePlant(plant.plant_id, cutoff);
      this.closedAt.set(plant.plant_id, cutoff.at.getTime());
    }
    return made;
  }

  /**
   * ⛔ `origin` · `reversed` 의 MATERIALIZED 를 빼지 않는다 — 한데 이으면 원장 줄끼리 `line_no` 만으로 먼저 짝짓는 계획이 골라져
   * 30초 제한을 넘긴다(현장 2026-12-28 · 원장 줄 5천에서).
   */
  private async closePlant(plantId: bigint, cutoff: Cutoff): Promise<number> {
    const candidates = await this.prisma.$queryRaw<Candidate[]>`
      WITH received AS (
        SELECT l.inventory_transaction_line_id AS line_id, l.business_date AS day, o.from_warehouse_id AS from_wh, l.to_warehouse_id AS to_wh
          FROM logistics.shopfloor_receipt_line srl
          JOIN inventory.inventory_transaction_line l ON l.inventory_transaction_line_id = srl.inventory_transaction_line_id
          JOIN logistics.goods_issue_line gil ON gil.goods_issue_line_id = srl.goods_issue_line_id
          JOIN inventory.inventory_transaction_line o ON o.inventory_transaction_line_id = gil.inventory_transaction_line_id
        UNION ALL
        SELECT l.inventory_transaction_line_id, l.business_date, st.from_warehouse_id, st.to_warehouse_id
          FROM logistics.stock_transfer_line stl
          JOIN logistics.stock_transfer st ON st.stock_transfer_id = stl.stock_transfer_id AND st.erp_move_daily
          JOIN inventory.inventory_transaction_line l ON l.inventory_transaction_line_id = stl.receipt_transaction_line_id
      ), origin AS MATERIALIZED (
        SELECT r.day, r.from_wh, r.to_wh, ol.inventory_transaction_id AS tx_id, ol.business_date AS tx_day, ol.line_no
          FROM received r
          JOIN inventory.inventory_transaction_line ol ON ol.inventory_transaction_line_id = r.line_id
      ), reversed AS MATERIALIZED (
        SELECT o.day, o.from_wh, o.to_wh, o.line_no, rt.inventory_transaction_id AS tx_id, rt.business_date AS tx_day
          FROM origin o
          JOIN inventory.inventory_transaction rt
            ON rt.reversal_of_transaction_id = o.tx_id AND rt.reversal_of_business_date = o.tx_day
      ), lines AS (
        SELECT r.line_id, r.day, r.from_wh, r.to_wh, l.created_at FROM received r
          JOIN inventory.inventory_transaction_line l ON l.inventory_transaction_line_id = r.line_id
        UNION ALL
        SELECT rl.inventory_transaction_line_id, v.day, v.from_wh, v.to_wh, rl.created_at
          FROM reversed v
          JOIN inventory.inventory_transaction_line rl
            ON rl.inventory_transaction_id = v.tx_id AND rl.business_date = v.tx_day AND rl.line_no = v.line_no
      )
      SELECT c.line_id, c.day, c.from_wh, c.to_wh
        FROM lines c
        JOIN mdm.warehouse tw ON tw.warehouse_id = c.to_wh
       WHERE tw.plant_id = ${plantId}
         AND c.day < ${cutoff.date}::date AND c.created_at < ${cutoff.at}
         AND NOT EXISTS (SELECT 1 FROM integration.erp_move_day_line d WHERE d.inventory_transaction_line_id = c.line_id)
         AND NOT EXISTS (
           SELECT 1 FROM inventory.inventory_transaction_line l
             JOIN integration.integration_message m ON m.message_key = ${`${IF_MAT_MOVE}:`} || l.inventory_transaction_id
            WHERE l.inventory_transaction_line_id = c.line_id)
       ORDER BY c.day, c.from_wh, c.to_wh, c.line_id`;

    const groups = new Map<string, Candidate[]>();
    for (const row of candidates) {
      const key = `${row.day.toISOString().slice(0, 10)}:${row.from_wh}:${row.to_wh}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const rows of groups.values()) await this.makeDay(plantId, rows);
    return groups.size;
  }

  private async makeDay(plantId: bigint, rows: readonly Candidate[]): Promise<void> {
    const [{ day, from_wh: fromWarehouseId, to_wh: toWarehouseId }] = rows;
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const key = { plant_id: plantId, business_date: day, from_warehouse_id: fromWarehouseId, to_warehouse_id: toWarehouseId };
      const last = await tx.erp_move_day.aggregate({ where: key, _max: { round_no: true } });
      const created = await tx.erp_move_day.create({ data: { ...key, round_no: (last._max.round_no ?? 0) + 1 }, select: { erp_move_day_id: true } });
      await tx.erp_move_day_line.createMany({
        data: rows.map((row) => ({ erp_move_day_id: created.erp_move_day_id, inventory_transaction_line_id: row.line_id })),
      });
      await this.outbox.enqueue(tx, {
        interfaceCode: IF_MAT_MOVE,
        messageKey: outboxMessageKey(IF_MAT_MOVE, `${MOVE_DAY_TARGET}:${created.erp_move_day_id}`),
        targetTypeCode: MOVE_DAY_TARGET,
        targetId: created.erp_move_day_id,
        payload: {},
      });
    });
  }
}
