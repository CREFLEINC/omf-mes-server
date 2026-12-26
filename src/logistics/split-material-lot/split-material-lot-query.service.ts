import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import {
  GOODS_ISSUE_SPLIT_SOURCE, MATERIAL_SPLIT_SOURCES, PICKING_SPLIT_MERGED, PICKING_SPLIT_SOURCE, SPLIT_RELATION, labelQtyChangedSql,
  materialLotLabelQtySql, mergedSinceLabelSql,
  materialLotSuppliers, type LotSupplier,
} from '../../core/lot';
import { ISSUED_OUT_SQL } from '../../core/material-issue/issued-out';
import { PrismaService } from '../../prisma/prisma.service';
import { DemandWorkOrderView, demandWorkOrdersByPickingLine } from '../demand-work-orders';

const LABEL = 'MATERIAL_LOT_LABEL';
const FAILED = 'FAILED';
const VOIDED = 'VOIDED';
/** 떼어 낸 분할 LOT(`c`) 중 라벨 대상 — 되돌린(폐번) 소포장은 원래 LOT 으로 합쳐져 붙일 실물이 없다. */
const LIVE_SPLIT = (c: string): Prisma.Sql =>
  Prisma.sql`${Prisma.raw(c)}.source_type_code IN (${Prisma.join(MATERIAL_SPLIT_SOURCES)}) AND ${Prisma.raw(c)}.lifecycle_status_code IS DISTINCT FROM ${VOIDED}`;

/** LOT `l` 의 마지막 자재 LOT 라벨 발행(x) — 목록과 반납 입고(피처 019)가 같은 판정을 쓴다. */
const LAST_LABEL = Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT COUNT(*) OVER () AS issue_count, MIN(d.issued_at) OVER () AS first_issued_at, d.issue_seq AS last_issue_seq,
           d.print_outcome_code AS last_outcome, d.issued_at AS last_issued_at
      FROM app.document_issue_log d
     WHERE d.target_type_code = 'LOT' AND d.target_id = l.lot_id AND d.document_type_code = ${LABEL}
     ORDER BY d.issued_at DESC, d.document_issue_log_id DESC LIMIT 1
  ) x ON true`;
/** 미발행 = 발행 기록이 없거나 마지막 인쇄 결과가 실패(인쇄 대기 PENDING 은 찍은 것). */
const UNPRINTED = Prisma.sql`(x.issue_count IS NULL OR x.last_outcome = ${FAILED})`;

/**
 * 라벨 미발행 분할 LOT(008 판정) — 그 LOT 중 부분 출고 분할 LOT·피킹 소포장이고 자재 LOT 라벨이 미발행인 것.
 * 반납 입고(피처 019 FR-015·017)가 POP 라벨 이어 찍기·W/O 로 찾기 정렬에 쓴다.
 */
export async function unprintedSplitLotIds(db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotIds: readonly bigint[]): Promise<Set<bigint>> {
  if (lotIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ lot_id: bigint }[]>`
    SELECT l.lot_id FROM trace.lot l ${LAST_LABEL}
     WHERE ${LIVE_SPLIT('l')} AND l.lot_id = ANY(${[...new Set(lotIds)]}::bigint[]) AND ${UNPRINTED}`;
  return new Set(rows.map((row) => row.lot_id));
}
/** 「찍음」 목록의 기본 폭 — 미발행은 기간을 보지 않는다(FR-008 · SC-004). */
const PRINTED_DEFAULT_DAYS = 7;
const LABEL_STATES = ['UNPRINTED', 'PRINTED'] as const;
type LabelState = (typeof LABEL_STATES)[number];

export interface SplitMaterialLotQuery {
  plantId: number;
  /** 출고 창고(점검 26). 단말 창고와 함께 오면 둘 다 맞아야 한다. */
  warehouseId?: number;
  terminalWarehouseId?: bigint | null;
  /** 피킹 지시 — 그 지시에서 난 분할 줄과 잔량 줄(사용자 결정 2026-12-21). */
  pickingOrderId?: number;
  labelState?: string;
  issuedFrom?: string;
  issuedTo?: string;
  page?: number;
  size?: number;
}


/** 줄 종류 — 분할 LOT(`SPLIT`) · 부분 출고 뒤 창고에 남은 원래 LOT(`REMAINING_PARENT` · omf-all-around#407). */
export type SplitMaterialLotRowKind = 'SPLIT' | 'REMAINING_PARENT';

export interface SplitMaterialLotView {
  rowKind: SplitMaterialLotRowKind;
  lotId: number;
  lotNo: string;
  statusCode: string;
  lifecycleStatusCode: string | null;
  item: { itemId: number; itemCode: string; itemName: string; itemSpec: string | null };
  uomId: number;
  uomCode: string;
  qty: number;
  /** 마지막 라벨 뒤에 재고 조정으로 수량이 바뀌었다 — 화면의 「수량 변경」 표시(omf-all-around#458). */
  labelQtyChanged: boolean;
  supplier: { supplierId: number; supplierCode: string; supplierName: string } | null;
  parentLot: { lotId: number; lotNo: string } | null;
  splitAt: string;
  /** 분할을 만든 출고 — 피킹 소포장은 출고 전 null, 출고 뒤엔 그 소포장을 낸 출고. 잔량 줄은 마지막 분할이 소포장이면 null. */
  goodsIssue: { goodsIssueId: number; goodsIssueNo: string; goodsIssueLineId: number; lineNo: number } | null;
  /** 분할이 난 피킹 지시·라인 — 라벨 화면이 피킹 지시로 묶는다(R4). */
  pickingOrder: { pickingOrderId: number; pickingOrderNo: string; pickingLineId: number; lineNo: number } | null;
  /** 라벨에 크게 찍는 자재창고 위치 — 잔량 줄은 원래 LOT 재고가 남은 자리, 소포장은 출고 전 있는 자리(R4). */
  location: { locationId: number; locationCode: string; aliasName: string | null } | null;
  sourceWarehouse: { warehouseId: number; warehouseCode: string; warehouseName: string };
  destination: { warehouseCode: string; locationCode: string; systemRoleCode: LocationSystemRole | null } | null;
  labelIssue: { issueCount: number; lastIssueSeq: number; lastPrintOutcomeCode: string | null; lastIssuedAt: string } | null;
  /** 이 봉지를 쓸 W/O(client#2727) — 잔량 줄은 창고에 남아 빈 목록. */
  demandWorkOrders: DemandWorkOrderView[];
}

/** mdm.location.system_role_code — DB CHECK(ck_location_system_role)가 이 둘만 받는다. */
type LocationSystemRole = 'PUTAWAY_STAGING' | 'WAREHOUSE_WHOLE';

export type SplitMaterialLotList = PagedResponse<SplitMaterialLotView> & { unprintedCount: number };

/** 라벨 줄 — 분할 LOT 목록과 합친 라벨 목록이 같이 쓴다. */
export interface SplitLabelRow {
  row_kind: SplitMaterialLotRowKind;
  lot_id: bigint; lot_no: string; status_code: string; lifecycle_status_code: string | null;
  item_id: bigint; item_code: string; item_name: string; erp_spec: string | null; uom_id: bigint; uom_code: string; label_qty: Prisma.Decimal; label_qty_changed: boolean;
  parent_lot_id: bigint | null; parent_lot_no: string | null; split_at: Date;
  goods_issue_id: bigint | null; goods_issue_no: string | null; goods_issue_line_id: bigint | null; line_no: number | null;
  picking_order_id: bigint | null; picking_order_no: string | null; picking_line_id: bigint | null; picking_line_no: number | null;
  label_location_id: bigint | null; label_location_code: string | null; label_location_alias: string | null;
  source_warehouse_id: bigint; source_warehouse_code: string; source_warehouse_name: string;
  warehouse_code: string | null; location_code: string | null; location_system_role_code: LocationSystemRole | null;
  issue_count: bigint | null; last_issue_seq: number | null; last_outcome: string | null; last_issued_at: Date | null;
  unprinted: boolean;
}

/**
 * 분할 LOT 라벨 목록(POP P-01-02 · 피처 008 R-8). 부분 출고가 만든 분할 LOT(원천 `GOODS_ISSUE_SPLIT`) · 피킹 때 나눈 소포장
 * (`PICKING_SPLIT` · 사용자 결정 2026-12-21)과 그 자재 LOT 라벨 발행 요약을 낸다. 미발행 = 자재 LOT 라벨 발행 기록이 없거나 마지막 인쇄 결과가 실패. 인쇄 대기(PENDING)는
 * 찍은 것으로 본다(출고 QR 화면과 같은 규칙).
 */
@Injectable()
export class SplitMaterialLotQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: SplitMaterialLotQuery, now = new Date()): Promise<SplitMaterialLotList> {
    const page = pageRequest({ page: query.page, size: query.size });
    const state = labelState(query.labelState);
    const where = state === 'UNPRINTED'
      ? Prisma.sql`x.unprinted`
      : Prisma.sql`NOT x.unprinted AND ${issuedWindow(query.issuedFrom, query.issuedTo, now)}`;
    const warehouseIds = [query.warehouseId === undefined ? null : BigInt(query.warehouseId), query.terminalWarehouseId ?? null]
      .filter((id): id is bigint => id !== null);
    const base = splitLabelRowsSql(BigInt(query.plantId), warehouseIds, query.pickingOrderId === undefined ? null : BigInt(query.pickingOrderId), state === 'UNPRINTED' ? pendingSplitLotsSql(BigInt(query.plantId)) : null);
    // 한 출고로 함께 생긴 분할 줄과 남은 원래 줄이 이어 붙는다 — 분할 먼저.
    const order = state === 'UNPRINTED'
      ? Prisma.sql`split_at ASC, goods_issue_line_id ASC NULLS FIRST, picking_line_id ASC NULLS FIRST, kind_order ASC, lot_id ASC`
      : Prisma.sql`split_at DESC, goods_issue_line_id DESC NULLS LAST, picking_line_id DESC NULLS LAST, kind_order ASC, lot_id DESC`;
    const [rows, [counts]] = await Promise.all([
      this.prisma.$queryRaw<SplitLabelRow[]>`
        SELECT * FROM (${base}) x WHERE ${where} ORDER BY ${order} LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.$queryRaw<{ total: bigint; unprinted: bigint }[]>`
        SELECT COUNT(*) FILTER (WHERE ${where}) AS total, COUNT(*) FILTER (WHERE x.unprinted) AS unprinted
          FROM (${base}) x`,
    ]);
    return { ...pagedResponse(await splitLabelViews(this.prisma, rows), Number(counts.total), page), unprintedCount: Number(counts.unprinted) };
  }
}

export async function splitLabelViews(prisma: PrismaService, rows: readonly SplitLabelRow[]): Promise<SplitMaterialLotView[]> {
  const pickingLineIdsOf = (row: SplitLabelRow): bigint[] => (row.row_kind === 'SPLIT' && row.picking_line_id !== null ? [row.picking_line_id] : []);
  const [suppliers, demandOf] = await Promise.all([
    materialLotSuppliers(prisma, rows.map((row) => row.lot_id)),
    demandWorkOrdersByPickingLine(prisma, rows.flatMap(pickingLineIdsOf)),
  ]);
  return rows.map((row) => view(row, suppliers.get(row.lot_id) ?? null, demandOf(pickingLineIdsOf(row))));
}

function view(row: SplitLabelRow, supplier: LotSupplier | null, demand: DemandWorkOrderView[]): SplitMaterialLotView {
  return {
    rowKind: row.row_kind,
    lotId: Number(row.lot_id),
    lotNo: row.lot_no,
    statusCode: row.status_code,
    lifecycleStatusCode: row.lifecycle_status_code,
    item: { itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name, itemSpec: row.erp_spec },
    uomId: Number(row.uom_id),
    uomCode: row.uom_code,
    // 라벨 수량 — `materialLotLabelQtySql`(반납 LOT 은 실물, 아니면 처음 수량 − 부분 출고로 떼어 낸 양 · 피처 019 · #407).
    qty: Number(row.label_qty),
    labelQtyChanged: row.label_qty_changed,
    supplier: supplier === null ? null : { supplierId: supplier.id, supplierCode: supplier.code, supplierName: supplier.name },
    parentLot: row.parent_lot_id === null || row.parent_lot_no === null ? null : { lotId: Number(row.parent_lot_id), lotNo: row.parent_lot_no },
    splitAt: row.split_at.toISOString(),
    goodsIssue: row.goods_issue_id === null || row.goods_issue_no === null || row.goods_issue_line_id === null || row.line_no === null ? null : {
      goodsIssueId: Number(row.goods_issue_id), goodsIssueNo: row.goods_issue_no,
      goodsIssueLineId: Number(row.goods_issue_line_id), lineNo: row.line_no,
    },
    pickingOrder: row.picking_order_id === null || row.picking_order_no === null || row.picking_line_id === null || row.picking_line_no === null ? null : {
      pickingOrderId: Number(row.picking_order_id), pickingOrderNo: row.picking_order_no,
      pickingLineId: Number(row.picking_line_id), lineNo: row.picking_line_no,
    },
    location: row.label_location_id === null || row.label_location_code === null ? null : {
      locationId: Number(row.label_location_id), locationCode: row.label_location_code, aliasName: row.label_location_alias,
    },
    sourceWarehouse: {
      warehouseId: Number(row.source_warehouse_id), warehouseCode: row.source_warehouse_code, warehouseName: row.source_warehouse_name,
    },
    destination: row.warehouse_code === null || row.location_code === null
      ? null : { warehouseCode: row.warehouse_code, locationCode: row.location_code, systemRoleCode: row.location_system_role_code },
    labelIssue: row.issue_count === null || row.last_issued_at === null ? null : {
      issueCount: Number(row.issue_count),
      lastIssueSeq: row.last_issue_seq ?? 0,
      lastPrintOutcomeCode: row.last_outcome,
      lastIssuedAt: row.last_issued_at.toISOString(),
    },
    demandWorkOrders: demand,
  };
}

/**
 * 묶음 라벨로 대신하는 분할 줄(사용자 결정 2026-12-23) — 묶음으로 나간 LOT 은 제 라벨을 찍지 않아 목록에 두지 않는다.
 * 출고 취소·되돌림으로 보낸 창고에 다시 있거나 반납된 LOT 은 묶음을 벗어났으니 제 라벨이 필요하다.
 */
const COVERED_BY_BUNDLE_LABEL = Prisma.sql`(l.row_kind = 'SPLIT' AND (l.issue_count IS NULL OR l.last_outcome IS NOT DISTINCT FROM ${FAILED})
  AND EXISTS (
    SELECT 1 FROM logistics.goods_issue_line gil JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
     WHERE gil.lot_id = l.lot_id AND gi.bundled AND ${ISSUED_OUT_SQL}
       AND NOT EXISTS (SELECT 1 FROM inventory.inventory_balance b
                        WHERE b.lot_id = l.lot_id AND b.warehouse_id = gi.source_warehouse_id AND b.on_hand_qty > 0))
  AND NOT EXISTS (SELECT 1 FROM production.material_return_line r WHERE r.lot_id = l.lot_id))`;

/**
 * P-01-02 줄 — LOT 하나에 한 줄.
 * - 분할(`SPLIT`): 원천 `GOODS_ISSUE_SPLIT` LOT · 피킹 때 나눈 소포장(`PICKING_SPLIT` · 출고 전부터 · 되돌린 것은 빼고). 미발행 = 발행 기록 없음 또는 마지막 인쇄 실패.
 * - 남은 원래(`REMAINING_PARENT` · #407): 부분 출고로 직속 분할 자식이 난 LOT 중 **첫 라벨이 마지막 분할보다 앞선 것**
 *   (그 라벨 수량이 처음 수량이다). 재고가 0 이고 분할 뒤 다시 찍은 적이 없으면 줄이 없다 — 전량을 소포장으로 나눠
 *   붙일 실물이 없다. 분할 LOT 이 라벨을 찍은 뒤 다시 부분 출고되면 이 줄로 바뀐다. 출고·분할 시각은
 *   마지막 분할의 것이다. 미발행 = (마지막 라벨이 마지막 분할보다 앞섬 또는 마지막 인쇄 실패) 이고 재고가 남아 있음 —
 *   다 쓰거나 폐기해 붙일 실물이 없으면 대기에 두지 않는다(사용자 결정 2026-12-04).
 * - 마지막 라벨 뒤에 재고 조정으로 수량이 바뀐(「수량 변경」 · omf-all-around#458) LOT 도 재고가 남아 있으면 미발행이다.
 *
 * `candidates` 는 볼 LOT 을 고르는 질의(`lot_id` 한 칸)다 — 그 LOT 의 줄만 만든다. null 이면 공장 전체다.
 */
export function splitLabelRowsSql(plantId: bigint, warehouseIds: readonly bigint[], pickingOrderId: bigint | null, candidates: Prisma.Sql | null): Prisma.Sql {
  // 출고 전 소포장은 출고가 없다 — 피킹 지시의 창고가 출고 창고다.
  const filters = [
    ...warehouseIds.map((id) => Prisma.sql` AND sw.warehouse_id = ${id}`),
    ...(pickingOrderId === null ? [] : [Prisma.sql` AND po.picking_order_id = ${pickingOrderId}`]),
  ];
  const narrowed = filters.length === 0 ? Prisma.empty : Prisma.join(filters, '');
  const candidate = candidates === null ? Prisma.empty : Prisma.sql`candidate AS MATERIALIZED (${candidates}), `;
  const inCandidates = (column: string): Prisma.Sql =>
    candidates === null ? Prisma.empty : Prisma.sql` AND ${Prisma.raw(column)} IN (SELECT lot_id FROM candidate)`;
  return Prisma.sql`
    -- 원래 LOT 의 마지막 바뀜(split_at) = 떼어 낸 분할·되돌린 소포장(사용자 결정 2026-12-21) 중 늦은 것. 소포장을 모두 되돌려도 줄이 남는다.
    WITH ${candidate}child AS (
      SELECT DISTINCT ON (c.parent_lot_id) c.parent_lot_id AS lot_id, c.source_type_code AS child_source, c.source_id AS child_source_id,
             COALESCE(m.changed_at, r.occurred_at, c.created_at) AS split_at,
             MAX(CASE WHEN m.changed_at IS NULL THEN COALESCE(r.occurred_at, c.created_at) END) OVER (PARTITION BY c.parent_lot_id) AS live_split_at
        FROM trace.lot c
        LEFT JOIN LATERAL (
          SELECT r.occurred_at FROM trace.lot_relation r
           WHERE r.target_lot_id = c.lot_id AND r.relation_type_code = ${SPLIT_RELATION} LIMIT 1
        ) r ON true
        LEFT JOIN LATERAL (
          SELECT h.changed_at FROM trace.lot_lifecycle_history h
           WHERE h.lot_id = c.lot_id AND h.transition_code = ${PICKING_SPLIT_MERGED.transitionCode} ORDER BY h.changed_at DESC LIMIT 1
        ) m ON c.source_type_code = ${PICKING_SPLIT_SOURCE} AND c.lifecycle_status_code = ${VOIDED}
       WHERE (${LIVE_SPLIT('c')} OR m.changed_at IS NOT NULL) AND c.plant_id = ${plantId}${inCandidates('c.parent_lot_id')}
       ORDER BY c.parent_lot_id, COALESCE(m.changed_at, r.occurred_at, c.created_at) DESC, c.lot_id DESC
    ), own AS (
      SELECT l.lot_id, COALESCE(r.occurred_at, l.created_at) AS split_at
        FROM trace.lot l
        LEFT JOIN LATERAL (
          SELECT r.occurred_at FROM trace.lot_relation r
           WHERE r.target_lot_id = l.lot_id AND r.relation_type_code = ${SPLIT_RELATION} LIMIT 1
        ) r ON true
       WHERE ${LIVE_SPLIT('l')} AND l.plant_id = ${plantId}${inCandidates('l.lot_id')}
    ), kinded AS (
      SELECT l.*, ${labelQtyChangedSql('l', Prisma.sql`${LABEL}`)} AS label_qty_changed, x.issue_count, x.first_issued_at, x.last_issue_seq, x.last_outcome, x.last_issued_at,
             ch.child_source, ch.child_source_id, ch.split_at AS child_split_at, ch.live_split_at AS child_live_split_at, own.split_at AS own_split_at,
             CASE WHEN ch.lot_id IS NOT NULL AND x.first_issued_at < ch.split_at
                       AND (x.last_issued_at > ch.split_at
                            OR COALESCE((SELECT SUM(b.on_hand_qty) FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id), 0) > 0)
                  THEN 'REMAINING_PARENT'
                  -- 숨긴 원래 LOT 이 그 자신 분할 LOT 이어도 분할 줄로 되살리지 않는다 — 붙일 실물이 없다.
                  WHEN ch.lot_id IS NOT NULL AND x.first_issued_at < ch.split_at THEN NULL
                  WHEN own.lot_id IS NOT NULL THEN 'SPLIT' END AS row_kind
        -- 후보(분할 부모·분할 LOT)에서 출발한다 — 공장 LOT 전부를 읽고 거르면 LOT 이 쌓일수록 느려진다(성능 #1395).
        FROM (SELECT lot_id FROM child UNION SELECT lot_id FROM own) k
        JOIN trace.lot l ON l.lot_id = k.lot_id
        LEFT JOIN child ch ON ch.lot_id = l.lot_id
        LEFT JOIN own ON own.lot_id = l.lot_id
        ${LAST_LABEL}
       WHERE l.plant_id = ${plantId} AND (ch.lot_id IS NOT NULL OR own.lot_id IS NOT NULL)
    )
    SELECT l.row_kind, CASE l.row_kind WHEN 'SPLIT' THEN 0 ELSE 1 END AS kind_order,
           l.lot_id, l.lot_no, l.status_code, l.lifecycle_status_code, i.item_id, i.item_code, i.item_name, i.erp_spec,
           u.uom_id, u.uom_code, ${materialLotLabelQtySql('l')} AS label_qty,
           l.label_qty_changed, p.lot_id AS parent_lot_id, p.lot_no AS parent_lot_no,
           CASE l.row_kind WHEN 'SPLIT' THEN l.own_split_at ELSE l.child_split_at END AS split_at,
           gi.goods_issue_id, gi.goods_issue_no, gil.goods_issue_line_id, gil.line_no,
           -- 「찍음」 기간은 출고일 — 출고 전 소포장은 나눈 날로 본다.
           COALESCE(gi.issued_at, CASE l.row_kind WHEN 'SPLIT' THEN l.own_split_at ELSE l.child_split_at END) AS issued_at,
           po.picking_order_id, po.picking_order_no, pl.picking_line_id, pl.line_no AS picking_line_no,
           lloc.location_id AS label_location_id, lloc.location_code AS label_location_code, lloc.alias_name AS label_location_alias,
           sw.warehouse_id AS source_warehouse_id, sw.warehouse_code AS source_warehouse_code, sw.warehouse_name AS source_warehouse_name,
           CASE l.row_kind WHEN 'SPLIT' THEN w.warehouse_code END AS warehouse_code,
           CASE l.row_kind WHEN 'SPLIT' THEN loc.location_code END AS location_code,
           CASE l.row_kind WHEN 'SPLIT' THEN loc.system_role_code END AS location_system_role_code,
           l.issue_count, l.last_issue_seq, l.last_outcome, l.last_issued_at,
           CASE l.row_kind
             WHEN 'SPLIT' THEN (l.issue_count IS NULL OR l.last_outcome = ${FAILED})
             -- 소포장을 모두 되돌리면 떼어 낸 분할이 없다(NULL) — 「찍음」 보기에서도 빠지지 않게 거짓으로 둔다.
             ELSE (COALESCE(l.last_issued_at < l.child_live_split_at, false) OR ${mergedSinceLabelSql('l', Prisma.sql`l.last_issued_at`)} OR l.last_outcome = ${FAILED})
                  AND COALESCE((SELECT SUM(b.on_hand_qty) FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id), 0) > 0
           END
           -- 「수량 변경」(#458)도 다시 찍을 LOT 이다 — 붙일 실물이 남아 있으면 발행 대기에 둔다(찍음 보기는 출고일로 걸러 숨는다).
           OR (l.label_qty_changed
               AND COALESCE((SELECT SUM(b.on_hand_qty) FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id), 0) > 0) AS unprinted
      FROM kinded l
      JOIN mdm.item i ON i.item_id = l.item_id
      JOIN mdm.uom u ON u.uom_id = l.uom_id
      LEFT JOIN trace.lot p ON p.lot_id = l.parent_lot_id
      CROSS JOIN LATERAL (
        SELECT CASE l.row_kind WHEN 'SPLIT' THEN l.source_type_code ELSE l.child_source END AS src,
               CASE l.row_kind WHEN 'SPLIT' THEN l.source_id ELSE l.child_source_id END AS src_id
      ) k
      -- 소포장 줄의 출고 = 그 소포장을 낸(나갔고 취소가 끝나지 않은) 출고 줄. 잔량 줄은 마지막 분할이 소포장이면 출고가 없다.
      LEFT JOIN LATERAL (
        SELECT gil.goods_issue_line_id FROM logistics.goods_issue_line gil
          JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
         WHERE k.src = ${PICKING_SPLIT_SOURCE} AND l.row_kind = 'SPLIT' AND gil.lot_id = l.lot_id AND ${ISSUED_OUT_SQL}
         ORDER BY gi.issued_at DESC, gil.goods_issue_line_id DESC LIMIT 1
      ) bag_issue ON true
      LEFT JOIN logistics.goods_issue_line gil
        ON gil.goods_issue_line_id = CASE WHEN k.src = ${GOODS_ISSUE_SPLIT_SOURCE} THEN k.src_id ELSE bag_issue.goods_issue_line_id END
      LEFT JOIN logistics.goods_issue gi ON gi.goods_issue_id = gil.goods_issue_id
      LEFT JOIN logistics.picking_line pl
        ON pl.picking_line_id = CASE WHEN k.src = ${PICKING_SPLIT_SOURCE} THEN k.src_id ELSE gil.picking_line_id END
      LEFT JOIN logistics.picking_order po ON po.picking_order_id = pl.picking_order_id
      -- 닫힌 피킹이 지운 라인의 소포장(선반 재고 · 사용자 결정 2026-12-21)은 재고가 있는 창고로 본다.
      JOIN mdm.warehouse sw ON sw.warehouse_id = COALESCE(gi.source_warehouse_id, po.warehouse_id,
        (SELECT b.warehouse_id FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id ORDER BY b.on_hand_qty DESC, b.inventory_balance_id DESC LIMIT 1))
      -- 라벨 위치: 출고 전 소포장은 재고가 있는 자리 · 잔량 줄은 원래 LOT 재고가 남은 자리(둘 이상이면 마지막 분할이 난 자리).
      LEFT JOIN LATERAL (
        SELECT CASE
          WHEN l.row_kind = 'SPLIT' AND k.src = ${PICKING_SPLIT_SOURCE} AND gil.goods_issue_line_id IS NULL
            THEN COALESCE((SELECT b.location_id FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id AND b.on_hand_qty > 0
                            ORDER BY b.inventory_balance_id DESC LIMIT 1), pl.location_id)
          WHEN l.row_kind = 'REMAINING_PARENT'
            THEN COALESCE((SELECT MIN(b.location_id) FROM inventory.inventory_balance b WHERE b.lot_id = l.lot_id AND b.on_hand_qty > 0
                            HAVING COUNT(DISTINCT b.location_id) = 1),
                          CASE WHEN k.src = ${PICKING_SPLIT_SOURCE} THEN pl.location_id ELSE gil.source_location_id END)
        END AS location_id
      ) label_at ON true
      LEFT JOIN mdm.location lloc ON lloc.location_id = label_at.location_id
      LEFT JOIN mdm.location loc ON gi.destination_type_code = 'LOCATION' AND loc.location_id = gi.destination_id
      LEFT JOIN mdm.warehouse w ON w.warehouse_id = loc.warehouse_id
     WHERE l.row_kind IS NOT NULL AND NOT ${COVERED_BY_BUNDLE_LABEL}${narrowed}`;
}

/**
 * 발행 대기일 수 있는 LOT — 대기 보기는 여기서만 출발한다. 찍고 다 쓴 봉지는 날마다 쌓이는데, 분할 LOT 을 전부 줄로 풀어 놓고
 * 거르면 쌓인 만큼 느려진다(찍고 나간 봉지 10만 개 · 대기 700개를 200줄씩 읽는 데 10초 → 0.7초 · 2026-12-25 실측).
 * ⛔ 위 `unprinted` 식이 참이려면 아래 셋 중 하나여야 한다 — 그 식을 고치면 여기도 같이 고친다.
 *   ① 분할 줄: 라벨 발행 기록이 없다 ② 실패한 인쇄가 있다 ③ 재고가 남아 있고, 떼어 낸 분할이 있거나(잔량 줄) 재고 조정 줄이 있다(「수량 변경」).
 */
export function pendingSplitLotsSql(plantId: bigint): Prisma.Sql {
  return Prisma.sql`
      SELECT l.lot_id FROM trace.lot l
       WHERE ${LIVE_SPLIT('l')} AND l.plant_id = ${plantId}
         AND NOT EXISTS (SELECT 1 FROM app.document_issue_log d
                          WHERE d.target_type_code = 'LOT' AND d.target_id = l.lot_id AND d.document_type_code = ${LABEL})
      UNION
      SELECT d.target_id FROM app.document_issue_log d
       WHERE d.target_type_code = 'LOT' AND d.document_type_code = ${LABEL} AND d.print_outcome_code = ${FAILED}
      UNION
      SELECT s.lot_id FROM (
        SELECT c.parent_lot_id AS lot_id FROM trace.lot c
         WHERE c.source_type_code IN (${Prisma.join(MATERIAL_SPLIT_SOURCES)}) AND c.plant_id = ${plantId} AND c.parent_lot_id IS NOT NULL
        UNION
        SELECT al.lot_id FROM inventory.inventory_adjustment_line al WHERE al.lot_id IS NOT NULL
      ) s
       WHERE EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id = s.lot_id AND b.on_hand_qty > 0)`;
}

export function labelState(value: string | undefined): LabelState {
  if (value === undefined) return 'UNPRINTED';
  if ((LABEL_STATES as readonly string[]).includes(value)) return value as LabelState;
  throw new ContractException(HttpStatus.BAD_REQUEST, [field('labelState', ERROR_CODE.INVALID, 'UNPRINTED·PRINTED 중 하나입니다.')]);
}

/** 「찍음」의 출고일 폭 — UTC 하루 경계(출고 목록 `issuedAtWhere` 와 같다). 기본은 오늘까지 최근 7일이다. */
export function issuedWindow(from: string | undefined, to: string | undefined, now: Date): Prisma.Sql {
  const end = to === undefined ? startOfUtcDay(now) : new Date(`${to}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + 1);
  const start = from === undefined ? new Date(end.getTime() - PRINTED_DEFAULT_DAYS * 86_400_000) : new Date(`${from}T00:00:00.000Z`);
  return Prisma.sql`x.issued_at >= ${start} AND x.issued_at < ${end}`;
}

function startOfUtcDay(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}
