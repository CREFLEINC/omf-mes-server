import { Injectable, NotFoundException } from '@nestjs/common';

import type { TerminalContext } from '../../auth/terminal-context';
import { ERROR_CODE, field, one } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { LotOqcCancelBlockedCode, lotOqcCancelBlocked } from './lot-oqc-cancel-rules';
import { lotOqcState } from './lot-oqc-facts';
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
  uomCode: string;
  stocks: LotOqcStockView[];
  /** 제품 입고 전 수량 — 아직 제품 창고에 넣지 않은 양. */
  receivableQty: number;
  inspectionPlanVersionId: number | null;
  lastJudgment: {
    judgmentCode: string; inspectionResultId: number; resultNo: string; round: number; inspectedAt: string; lotNo: string;
    cancelBlockedCode: LotOqcCancelBlockedCode | null;
  } | null;
  blockedCode: LotOqcBlockedCode | null;
}

/** 생산 창고 OQC 스캔 조회(POP P-04-11 · 사용자 결정 2026-12-16) — 출하작업지시가 없어도 제품 창고의 LOT 을 검사한다. */
@Injectable()
export class LotOqcQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async lookup(lotNo: string, terminal: TerminalContext, now = new Date()): Promise<LotOqcLookupView> {
    if (lotNo.trim() === '') throw one(field('lotNo', ERROR_CODE.REQUIRED, 'LOT 번호가 필요합니다.'));
    const state = await lotOqcState(this.prisma, terminal.plantId, { lot_no: lotNo.trim() }, now);
    if (state === null) throw new NotFoundException('이 공장의 LOT 이 아닙니다.');
    const { lot, last, planVersionId } = state;
    return {
      lotId: Number(lot.lot_id), lotNo: lot.lot_no, lotStatusCode: lot.status_code,
      itemId: Number(lot.item_id), itemCode: lot.item.item_code, itemName: lot.item.item_name, uomCode: lot.uom.uom_code,
      stocks: state.stocks.map((row) => ({
        warehouseId: Number(row.warehouse_id), warehouseCode: row.warehouse_code, warehouseName: row.warehouse_name, qty: Number(row.qty),
      })),
      receivableQty: state.preReceiptQty.toNumber(),
      inspectionPlanVersionId: planVersionId === null ? null : Number(planVersionId),
      lastJudgment: last === null ? null : {
        judgmentCode: last.judgmentCode, inspectionResultId: Number(last.inspectionResultId), resultNo: last.resultNo, round: last.round,
        inspectedAt: last.inspectedAt.toISOString(), lotNo: last.lotNo, cancelBlockedCode: (await lotOqcCancelBlocked(this.prisma, last.inspectionResultId))?.code ?? null,
      },
      blockedCode: state.blocked,
    };
  }
}
