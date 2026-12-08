import { Injectable, NotFoundException } from '@nestjs/common';

import { CONSUMED_RELATION, lotWithSplitDescendants, splitAncestors, splitDescendants, tracedWorkOrders } from '../../core/lot/lot-genealogy';
import { productionRootOf } from '../../core/lot/production-root';
import { liveAllocatedQty } from '../../core/lot/result-allocation';
import { PrismaService } from '../../prisma/prisma.service';
import { workOrderTraceStates } from '../lot/final-close-state';
import { TraceBasis } from '../lot/lot-genealogy-query.service';
import { LIVE_CONSUMPTION, estimateBasis, forwardLinksSql, linkBasisOf } from './flow-sql';
import { LotHead, MaterialSide, Named, ProductSide, lotHeads, materialSides, productSides, pick } from './lot-flow-nodes';
import { SplitLink, splitLinks } from './split-links';
import { COUNTED_CONSUMPTION, countedConsumptionSql } from '../../core/lot/counted-consumption';

/** 한 호출이 싣는 생산 LOT 의 상한 — 넘으면 `truncated` 와 전체 수를 준다. */
export const PRODUCTION_LOTS_SHOWN = 500;

interface Consumption {
  consumedQty: number;
  firstConsumedAt: string;
  lastConsumedAt: string;
}

interface WorkOrderHead {
  workOrderId: number;
  workOrderNo: string;
  item: Named;
  statusCode: string;
}

export interface ProductionLotNode extends LotHead, ProductSide {
  goodQty: number;
  linkBasis: TraceBasis;
  serialCount: number;
  /** 이 LOT 이 다시 투입된 W/O 수 — 반제품이면 0 보다 크고, 화면이 이 LOT 으로 정방향을 다시 부른다. */
  consumedFurther: number;
  /** 조회한 LOT 자신으로 되돌아왔다. */
  cyclic: boolean;
}

export interface ForwardFlow extends MaterialSide {
  lot: LotHead;
  /** 이 LOT 이 분할 LOT 이면 그 부모(분할된 원래 LOT · 피처 008). */
  splitFrom: SplitLink | null;
  /** 이 LOT 에서 나온 분할 LOT(자손 전체, 깊이 순). 투입·생산 LOT 이음은 이들의 투입을 함께 센다. */
  splits: SplitLink[];
  /** 이음이 하나도 없으면(투입 없음·투입만) null — 이음은 모두 추정이라 값이 있으면 「추정 포함」이다. */
  basis: TraceBasis | null;
  workOrders: (WorkOrderHead & Consumption & {
    /** W/O 에 실적이 아직 없으면 null(투입만). 실적은 있는데 이 LOT 의 투입 구간과 겹치는 실적이 없으면 계보 근거에 빈 목록이다. */
    linkBasis: TraceBasis | null;
    /** 이 LOT 이 아니라 분할 자손으로만 투입된 W/O 면 그 LOT(첫 투입). */
    viaLot: { lotId: number; lotNo: string } | null;
    productionLots: ProductionLotNode[];
  })[];
  truncated: boolean;
  totalProductionLotCount: number;
}

export interface InputMaterialNode extends LotHead, MaterialSide, Consumption {
  linkBasis: TraceBasis;
  /** 이 자재 LOT 이 생산 LOT(반제품)이면 그 W/O — 화면이 이 LOT 으로 역방향을 다시 부른다. */
  producedBy: { workOrderId: number; workOrderNo: string } | null;
  cyclic: boolean;
  /** 투입된 LOT 이 분할 LOT 이면 그 조상(가까운 부모부터 뿌리까지 · 피처 008). */
  splitAncestry: SplitLink[];
}

export interface BackwardFlow extends ProductSide {
  lot: LotHead;
  /** 이 LOT 이 분할 LOT 이면 그 부모(제품 분리 자식이면 원래 LOT · 피처 013). */
  splitFrom: SplitLink | null;
  goodQty: number;
  /** 투입 자재로 잇지 못하면(원천이 W/O 아님·실적 배분 없음·투입 없음) null. */
  basis: TraceBasis | null;
  /** 원천이 W/O 가 아닌 LOT(자재·분할)이면 null 이고 투입 자재도 없다. 실적 배분이 없는 생산 LOT 은 W/O 만 싣고 투입 자재는 비운다 — 정방향이 그 LOT 을 잇지 않는 것과 맞춘다. */
  workOrder: (WorkOrderHead & {
    results: { count: number; goodQty: number; defectQty: number; firstAt: string | null; lastAt: string | null };
  }) | null;
  inputMaterials: InputMaterialNode[];
}

@Injectable()
export class LotFlowChainService {
  /** 시험이 상한을 낮춰 `truncated` 를 본다. */
  productionLotsShown = PRODUCTION_LOTS_SHOWN;

  constructor(private readonly prisma: PrismaService) {}

  async forward(lotId: number): Promise<ForwardFlow> {
    const id = BigInt(lotId);
    const lot = await this.head(id);
    // 분할 LOT 은 원래 LOT 의 일부다 — 투입·생산 LOT 이음을 자손까지 넓힌다(피처 008 R-9).
    const family = await lotWithSplitDescendants(this.prisma, [id]);
    const [side, consumptions, links, via, ancestors, descendants] = await Promise.all([
      materialSides(this.prisma, [id]),
      this.consumptions(`mc.lot_id = ANY($1::bigint[])`, [family], 'work_order_id'),
      this.prisma.$queryRawUnsafe<{ target_lot_id: bigint; work_order_id: bigint; basis: TraceBasis }[]>(
        `SELECT DISTINCT target_lot_id, work_order_id, basis FROM (${forwardLinksSql('SELECT unnest($1::bigint[])')}) k
          ORDER BY work_order_id, target_lot_id`, family,
      ),
      this.viaLots(id, family),
      splitAncestors(this.prisma, [id]),
      splitDescendants(this.prisma, id),
    ]);
    const [parent] = ancestors.get(id) ?? [];
    const targets = [...new Set(links.map((link) => link.target_lot_id))];
    const shown = targets.slice(0, this.productionLotsShown);
    const nodes = await this.productionLots(shown, id);
    const workOrderIds = [...consumptions.keys()];
    const [orders, traced, states, produced] = await Promise.all([
      this.workOrderHeads(workOrderIds),
      tracedWorkOrders(this.prisma, workOrderIds),
      workOrderTraceStates(this.prisma, workOrderIds),
      this.prisma.production_result.findMany({ where: { work_order_id: { in: workOrderIds } }, distinct: ['work_order_id'], select: { work_order_id: true } }),
    ]);
    const hasResults = new Set(produced.map((row) => row.work_order_id));
    const workOrders = [...consumptions].map(([workOrderId, consumption]) => {
      const mine = links.filter((link) => link.work_order_id === workOrderId);
      const linkBasis: TraceBasis | null = !hasResults.has(workOrderId) ? null : linkBasisOf(states.get(workOrderId) ?? 'OPEN', traced.has(workOrderId));
      return {
        ...pick(orders, workOrderId),
        ...consumption,
        linkBasis,
        viaLot: via.get(workOrderId) ?? null,
        productionLots: mine.flatMap((link) => {
          const node = nodes.get(link.target_lot_id);
          return node === undefined ? [] : [{ ...node, linkBasis: link.basis }];
        }),
      };
    });
    return {
      lot,
      ...pick(side, id),
      splitFrom: parent === undefined ? null : ((await splitLinks(this.prisma, [parent], 'parent'))[0] ?? null),
      splits: await splitLinks(this.prisma, descendants, 'child'),
      basis: estimateBasis(links.length > 0, links.map((link) => link.basis)),
      workOrders,
      truncated: shown.length < targets.length,
      totalProductionLotCount: targets.length,
    };
  }

  async backward(lotId: number): Promise<BackwardFlow> {
    const id = BigInt(lotId);
    const lot = await this.head(id);
    const [products, goodQty, ancestors, roots] = await Promise.all([
      productSides(this.prisma, [id]), this.goodQty([id]), splitAncestors(this.prisma, [id]), productionRootOf(this.prisma, [id]),
    ]);
    const [parent] = ancestors.get(id) ?? [];
    const splitFrom = parent === undefined ? null : ((await splitLinks(this.prisma, [parent], 'parent'))[0] ?? null);
    const base = { lot, splitFrom, goodQty: goodQty.get(id) ?? 0, ...pick(products, id) };
    // ⭐ 제품 분리 자식은 원천이 W/O 가 아니다 — 분할 뿌리(원천 W/O LOT)의 W/O·투입 자재로 잇는다(피처 013 R-5).
    const root = roots.get(id) ?? null;
    if (root === null) return { ...base, basis: null, workOrder: null, inputMaterials: [] };
    const rootId = root.rootLotId;
    const rootGood = rootId === id ? goodQty : await this.goodQty([rootId]);

    const workOrderId = root.workOrderId;
    const traced = (await tracedWorkOrders(this.prisma, [workOrderId])).size > 0;
    // 최종 마감 전 W/O 는 잇지 않는다 · 최종 마감(배포 뒤)은 매칭 줄만 · 배포 전 마감(LEGACY)은 지금 그대로(피처 017 R-8).
    const state = (await workOrderTraceStates(this.prisma, [workOrderId])).get(workOrderId) ?? 'OPEN';
    const sources = !rootGood.has(rootId) || state === 'OPEN' ? [] : traced || state === 'FINAL'
      ? (await this.prisma.lot_relation.findMany({
          where: { target_lot_id: rootId, relation_type_code: CONSUMED_RELATION }, distinct: ['source_lot_id'], select: { source_lot_id: true },
        })).map((row) => row.source_lot_id)
      : (await this.prisma.material_consumption.findMany({
          where: { work_order_id: workOrderId, ...COUNTED_CONSUMPTION }, distinct: ['lot_id'], select: { lot_id: true },
        })).map((row) => row.lot_id);
    const linkBasis = linkBasisOf(state, traced);
    const [orders, results, heads, sides, consumptions, producers, ancestry] = await Promise.all([
      this.workOrderHeads([workOrderId]),
      this.results(workOrderId),
      lotHeads(this.prisma, sources),
      materialSides(this.prisma, sources),
      this.consumptions(`mc.work_order_id = $1 AND mc.lot_id = ANY($2::bigint[])`, [workOrderId, sources], 'lot_id'),
      this.producers(sources),
      this.ancestryOf(sources),
    ]);
    return {
      ...base,
      basis: estimateBasis(sources.length > 0, [linkBasis]),
      workOrder: { ...pick(orders, workOrderId), results },
      // 첫 투입 시각 → LOT 번호 — 화면이 투입 순서대로 그린다.
      inputMaterials: sources
        .map((sourceId) => ({
          ...pick(heads, sourceId),
          ...pick(sides, sourceId),
          ...pick(consumptions, sourceId),
          // 최종 마감 전(OPEN)이면 투입 LOT 이 없어 여기 오지 않는다.
          linkBasis: linkBasis as TraceBasis,
          producedBy: producers.get(sourceId) ?? null,
          cyclic: sourceId === id,
          splitAncestry: ancestry.get(sourceId) ?? [],
        }))
        .sort((a, b) => a.firstConsumedAt.localeCompare(b.firstConsumedAt) || a.lotNo.localeCompare(b.lotNo)),
    };
  }

  /** 분할 자손으로만 투입된 W/O — 그 W/O 의 첫 투입 자손 LOT. 이 LOT 자신이 투입됐으면 없다. */
  private async viaLots(id: bigint, family: bigint[]): Promise<Map<bigint, { lotId: number; lotNo: string }>> {
    if (family.length === 1) return new Map();
    const rows = await this.prisma.$queryRawUnsafe<{ work_order_id: bigint; lot_id: bigint; lot_no: string }[]>(
      `SELECT DISTINCT ON (mc.work_order_id) mc.work_order_id, lt.lot_id, lt.lot_no
         FROM production.material_consumption mc JOIN trace.lot lt ON lt.lot_id = mc.lot_id
        WHERE mc.lot_id = ANY($1::bigint[]) AND ${LIVE_CONSUMPTION}
          AND NOT EXISTS (SELECT 1 FROM production.material_consumption me WHERE me.work_order_id = mc.work_order_id AND me.lot_id = $2 AND ${countedConsumptionSql('me')})
        ORDER BY mc.work_order_id, mc.occurred_at, mc.material_consumption_id`, family, id,
    );
    return new Map(rows.map((row) => [row.work_order_id, { lotId: Number(row.lot_id), lotNo: row.lot_no }]));
  }

  /** 투입 LOT 마다 분할 조상 사슬. */
  private async ancestryOf(lotIds: bigint[]): Promise<Map<bigint, SplitLink[]>> {
    const chains = await splitAncestors(this.prisma, lotIds);
    const rows = [...chains.values()].flat();
    const links = await splitLinks(this.prisma, rows, 'parent');
    const byLot = new Map<bigint, SplitLink[]>();
    rows.forEach((row, index) => byLot.set(row.base_lot_id, [...(byLot.get(row.base_lot_id) ?? []), links[index]]));
    return byLot;
  }

  private async head(id: bigint): Promise<LotHead> {
    const lot = (await lotHeads(this.prisma, [id])).get(id);
    if (lot === undefined) throw new NotFoundException('없는 LOT 입니다. LOT 번호를 확인해 다시 조회하세요.');
    return lot;
  }

  /** 투입을 `key`(W/O 또는 LOT)로 묶어 수량·첫/마지막 시각. */
  private async consumptions(where: string, params: unknown[], key: 'work_order_id' | 'lot_id'): Promise<Map<bigint, Consumption>> {
    const rows = await this.prisma.$queryRawUnsafe<{ key: bigint; qty: unknown; first_at: Date; last_at: Date }[]>(
      `SELECT mc.${key} AS key, SUM(mc.input_qty) AS qty, MIN(mc.occurred_at) AS first_at, MAX(mc.occurred_at) AS last_at
         FROM production.material_consumption mc
        WHERE ${where} AND ${LIVE_CONSUMPTION}
        GROUP BY mc.${key} ORDER BY MIN(mc.occurred_at), mc.${key}`, ...params,
    );
    return new Map(rows.map((row) => [row.key, {
      consumedQty: Number(row.qty), firstConsumedAt: row.first_at.toISOString(), lastConsumedAt: row.last_at.toISOString(),
    }]));
  }

  private async workOrderHeads(ids: bigint[]): Promise<Map<bigint, WorkOrderHead>> {
    const rows = await this.prisma.work_order.findMany({
      where: { work_order_id: { in: ids } },
      select: { work_order_id: true, work_order_no: true, status_code: true, item: { select: { item_id: true, item_code: true, item_name: true } } },
    });
    return new Map(rows.map((row) => [row.work_order_id, {
      workOrderId: Number(row.work_order_id), workOrderNo: row.work_order_no, statusCode: row.status_code,
      item: { id: Number(row.item.item_id), code: row.item.item_code, name: row.item.item_name },
    }]));
  }

  /** 정정된 원 실적은 빼고 정정 실적을 넣는다. */
  private async results(workOrderId: bigint) {
    const [row] = await this.prisma.$queryRawUnsafe<{ count: bigint; good: unknown; defect: unknown; first_at: Date | null; last_at: Date | null }[]>(
      `SELECT COUNT(*) AS count, COALESCE(SUM(pr.good_qty), 0) AS good, COALESCE(SUM(pr.defect_qty), 0) AS defect,
              MIN(pr.occurred_at) AS first_at, MAX(pr.occurred_at) AS last_at
         FROM production.production_result pr
        WHERE pr.work_order_id = $1
          AND NOT EXISTS (SELECT 1 FROM production.production_result cx WHERE cx.corrects_production_result_id = pr.production_result_id)`,
      workOrderId,
    );
    return {
      count: Number(row.count), goodQty: Number(row.good), defectQty: Number(row.defect),
      firstAt: row.first_at?.toISOString() ?? null, lastAt: row.last_at?.toISOString() ?? null,
    };
  }

  private async goodQty(lotIds: bigint[]): Promise<Map<bigint, number>> {
    const live = await liveAllocatedQty(this.prisma, lotIds);
    return new Map([...live].map(([lotId, qty]) => [lotId, qty.toNumber()]));
  }

  private async productionLots(lotIds: bigint[], queried: bigint): Promise<Map<bigint, Omit<ProductionLotNode, 'linkBasis'>>> {
    const [heads, sides, goodQty, serials, further] = await Promise.all([
      lotHeads(this.prisma, lotIds),
      productSides(this.prisma, lotIds),
      this.goodQty(lotIds),
      this.prisma.serial_number.groupBy({ by: ['lot_id'], where: { lot_id: { in: lotIds } }, _count: { _all: true } }),
      this.prisma.$queryRawUnsafe<{ lot_id: bigint; count: bigint }[]>(
        `SELECT lot_id, COUNT(DISTINCT work_order_id) AS count FROM production.material_consumption
          WHERE lot_id = ANY($1::bigint[]) AND ${countedConsumptionSql('material_consumption')} GROUP BY lot_id`, lotIds,
      ),
    ]);
    const serialOf = new Map(serials.map((row) => [row.lot_id, row._count._all]));
    const furtherOf = new Map(further.map((row) => [row.lot_id, Number(row.count)]));
    return new Map(lotIds.map((lotId) => [lotId, {
      ...pick(heads, lotId),
      ...pick(sides, lotId),
      goodQty: goodQty.get(lotId) ?? 0,
      serialCount: serialOf.get(lotId) ?? 0,
      consumedFurther: furtherOf.get(lotId) ?? 0,
      cyclic: lotId === queried,
    }]));
  }

  /** 투입 자재 LOT 중 W/O 가 만든 것(반제품) — 그 W/O. 제품 분리 자식이면 분할 뿌리의 W/O(피처 013). */
  private async producers(lotIds: bigint[]): Promise<Map<bigint, { workOrderId: number; workOrderNo: string }>> {
    const roots = await productionRootOf(this.prisma, lotIds);
    const orders = await this.workOrderHeads([...new Set([...roots.values()].flatMap((root) => (root === null ? [] : [root.workOrderId])))]);
    const found = new Map<bigint, { workOrderId: number; workOrderNo: string }>();
    for (const [lotId, root] of roots) {
      const order = root === null ? undefined : orders.get(root.workOrderId);
      if (order !== undefined) found.set(lotId, { workOrderId: order.workOrderId, workOrderNo: order.workOrderNo });
    }
    return found;
  }
}
