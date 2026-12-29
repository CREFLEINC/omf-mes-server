import { Injectable, NotFoundException } from '@nestjs/common';

import { CONSUMED_RELATION, WORK_ORDER_LOT_SOURCE, lotWithSplitDescendants, relationWorkOrderOf, tracedWorkOrders } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { estimateBasis, linkBasisOf } from '../flow/flow-sql';
import { workOrderTraceStates } from './final-close-state';
import { GENEALOGY_BASIS, TraceBasis } from './lot-genealogy-query.service';
import { COUNTED_CONSUMPTION } from '../../core/lot/counted-consumption';

export interface AffectedProductionLot {
  lotId: number;
  lotNo: string;
  itemId: number;
  statusCode: string;
  workOrderId: number;
  workOrderNo: string;
  /** 이 생산 LOT 에 이어진 투입 LOT — 요청 LOT 자신 또는 분할 자손. 계보 없는 W/O(LEGACY 폴백) 줄은 빈 목록. */
  sourceLots: { lotId: number; lotNo: string }[];
}

export interface AffectedProductionLots {
  basis: TraceBasis;
  workOrders: { workOrderId: number; workOrderNo: string }[];
  items: AffectedProductionLot[];
}

/**
 * 자재 LOT → 생산 LOT 영향 범위(omf-all-around#108 · 장부 P-52).
 *
 * 계보(`trace.lot_relation` · #166 · P-107)가 있는 W/O 는 그 자재 LOT 이 이어진 생산 LOT 만 낸다 — 투입 시각 기준이라
 * 여전히 「추정」이다. 계보가 없는 W/O(#166 배포 전 실적)는 그 W/O 의 생산 LOT **전부**다(사용자 결정 2026-10-16).
 * ⭐ 피처 017 R-8 — 최종 마감 전 W/O 는 생산 LOT 을 내지 않는다(그 W/O 에서 멈춘다). 최종 마감(배포 뒤) W/O 는 매칭 줄만,
 *    배포 전 마감(LEGACY) W/O 는 지금 그대로다.
 */
@Injectable()
export class LotImpactService {
  constructor(private readonly prisma: PrismaService) {}

  async affectedProductionLots(lotId: number): Promise<AffectedProductionLots> {
    const lot = await this.prisma.lot.findUnique({ where: { lot_id: BigInt(lotId) }, select: { lot_id: true } });
    if (lot === null) throw new NotFoundException('없는 LOT 입니다.');

    // 부분 출고 분할 LOT 은 이 LOT 의 일부다 — 자손의 투입도 영향 범위다(피처 008 D-13).
    const family = await lotWithSplitDescendants(this.prisma, [BigInt(lotId)]);
    const consumptions = await this.prisma.material_consumption.findMany({
      where: { lot_id: { in: family }, ...COUNTED_CONSUMPTION },
      distinct: ['work_order_id'],
      select: { work_order: { select: { work_order_id: true, work_order_no: true } } },
      orderBy: { work_order_id: 'asc' },
    });
    const workOrders = consumptions.map(({ work_order: wo }) => ({
      workOrderId: Number(wo.work_order_id),
      workOrderNo: wo.work_order_no,
    }));
    const noOf = new Map(workOrders.map((wo) => [wo.workOrderId, wo.workOrderNo]));

    const ids = workOrders.map((wo) => BigInt(wo.workOrderId));
    const [traced, states] = await Promise.all([tracedWorkOrders(this.prisma, ids), workOrderTraceStates(this.prisma, ids)]);
    const legacy = ids.filter((id) => states.get(id) === 'LEGACY' && !traced.has(id));
    const byRelation = ids.filter((id) => states.get(id) === 'FINAL' || (states.get(id) === 'LEGACY' && traced.has(id)));
    const related = byRelation.length === 0 ? [] : await this.prisma.lot_relation.findMany({
      where: { source_lot_id: { in: family }, relation_type_code: CONSUMED_RELATION },
      orderBy: [{ target_lot_id: 'asc' }, { source_lot_id: 'asc' }],
      select: {
        source_lot_id: true, target_lot_id: true, source_event_type_code: true, source_event_id: true,
        lot_lot_relation_source_lot_idTolot: { select: { lot_no: true } }, lot_lot_relation_target_lot_idTolot: { select: { source_id: true } },
      },
    });
    const sourcesOf = new Map<bigint, { lotId: number; lotNo: string }[]>();
    // LOT 을 만든 W/O 가 아니라 이 자재를 쓴 W/O — 앞 W/O 의 LOT 을 이어 채운 W/O 의 자재도 그 LOT 에 닿는다. 두 W/O 가 다 썼으면 먼저 것이다.
    const usedBy = new Map<bigint, bigint>();
    for (const row of related) {
      const workOrderId = relationWorkOrderOf(row, row.lot_lot_relation_target_lot_idTolot.source_id);
      if (!byRelation.includes(workOrderId)) continue;
      const known = usedBy.get(row.target_lot_id);
      if (known === undefined || workOrderId < known) usedBy.set(row.target_lot_id, workOrderId);
      const sources = sourcesOf.get(row.target_lot_id) ?? [];
      if (sources.some((source) => source.lotId === Number(row.source_lot_id))) continue;
      sources.push({ lotId: Number(row.source_lot_id), lotNo: row.lot_lot_relation_source_lot_idTolot.lot_no });
      sourcesOf.set(row.target_lot_id, sources);
    }
    const lots = workOrders.length === 0 ? [] : await this.prisma.lot.findMany({
      where: {
        source_type_code: WORK_ORDER_LOT_SOURCE,
        OR: [
          { source_id: { in: legacy } },
          { lot_id: { in: [...sourcesOf.keys()] } },
        ],
      },
      select: { lot_id: true, lot_no: true, item_id: true, status_code: true, source_id: true },
    });

    const workOrderOf = (row: { lot_id: bigint; source_id: bigint }) => Number(usedBy.get(row.lot_id) ?? row.source_id);
    lots.sort((a, b) => workOrderOf(a) - workOrderOf(b) || Number(a.lot_id - b.lot_id));
    return {
      basis: estimateBasis(true, ids.map((id) => linkBasisOf(states.get(id) ?? 'OPEN', traced.has(id)))) ?? GENEALOGY_BASIS,
      workOrders,
      items: lots.map((row) => ({
        lotId: Number(row.lot_id),
        lotNo: row.lot_no,
        itemId: Number(row.item_id),
        statusCode: row.status_code,
        workOrderId: workOrderOf(row),
        workOrderNo: noOf.get(workOrderOf(row)) ?? '',
        sourceLots: sourcesOf.get(row.lot_id) ?? [],
      })),
    };
  }
}
