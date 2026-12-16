import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import type { TerminalContext } from '../../auth/terminal-context';
import { ERROR_CODE, field, one } from '../../common/errors';
import { findInspectionPlanVersion } from '../../core/quality/inspection-plan-version';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { lotOqcJudgments } from './lot-oqc-judgment';
import { LotOqcBlockedCode, lotOqcBlocked } from './lot-oqc-rules';
import { OQC } from './oqc-lot-result';

export interface LotOqcStockView {
  warehouseId: number;
  warehouseCode: string;
  warehouseName: string;
  qty: number;
}

/** 계약 `LotOqcLookup`. */
export interface LotOqcLookupView {
  lotId: number;
  lotNo: string;
  lotStatusCode: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  uomCode: string;
  stocks: LotOqcStockView[];
  inspectionPlanVersionId: number | null;
  lastJudgment: { judgmentCode: string; resultNo: string; round: number; inspectedAt: string; lotNo: string } | null;
  blockedCode: LotOqcBlockedCode | null;
}

/** 생산 창고 OQC 스캔 조회(POP P-04-11 · 사용자 결정 2026-12-16) — 출하작업지시가 없어도 제품 창고의 LOT 을 검사한다. */
@Injectable()
export class LotOqcQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async lookup(lotNo: string, terminal: TerminalContext, now = new Date()): Promise<LotOqcLookupView> {
    if (lotNo.trim() === '') throw one(field('lotNo', ERROR_CODE.REQUIRED, 'LOT 번호가 필요합니다.'));
    const lot = await this.prisma.lot.findFirst({
      where: { plant_id: terminal.plantId, lot_no: lotNo.trim() },
      select: {
        lot_id: true, lot_no: true, lot_type_code: true, status_code: true, item_id: true,
        item: { select: { item_code: true, item_name: true } }, uom: { select: { uom_code: true } },
        plant: { select: { timezone_code: true } },
        lot_hold: { where: { released_at: null }, select: { lot_hold_id: true }, take: 1 },
      },
    });
    if (lot === null) throw new NotFoundException('이 공장의 LOT 이 아닙니다.');
    const [stocks, picked, judgments, planVersionId] = await Promise.all([
      productStocks(this.prisma, terminal.plantId, lot.lot_id),
      this.prisma.shipment_request_lot.count({ where: { lot_id: lot.lot_id, status_code: 'PICKED' } }),
      lotOqcJudgments(this.prisma, [lot.lot_id]),
      findInspectionPlanVersion(this.prisma, OQC, Number(lot.item_id), localDate(now, lot.plant.timezone_code)),
    ]);
    const last = judgments.get(lot.lot_id) ?? null;
    return {
      lotId: Number(lot.lot_id), lotNo: lot.lot_no, lotStatusCode: lot.status_code,
      itemId: Number(lot.item_id), itemCode: lot.item.item_code, itemName: lot.item.item_name, uomCode: lot.uom.uom_code,
      stocks,
      inspectionPlanVersionId: planVersionId === null ? null : Number(planVersionId),
      lastJudgment: last === null ? null : {
        judgmentCode: last.judgmentCode, resultNo: last.resultNo, round: last.round, inspectedAt: last.inspectedAt.toISOString(), lotNo: last.lotNo,
      },
      blockedCode: lotOqcBlocked({
        lotTypeCode: lot.lot_type_code, lotStatusCode: lot.status_code, lastJudgmentCode: last?.judgmentCode ?? null,
        openHold: lot.lot_hold.length > 0, picked: picked > 0, stocked: stocks.length > 0, planFound: planVersionId !== null,
      }),
    };
  }
}

/** 그 공장 제품 창고(불량창고 제외)의 LOT 재고 — 창고마다 합. 영업·생산 창고를 가르는 값이 없어 제품 창고를 모두 본다. */
async function productStocks(db: Pick<Prisma.TransactionClient, '$queryRaw'>, plantId: bigint, lotId: bigint): Promise<LotOqcStockView[]> {
  const rows = await db.$queryRaw<{ warehouse_id: bigint; warehouse_code: string; warehouse_name: string; qty: Prisma.Decimal }[]>`
    SELECT w.warehouse_id, w.warehouse_code, w.warehouse_name, SUM(b.on_hand_qty) AS qty
      FROM inventory.inventory_balance b
      JOIN mdm.warehouse w ON w.warehouse_id = b.warehouse_id
     WHERE b.lot_id = ${lotId} AND b.plant_id = ${plantId} AND b.on_hand_qty > 0 AND b.inventory_status_code <> 'IN_TRANSIT'
       AND w.warehouse_type_code = 'PRODUCT' AND NOT w.is_defect
     GROUP BY w.warehouse_id, w.warehouse_code, w.warehouse_name
     ORDER BY w.warehouse_code`;
  return rows.map((row) => ({
    warehouseId: Number(row.warehouse_id), warehouseCode: row.warehouse_code, warehouseName: row.warehouse_name, qty: Number(row.qty),
  }));
}
