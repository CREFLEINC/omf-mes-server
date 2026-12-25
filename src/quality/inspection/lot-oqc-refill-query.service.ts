import { Injectable, NotFoundException } from '@nestjs/common';

import type { TerminalContext } from '../../auth/terminal-context';
import { ConflictException } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { lotOqcState } from './lot-oqc-facts';
import { LotOqcRefillBlockedCode, RefillSource, lotOqcRefillSources } from './lot-oqc-refill-facts';
import { chosenLocation } from './lot-oqc-removal';
import { LOT_OQC_REMOVAL_BLOCKED_MESSAGE, LotOqcLocationView, locationView, lotOqcRemovalFacts } from './lot-oqc-removal-facts';

/** 계약 `LotOqcRefillCandidate`. */
export interface LotOqcRefillCandidateView {
  lotId: number;
  lotNo: string;
  workOrderNo: string | null;
  sameWorkOrder: boolean;
  producedAt: string | null;
  availableQty: number;
  locations: LotOqcLocationView[];
  blockedCode: LotOqcRefillBlockedCode | null;
}

/** 불량을 뺀 자리를 채울 제품을 가져올 LOT 찾기(POP P-04-11 · 사용자 결정 2026-12-25). */
@Injectable()
export class LotOqcRefillQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async candidates(
    query: { lotId: number; removalLocationId?: number; lotNo?: string }, terminal: TerminalContext, now = new Date(),
  ): Promise<{ items: LotOqcRefillCandidateView[] }> {
    const { plantId } = terminal;
    const state = await lotOqcState(this.prisma, plantId, { lot_id: BigInt(query.lotId) }, now);
    if (state === null) throw new NotFoundException('이 공장의 LOT 이 아닙니다.');
    const removal = await lotOqcRemovalFacts(this.prisma, terminal, state.lot, state.withDefect);
    if (removal.blocked !== null) throw new ConflictException('user', LOT_OQC_REMOVAL_BLOCKED_MESSAGE[removal.blocked], { code: removal.blocked });
    const target = { plantId, lotId: state.lot.lot_id, itemId: state.lot.item_id, location: chosenLocation(removal.locations, query.removalLocationId) };
    const scanned = query.lotNo?.trim();
    const sources = await lotOqcRefillSources(this.prisma, target, scanned === undefined ? 'AVAILABLE' : { lotNo: scanned });
    if (scanned !== undefined && sources.length === 0) throw new NotFoundException('이 공장의 LOT 이 아닙니다.');
    const shown = scanned === undefined ? sources.filter((source) => source.blocked === null) : sources;
    const workOrderNo = await this.workOrderNos(shown);
    return { items: shown.sort(inOrder).map((source) => ({
      lotId: Number(source.lotId), lotNo: source.lotNo, workOrderNo: source.workOrderId === null ? null : workOrderNo.get(source.workOrderId) ?? null,
      sameWorkOrder: source.sameWorkOrder, producedAt: source.producedAt?.toISOString() ?? null,
      availableQty: source.locations.reduce((sum, row) => sum + row.availableQty.toNumber(), 0),
      locations: source.locations.map(locationView), blockedCode: source.blocked,
    })) };
  }

  private async workOrderNos(sources: readonly RefillSource[]): Promise<Map<bigint, string>> {
    const rows = await this.prisma.work_order.findMany({
      where: { work_order_id: { in: sources.flatMap((source) => source.workOrderId ?? []) } }, select: { work_order_id: true, work_order_no: true },
    });
    return new Map(rows.map((row) => [row.work_order_id, row.work_order_no]));
  }
}

/** 같은 W/O 먼저, 그다음 생산 일시가 오래된 순 — 생산 일시를 모르면 뒤다. */
function inOrder(a: RefillSource, b: RefillSource): number {
  return Number(b.sameWorkOrder) - Number(a.sameWorkOrder)
    || (a.producedAt?.getTime() ?? Infinity) - (b.producedAt?.getTime() ?? Infinity) || a.lotNo.localeCompare(b.lotNo);
}
