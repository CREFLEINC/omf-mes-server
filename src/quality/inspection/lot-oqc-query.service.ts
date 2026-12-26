import { Injectable, NotFoundException } from '@nestjs/common';

import type { TerminalContext } from '../../auth/terminal-context';
import { ERROR_CODE, field, one } from '../../common/errors';
import { productionRootOf } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { LotOqcCancelBlockedCode, lotOqcCancelBlocked } from './lot-oqc-cancel-rules';
import { lotOqcState } from './lot-oqc-facts';
import { LotOqcJudgment } from './lot-oqc-judgment';
import { openDefectPools } from './lot-oqc-open-defect-pool';
import { LotOqcLocationView, LotOqcRemovalBlockedCode, locationView, lotOqcRemovalFacts } from './lot-oqc-removal-facts';
import { LOT_OQC_REMOVAL_SELECT, LotOqcGivenView, LotOqcRemovalView, lotOqcGivenTo, lotOqcRemovalView } from './lot-oqc-removal-view';
import { LotOqcBlockedCode } from './lot-oqc-rules';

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
  itemSpec: string | null;
  uomCode: string;
  stocks: LotOqcStockView[];
  /** 제품 입고 전 수량 — 아직 제품 창고에 넣지 않은 양. */
  receivableQty: number;
  /** LOT 을 만든 W/O — 나눈 LOT 이면 원래 LOT 의 W/O. 뺀 불량은 이 W/O 마다 모은다. */
  workOrderNo: string | null;
  inspectionPlanVersionId: number | null;
  lastJudgment: ({
    judgmentCode: string; inspectionResultId: number; resultNo: string; round: number; inspectedAt: string; lotNo: string;
    cancelBlockedCode: LotOqcCancelBlockedCode | null; givenTo: LotOqcGivenView[];
  } & LotOqcRemovalView) | null;
  blockedCode: LotOqcBlockedCode | null;
  /** 불량을 뺄 수 있는 자리 — `removalBlockedCode` 가 있으면 빈 배열. */
  removalLocations: LotOqcLocationView[];
  /** 그 자리에서 빼면 들어갈 불량 LOT — 없는 자리는 새로 만든다. */
  openDefectLots: { locationId: number; lotId: number; lotNo: string; totalQty: number }[];
  removalBlockedCode: LotOqcRemovalBlockedCode | null;
}

/** 생산 창고 OQC 스캔 조회(POP P-04-11 · 사용자 결정 2026-12-16) — 출하작업지시가 없어도 제품 창고의 LOT 을 검사한다. */
@Injectable()
export class LotOqcQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async lookup(lotNo: string, terminal: TerminalContext, now = new Date()): Promise<LotOqcLookupView> {
    if (lotNo.trim() === '') throw one(field('lotNo', ERROR_CODE.REQUIRED, 'LOT 번호가 필요합니다.'));
    const state = await lotOqcState(this.prisma, terminal.plantId, { lot_no: lotNo.trim() }, now);
    if (state === null) throw new NotFoundException('이 공장의 LOT 이 아닙니다.');
    const { lot, planVersionId } = state;
    const [lastJudgment, removal, roots] = await Promise.all([
      this.lastJudgment(state.last), lotOqcRemovalFacts(this.prisma, terminal, lot, state.withDefect), productionRootOf(this.prisma, [lot.lot_id]),
    ]);
    const workOrderId = roots.get(lot.lot_id)?.workOrderId ?? null;
    const [workOrder, pools] = workOrderId === null ? [null, []] : await Promise.all([
      this.prisma.work_order.findUnique({ where: { work_order_id: workOrderId }, select: { work_order_no: true } }),
      openDefectPools(this.prisma, { workOrderId, itemId: lot.item_id, uomId: lot.uom_id }, removal.locations.map((row) => row.locationId)),
    ]);
    return {
      lotId: Number(lot.lot_id), lotNo: lot.lot_no, lotStatusCode: lot.status_code,
      itemId: Number(lot.item_id), itemCode: lot.item.item_code, itemName: lot.item.item_name, itemSpec: lot.item.erp_spec, uomCode: lot.uom.uom_code,
      stocks: state.stocks.map((row) => ({
        warehouseId: Number(row.warehouse_id), warehouseCode: row.warehouse_code, warehouseName: row.warehouse_name, qty: Number(row.qty),
      })),
      receivableQty: state.preReceiptQty.toNumber(), workOrderNo: workOrder?.work_order_no ?? null,
      inspectionPlanVersionId: planVersionId === null ? null : Number(planVersionId),
      lastJudgment, blockedCode: state.blocked, removalLocations: removal.locations.map(locationView),
      openDefectLots: pools.map((row) => ({ locationId: Number(row.locationId), lotId: Number(row.lotId), lotNo: row.lotNo, totalQty: row.totalQty.toNumber() })),
      removalBlockedCode: removal.blocked,
    };
  }

  private async lastJudgment(last: LotOqcJudgment | null): Promise<LotOqcLookupView['lastJudgment']> {
    if (last === null) return null;
    const id = last.inspectionResultId;
    const [blocked, removal, givenTo] = await Promise.all([
      lotOqcCancelBlocked(this.prisma, id),
      this.prisma.lot_oqc_removal.findUnique({ where: { inspection_result_id: id }, select: LOT_OQC_REMOVAL_SELECT }),
      lotOqcGivenTo(this.prisma, id),
    ]);
    return {
      judgmentCode: last.judgmentCode, inspectionResultId: Number(id), resultNo: last.resultNo, round: last.round,
      inspectedAt: last.inspectedAt.toISOString(), lotNo: last.lotNo, cancelBlockedCode: blocked?.code ?? null, ...lotOqcRemovalView(removal), givenTo,
    };
  }
}
