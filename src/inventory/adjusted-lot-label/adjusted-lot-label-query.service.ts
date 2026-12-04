import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { productionLotLabelQty } from '../../app/document-issue/production-lot-label-qty';
import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { inboundLineLotSql, materialLotLabelQty, productionRootOf } from '../../core/lot';
import { PRODUCED_LOT_TYPES } from '../../core/lot/lot-type';
import { PrismaService } from '../../prisma/prisma.service';

export const STOCK_ADJUSTMENT_REISSUE_REASON = 'STOCK_ADJUSTMENT';
/** 이 화면이 낸 라벨의 비고 머리 — 사람이 사유를 골라 다시 찍은 라벨도 이 화면 것이다(사유 코드로는 못 가른다). */
export const ADJUSTED_LABEL_REMARK = '수량 변경 라벨';
const LABEL_STATES = ['PENDING', 'DONE'] as const;
type LabelState = (typeof LABEL_STATES)[number];
/** 라벨을 낼 수 있는 품질 상태 — 자재·생산 LOT 라벨 발행 자격과 같다(`document-issue-create-rules`). */
const ISSUABLE_STATUS = ['INSPECTION_PENDING', 'NORMAL'];

export interface AdjustedLotLabelQuery {
  labelState?: string;
  lotNo?: string;
  page?: number;
  size?: number;
}

/** 계약 `AdjustedLotLabel` — 창고 POP 「수량 변경 라벨」 한 줄(omf-all-around#408). */
export interface AdjustedLotLabelView {
  lotId: number;
  lotNo: string;
  lotTypeCode: string;
  documentTypeCode: 'MATERIAL_LOT_LABEL' | 'PRODUCTION_LOT_LABEL';
  item: { itemId: number; itemCode: string; itemName: string };
  qty: number;
  previousQty: number | null;
  uomCode: string;
  locationCode: string | null;
  adjustment: {
    inventoryAdjustmentNo: string;
    reasonCode: string;
    reasonName: string | null;
    fromCount: boolean;
    adjustedAt: string;
  };
  supplier: { supplierCode: string; supplierName: string } | null;
  workOrderNo: string | null;
  labelIssue: { lastIssueSeq: number; lastPrintOutcomeCode: string | null; lastIssuedAt: string } | null;
}

export type AdjustedLotLabelList = PagedResponse<AdjustedLotLabelView> & { pendingCount: number };

export interface AdjustedLotRow {
  lot_id: bigint; lot_no: string; lot_type_code: string;
  item_id: bigint; item_code: string; item_name: string; uom_code: string;
  qty: Prisma.Decimal; locations: string | null;
  adjusted_at: Date; posted_at: Date; inventory_adjustment_no: string; inventory_count_id: bigint | null; reason_code: string; reason_name: string | null;
  last_issue_seq: number | null; last_outcome: string | null; last_issued_at: Date | null;
  /** 실제로 찍힌(인쇄 실패가 아닌) 마지막 라벨 — 예전 수량을 다시 셀 기준. */
  printed_issued_at: Date | null; printed_own: boolean | null;
  pending: boolean;
}

/**
 * 단말 창고에서 재고 조정(실사 차이 조정 포함)이 반영된 LOT 과 그 라벨 상태.
 * 출력 대기 = 마지막 라벨이 없거나, 마지막 조정이 원장에 반영된 순간보다 앞이거나, 마지막 인쇄가 실패. 출력 완료 = 그 밖.
 * ⭐ 비교는 반영 시각(`adjusted_at` · 발생 시각이라 지난 날로 적힐 수 있다)이 아니라 원장 줄이 생긴 순간이다 —
 *    라벨을 찍은 뒤 지난 날짜로 반영한 조정이 다시 대기에 올라와야 한다.
 * 이 창고에 재고가 없는 LOT(합 ≤ 0)과 라벨을 낼 수 없는 품질 상태의 LOT 은 빠진다.
 */
const LABEL_TYPE_SQL = Prisma.sql`CASE WHEN l.lot_type_code = 'MATERIAL' THEN 'MATERIAL_LOT_LABEL' ELSE 'PRODUCTION_LOT_LABEL' END`;

export function adjustedLotsSql(plantId: bigint, warehouseId: bigint, lotId?: bigint): Prisma.Sql {
  return Prisma.sql`
    WITH adj AS (
      SELECT DISTINCT ON (al.lot_id) al.lot_id, a.adjusted_at, COALESCE(t.created_at, a.updated_at) AS posted_at,
             a.inventory_adjustment_no, a.inventory_count_id, al.reason_code
        FROM inventory.inventory_adjustment_line al
        JOIN inventory.inventory_adjustment a ON a.inventory_adjustment_id = al.inventory_adjustment_id
        JOIN mdm.location loc ON loc.location_id = al.location_id
        LEFT JOIN inventory.inventory_transaction_line t ON t.inventory_transaction_line_id = al.inventory_transaction_line_id
       WHERE a.status_code = 'POSTED' AND a.adjusted_at IS NOT NULL AND al.lot_id IS NOT NULL
         AND loc.warehouse_id = ${warehouseId}
         ${lotId === undefined ? Prisma.empty : Prisma.sql`AND al.lot_id = ${lotId}`}
       ORDER BY al.lot_id, COALESCE(t.created_at, a.updated_at) DESC, al.inventory_adjustment_line_id DESC
    ), bal AS (
      SELECT b.lot_id, SUM(b.on_hand_qty) AS qty,
             string_agg(DISTINCT loc.location_code, ', ') FILTER (WHERE b.on_hand_qty > 0) AS locations
        FROM inventory.inventory_balance b
        JOIN mdm.location loc ON loc.location_id = b.location_id
       WHERE b.warehouse_id = ${warehouseId} AND b.lot_id IN (SELECT lot_id FROM adj)
       GROUP BY b.lot_id
      HAVING SUM(b.on_hand_qty) > 0
    )
    SELECT l.lot_id, l.lot_no, l.lot_type_code, i.item_id, i.item_code, i.item_name, u.uom_code,
           bal.qty, bal.locations, adj.adjusted_at, adj.posted_at, adj.inventory_adjustment_no, adj.inventory_count_id, adj.reason_code,
           (SELECT cv.code_name FROM mdm.code_value cv JOIN mdm.code_group cg ON cg.code_group_id = cv.code_group_id
             WHERE cg.group_code = 'INVENTORY_ADJUSTMENT_REASON' AND cv.code = adj.reason_code LIMIT 1) AS reason_name,
           x.last_issue_seq, x.last_outcome, x.last_issued_at, y.printed_issued_at, y.printed_own,
           (x.last_issued_at IS NULL OR x.last_issued_at < adj.posted_at OR x.last_outcome = 'FAILED') AS pending
      FROM adj
      JOIN bal ON bal.lot_id = adj.lot_id
      JOIN trace.lot l ON l.lot_id = adj.lot_id
      JOIN mdm.item i ON i.item_id = l.item_id
      JOIN mdm.uom u ON u.uom_id = l.uom_id
      LEFT JOIN LATERAL (
        SELECT d.issue_seq AS last_issue_seq, d.print_outcome_code AS last_outcome, d.issued_at AS last_issued_at
          FROM app.document_issue_log d
         WHERE d.target_type_code = 'LOT' AND d.target_id = l.lot_id AND d.document_type_code = ${LABEL_TYPE_SQL}
         ORDER BY d.issued_at DESC, d.document_issue_log_id DESC LIMIT 1
      ) x ON true
      LEFT JOIN LATERAL (
        SELECT d.issued_at AS printed_issued_at, COALESCE(d.remarks LIKE ${`${ADJUSTED_LABEL_REMARK} · %`}, false) AS printed_own
          FROM app.document_issue_log d
         WHERE d.target_type_code = 'LOT' AND d.target_id = l.lot_id AND d.document_type_code = ${LABEL_TYPE_SQL}
           AND d.print_outcome_code IS DISTINCT FROM 'FAILED'
         ORDER BY d.issued_at DESC, d.document_issue_log_id DESC LIMIT 1
      ) y ON true
     WHERE l.plant_id = ${plantId}
       AND l.status_code IN (${Prisma.join(ISSUABLE_STATUS)})
       AND l.lot_type_code IN (${Prisma.join(['MATERIAL', ...PRODUCED_LOT_TYPES])})`;
}

export function documentTypeOf(lotTypeCode: string): 'MATERIAL_LOT_LABEL' | 'PRODUCTION_LOT_LABEL' {
  return lotTypeCode === 'MATERIAL' ? 'MATERIAL_LOT_LABEL' : 'PRODUCTION_LOT_LABEL';
}

@Injectable()
export class AdjustedLotLabelQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: AdjustedLotLabelQuery, plantId: bigint, warehouseId: bigint): Promise<AdjustedLotLabelList> {
    const page = pageRequest({ page: query.page, size: query.size });
    const state = labelState(query.labelState);
    const where = state === 'PENDING' ? Prisma.sql`pending` : Prisma.sql`NOT pending`;
    const lotNo = query.lotNo?.trim();
    const lotFilter = lotNo ? Prisma.sql`AND lot_no ILIKE ${`%${lotNo.replace(/[\\%_]/g, (c) => `\\${c}`)}%`}` : Prisma.empty;
    const base = adjustedLotsSql(plantId, warehouseId);
    const order = state === 'PENDING' ? Prisma.sql`posted_at DESC, lot_id DESC` : Prisma.sql`last_issued_at DESC, lot_id DESC`;
    const [rows, [counts]] = await Promise.all([
      this.prisma.$queryRaw<AdjustedLotRow[]>`
        SELECT * FROM (${base}) b WHERE ${where} ${lotFilter} ORDER BY ${order} LIMIT ${page.take} OFFSET ${page.skip}`,
      this.prisma.$queryRaw<{ total: bigint; pending: bigint }[]>`
        SELECT COUNT(*) FILTER (WHERE ${where} ${lotFilter}) AS total, COUNT(*) FILTER (WHERE pending) AS pending FROM (${base}) b`,
    ]);
    const extras = await this.extrasOf(rows, warehouseId, state === 'PENDING');
    return {
      ...pagedResponse(rows.map((row) => adjustedLotLabelView(row, extras)), Number(counts.total), page),
      pendingCount: Number(counts.pending),
    };
  }

  private async extrasOf(rows: AdjustedLotRow[], warehouseId: bigint, withPrevious: boolean): Promise<AdjustedLotExtras> {
    const material = rows.filter((row) => row.lot_type_code === 'MATERIAL').map((row) => row.lot_id);
    const produced = rows.filter((row) => row.lot_type_code !== 'MATERIAL').map((row) => row.lot_id);
    const [suppliers, workOrders, previous] = await Promise.all([
      this.suppliersOf(material),
      this.workOrdersOf(produced),
      withPrevious ? this.previousQtyOf(rows, warehouseId) : Promise.resolve(new Map<bigint, Prisma.Decimal>()),
    ]);
    return { suppliers, workOrders, previous };
  }

  /**
   * 예전 라벨(인쇄 실패가 아닌 마지막 라벨)에 찍힌 수량. 찍은 수량은 기록하지 않으므로 다시 계산한다.
   *  - 마지막 라벨이 이 화면에서 낸 것(비고 「수량 변경 라벨 · …」 — 사유를 골라 다시 찍은 것 포함) → 그때의 창고 재고 = 지금 재고 − 그 뒤 이 창고 원장 증감.
   *  - 다른 라벨 → 그 라벨이 찍는 식(자재 `materialLotLabelQty` · 생산 `productionLotLabelQty`).
   *  - 라벨이 없으면 없다.
   */
  private async previousQtyOf(rows: AdjustedLotRow[], warehouseId: bigint): Promise<Map<bigint, Prisma.Decimal>> {
    const labeled = rows.filter((row) => row.printed_issued_at !== null);
    const own = labeled.filter((row) => row.printed_own === true);
    const other = labeled.filter((row) => row.printed_own !== true);
    const [material, produced, deltas] = await Promise.all([
      materialLotLabelQty(this.prisma, other.filter((row) => row.lot_type_code === 'MATERIAL').map((row) => row.lot_id)),
      productionLotLabelQty(this.prisma, other.filter((row) => row.lot_type_code !== 'MATERIAL').map((row) => row.lot_id)),
      this.ledgerDeltaSince(own, warehouseId),
    ]);
    const result = new Map<bigint, Prisma.Decimal>([...material, ...produced]);
    for (const row of own) result.set(row.lot_id, new Prisma.Decimal(row.qty).minus(deltas.get(row.lot_id) ?? 0));
    return result;
  }

  private async ledgerDeltaSince(rows: AdjustedLotRow[], warehouseId: bigint): Promise<Map<bigint, Prisma.Decimal>> {
    if (rows.length === 0) return new Map();
    const pairs = Prisma.join(rows.map((row) => Prisma.sql`(${row.lot_id}::bigint, ${row.printed_issued_at}::timestamptz)`));
    const found = await this.prisma.$queryRaw<{ lot_id: bigint; delta: Prisma.Decimal }[]>`
      SELECT p.lot_id,
             COALESCE(SUM(CASE WHEN t.to_warehouse_id = ${warehouseId} THEN t.qty ELSE 0 END
                        - CASE WHEN t.from_warehouse_id = ${warehouseId} THEN t.qty ELSE 0 END), 0) AS delta
        FROM (VALUES ${pairs}) AS p(lot_id, since)
        LEFT JOIN inventory.inventory_transaction_line t ON t.lot_id = p.lot_id AND t.created_at > p.since
       GROUP BY p.lot_id`;
    return new Map(found.map((row) => [row.lot_id, new Prisma.Decimal(row.delta)]));
  }

  /** 공급사는 원조 LOT 의 입하에서 — 분할 LOT 라벨 목록(`split-material-lot-query`)과 같은 규칙. */
  private async suppliersOf(lotIds: bigint[]): Promise<Map<bigint, { code: string; name: string }>> {
    if (lotIds.length === 0) return new Map();
    const rows = await this.prisma.$queryRaw<{ lot_id: bigint; partner_code: string; partner_name: string }[]>`
      WITH RECURSIVE up(lot_id, ancestor_id) AS (
        SELECT l.lot_id, l.lot_id FROM trace.lot l WHERE l.lot_id = ANY(${lotIds}::bigint[])
        UNION
        SELECT up.lot_id, a.parent_lot_id FROM up JOIN trace.lot a ON a.lot_id = up.ancestor_id WHERE a.parent_lot_id IS NOT NULL
      )
      SELECT DISTINCT ON (up.lot_id) up.lot_id, sp.partner_code, sp.partner_name
        FROM up
        JOIN trace.lot rt ON rt.lot_id = up.ancestor_id AND rt.parent_lot_id IS NULL
        LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = rt.inbound_lot_id
        LEFT JOIN LATERAL (
          SELECT ir.supplier_id FROM logistics.inbound_receipt_line irl
            JOIN logistics.inbound_receipt ir ON ir.inbound_receipt_id = irl.inbound_receipt_id
           WHERE ${Prisma.raw(inboundLineLotSql('rt', 'irl'))}
           ORDER BY ir.receipt_datetime, irl.inbound_receipt_line_id LIMIT 1
        ) ir ON true
        JOIN mdm.partner sp ON sp.partner_id = COALESCE(il.supplier_id, ir.supplier_id)
       ORDER BY up.lot_id`;
    return new Map(rows.map((row) => [row.lot_id, { code: row.partner_code, name: row.partner_name }]));
  }

  /** 생산 LOT 라벨의 W/O — 분리 자식은 분할 뿌리의 W/O(생산 LOT 라벨 렌디션과 같다). */
  private async workOrdersOf(lotIds: bigint[]): Promise<Map<bigint, string>> {
    const roots = await productionRootOf(this.prisma, lotIds);
    const workOrderIds = [...new Set([...roots.values()].flatMap((root) => (root === null ? [] : [root.workOrderId])))];
    if (workOrderIds.length === 0) return new Map();
    const orders = await this.prisma.work_order.findMany({
      where: { work_order_id: { in: workOrderIds } },
      select: { work_order_id: true, work_order_no: true },
    });
    const noOf = new Map(orders.map((order) => [order.work_order_id, order.work_order_no]));
    const result = new Map<bigint, string>();
    for (const [lotId, root] of roots) {
      const no = root === null ? undefined : noOf.get(root.workOrderId);
      if (no !== undefined) result.set(lotId, no);
    }
    return result;
  }
}

export interface AdjustedLotExtras {
  suppliers: Map<bigint, { code: string; name: string }>;
  workOrders: Map<bigint, string>;
  previous: Map<bigint, Prisma.Decimal>;
}

export function adjustedLotLabelView(row: AdjustedLotRow, extras: AdjustedLotExtras): AdjustedLotLabelView {
  const supplier = extras.suppliers.get(row.lot_id);
  const previous = extras.previous.get(row.lot_id);
  return {
    lotId: Number(row.lot_id),
    lotNo: row.lot_no,
    lotTypeCode: row.lot_type_code,
    documentTypeCode: documentTypeOf(row.lot_type_code),
    item: { itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name },
    qty: Number(row.qty),
    previousQty: previous === undefined ? null : Number(previous),
    uomCode: row.uom_code,
    locationCode: row.locations,
    adjustment: {
      inventoryAdjustmentNo: row.inventory_adjustment_no,
      reasonCode: row.reason_code,
      reasonName: row.reason_name,
      fromCount: row.inventory_count_id !== null,
      adjustedAt: row.adjusted_at.toISOString(),
    },
    supplier: supplier === undefined ? null : { supplierCode: supplier.code, supplierName: supplier.name },
    workOrderNo: extras.workOrders.get(row.lot_id) ?? null,
    labelIssue: row.last_issued_at === null ? null : {
      lastIssueSeq: row.last_issue_seq ?? 0,
      lastPrintOutcomeCode: row.last_outcome,
      lastIssuedAt: row.last_issued_at.toISOString(),
    },
  };
}

function labelState(value: string | undefined): LabelState {
  if (value === undefined) return 'PENDING';
  if ((LABEL_STATES as readonly string[]).includes(value)) return value as LabelState;
  throw new ContractException(HttpStatus.BAD_REQUEST, [field('labelState', ERROR_CODE.INVALID, 'PENDING·DONE 중 하나입니다.')]);
}
