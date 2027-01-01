import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import type { components } from '../../contracts/logistics';
import { PrismaService } from '../../prisma/prisma.service';
import { DemandWorkOrderView, demandWorkOrdersByPickingLine } from '../demand-work-orders';
import { issuedWindow, within } from '../split-material-lot/split-lot-candidates';
import { labelState } from '../split-material-lot/split-material-lot-query.service';

const LABEL = 'GOODS_ISSUE_QR';
const LABEL_TARGET = 'GOODS_ISSUE_LINE';
/** 라벨은 전기된 출고만 발행한다(`document-issue-create-rules.ts`) — 취소 중인 출고를 목록에 두면 찍을 수 없는 줄이 남는다. */
const POSTED = 'POSTED';

export interface GoodsIssueBundleQuery {
  plantId: number;
  warehouseId?: number;
  terminalWarehouseId?: bigint | null;
  labelState?: string;
  issuedFrom?: string;
  issuedTo?: string;
  page?: number;
  size?: number;
}

export type GoodsIssueBundleView = components['schemas']['GoodsIssueBundle'];
export type GoodsIssueBundleList = PagedResponse<GoodsIssueBundleView> & { unprintedCount: number };

/** 묶음 라벨 줄 — 묶음 목록과 합친 라벨 목록이 같이 쓴다. */
export interface BundleLabelRow {
  goods_issue_id: bigint; goods_issue_no: string; issue_request_no: string | null; issued_at: Date;
  item_id: bigint; item_code: string; item_name: string; erp_spec: string | null; uom_id: bigint; uom_code: string; qty: Prisma.Decimal;
  label_line_id: bigint; label_line_no: number;
  source_warehouse_id: bigint; source_warehouse_code: string; source_warehouse_name: string;
  warehouse_code: string | null; location_code: string | null; system_role_code: 'PUTAWAY_STAGING' | 'WAREHOUSE_WHOLE' | null;
  issue_count: bigint | null; last_issue_seq: number | null; last_outcome: string | null; last_issued_at: Date | null;
  unprinted: boolean;
}

/** 묶음으로 보낸 출고의 품목마다 라벨 한 장(사용자 결정 2026-12-23). 재고와 추적은 LOT 별 출고 줄 그대로고 여기서는 합쳐 보여 주기만 한다. */
@Injectable()
export class GoodsIssueBundleQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: GoodsIssueBundleQuery, now = new Date()): Promise<GoodsIssueBundleList> {
    const page = pageRequest({ page: query.page, size: query.size });
    const unprinted = labelState(query.labelState) === 'UNPRINTED';
    const where = unprinted ? Prisma.sql`x.unprinted` : Prisma.sql`NOT x.unprinted AND ${within('x.issued_at', issuedWindow(query.issuedFrom, query.issuedTo, now))}`;
    const warehouseIds = [query.warehouseId === undefined ? null : BigInt(query.warehouseId), query.terminalWarehouseId ?? null]
      .filter((id): id is bigint => id !== null);
    const base = bundleLabelRowsSql(BigInt(query.plantId), warehouseIds);
    const order = unprinted
      ? Prisma.sql`issued_at ASC, goods_issue_id ASC, label_line_no ASC`
      : Prisma.sql`issued_at DESC, goods_issue_id DESC, label_line_no ASC`;
    const [rows, [counts]] = await Promise.all([
      this.prisma.$queryRaw<BundleLabelRow[]>`SELECT * FROM (${base}) x WHERE ${where} ORDER BY ${order} LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.$queryRaw<{ total: bigint; unprinted: bigint }[]>`
        SELECT COUNT(*) FILTER (WHERE ${where}) AS total, COUNT(*) FILTER (WHERE x.unprinted) AS unprinted FROM (${base}) x`,
    ]);
    return { ...pagedResponse(await bundleLabelViews(this.prisma, rows), Number(counts.total), page), unprintedCount: Number(counts.unprinted) };
  }
}

export async function bundleLabelViews(prisma: PrismaService, rows: readonly BundleLabelRow[]): Promise<GoodsIssueBundleView[]> {
  if (rows.length === 0) return [];
  const lines = await prisma.goods_issue_line.findMany({
    where: { goods_issue_id: { in: [...new Set(rows.map((row) => row.goods_issue_id))] } },
    select: LINE_SELECT,
    orderBy: [{ goods_issue_id: 'asc' }, { line_no: 'asc' }],
  });
  const lots = lotsOf(lines);
  const demandOf = await demandOfBundles(prisma, lines);
  return rows.map((row) => view(row, lots.get(bundleKey(row)) ?? [], demandOf(row)));
}

const LINE_SELECT = {
  goods_issue_id: true, item_id: true, uom_id: true, issue_qty: true, picking_line_id: true, lot: { select: { lot_id: true, lot_no: true } },
} as const;
type BundleLine = Prisma.goods_issue_lineGetPayload<{ select: typeof LINE_SELECT }>;

/** 묶음마다 든 LOT — 같은 LOT 이 두 위치에서 나가 줄이 둘이면 합친다. */
function lotsOf(lines: readonly BundleLine[]): Map<string, GoodsIssueBundleView['lots']> {
  const sums = new Map<string, Map<bigint, { lotNo: string; qty: Prisma.Decimal }>>();
  for (const line of lines) {
    const bundle = sums.get(bundleKey(line)) ?? new Map<bigint, { lotNo: string; qty: Prisma.Decimal }>();
    const qty = bundle.get(line.lot.lot_id)?.qty.add(line.issue_qty) ?? line.issue_qty;
    sums.set(bundleKey(line), bundle.set(line.lot.lot_id, { lotNo: line.lot.lot_no, qty }));
  }
  return new Map([...sums].map(([key, bundle]) => [key, [...bundle].map(([lotId, lot]) => ({ lotId: Number(lotId), lotNo: lot.lotNo, qty: lot.qty.toNumber() }))]));
}

/** 묶음마다 자재를 쓸 W/O — 든 줄들의 W/O 를 합친다(client#2727). */
async function demandOfBundles(prisma: PrismaService, lines: readonly BundleLine[]): Promise<(row: BundleLabelRow) => DemandWorkOrderView[]> {
  const pickingLinesOf = new Map<string, bigint[]>();
  for (const line of lines) {
    if (line.picking_line_id !== null) pickingLinesOf.set(bundleKey(line), [...(pickingLinesOf.get(bundleKey(line)) ?? []), line.picking_line_id]);
  }
  const demandOf = await demandWorkOrdersByPickingLine(prisma, [...pickingLinesOf.values()].flat());
  return (row) => demandOf(pickingLinesOf.get(bundleKey(row)) ?? []);
}

const bundleKey = (row: { goods_issue_id: bigint; item_id: bigint; uom_id: bigint }): string => `${row.goods_issue_id}:${row.item_id}:${row.uom_id}`;

export function bundleLabelRowsSql(plantId: bigint, warehouseIds: readonly bigint[]): Prisma.Sql {
  const narrowed = warehouseIds.length === 0 ? Prisma.empty : Prisma.join(warehouseIds.map((id) => Prisma.sql` AND sw.warehouse_id = ${id}`), '');
  return Prisma.sql`
    WITH bundle AS (
      SELECT gi.goods_issue_id, gil.item_id, gil.uom_id, SUM(gil.issue_qty) AS qty,
             (ARRAY_AGG(gil.goods_issue_line_id ORDER BY gil.line_no))[1] AS label_line_id, MIN(gil.line_no) AS label_line_no
        FROM logistics.goods_issue gi
        JOIN logistics.goods_issue_line gil ON gil.goods_issue_id = gi.goods_issue_id
        JOIN mdm.warehouse sw ON sw.warehouse_id = gi.source_warehouse_id
       -- 대차로 나간 출고의 라벨은 대차 라벨이다.
       WHERE gi.bundled AND NOT EXISTS (SELECT 1 FROM logistics.picking_cart pc WHERE pc.goods_issue_id = gi.goods_issue_id) AND gi.status_code = ${POSTED} AND gi.cancelled_at IS NULL AND sw.plant_id = ${plantId}${narrowed}
       GROUP BY gi.goods_issue_id, gil.item_id, gil.uom_id
    )
    SELECT b.goods_issue_id, gi.goods_issue_no, mir.issue_request_no, gi.issued_at, i.item_id, i.item_code, i.item_name, i.erp_spec, u.uom_id, u.uom_code, b.qty,
           b.label_line_id, b.label_line_no,
           sw.warehouse_id AS source_warehouse_id, sw.warehouse_code AS source_warehouse_code, sw.warehouse_name AS source_warehouse_name,
           w.warehouse_code, loc.location_code, loc.system_role_code,
           d.issue_count, d.last_issue_seq, d.last_outcome, d.last_issued_at,
           (d.issue_count IS NULL OR d.last_outcome IS NOT DISTINCT FROM 'FAILED') AS unprinted
      FROM bundle b
      JOIN logistics.goods_issue gi ON gi.goods_issue_id = b.goods_issue_id
      JOIN mdm.warehouse sw ON sw.warehouse_id = gi.source_warehouse_id
      JOIN mdm.item i ON i.item_id = b.item_id
      JOIN mdm.uom u ON u.uom_id = b.uom_id
      LEFT JOIN logistics.picking_order po ON gi.source_document_type_code = 'PICKING_ORDER' AND po.picking_order_id = gi.source_document_id
      LEFT JOIN logistics.material_issue_request mir ON po.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND mir.material_issue_request_id = po.source_document_id
      LEFT JOIN mdm.location loc ON gi.destination_type_code = 'LOCATION' AND loc.location_id = gi.destination_id
      LEFT JOIN mdm.warehouse w ON w.warehouse_id = loc.warehouse_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*) OVER () AS issue_count, log.issue_seq AS last_issue_seq, log.print_outcome_code AS last_outcome, log.issued_at AS last_issued_at
          FROM app.document_issue_log log
         WHERE log.target_type_code = ${LABEL_TARGET} AND log.target_id = b.label_line_id AND log.document_type_code = ${LABEL}
         ORDER BY log.issued_at DESC, log.document_issue_log_id DESC LIMIT 1
      ) d ON true`;
}

function view(row: BundleLabelRow, lots: GoodsIssueBundleView['lots'], demand: DemandWorkOrderView[]): GoodsIssueBundleView {
  return {
    goodsIssueId: Number(row.goods_issue_id),
    goodsIssueNo: row.goods_issue_no,
    issuedAt: row.issued_at.toISOString(),
    item: { itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name, itemSpec: row.erp_spec },
    qty: row.qty.toNumber(),
    uomId: Number(row.uom_id),
    uomCode: row.uom_code,
    lots,
    labelLineId: Number(row.label_line_id),
    labelLineNo: row.label_line_no,
    sourceWarehouse: {
      warehouseId: Number(row.source_warehouse_id), warehouseCode: row.source_warehouse_code, warehouseName: row.source_warehouse_name,
    },
    destination: row.warehouse_code === null || row.location_code === null
      ? null : { warehouseCode: row.warehouse_code, locationCode: row.location_code, systemRoleCode: row.system_role_code },
    labelIssue: row.issue_count === null || row.last_issued_at === null ? null : {
      issueCount: Number(row.issue_count), lastIssueSeq: row.last_issue_seq ?? 0, lastPrintOutcomeCode: row.last_outcome,
      lastIssuedAt: row.last_issued_at.toISOString(),
    },
    demandWorkOrders: demand,
  };
}
