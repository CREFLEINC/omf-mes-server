import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse } from '../../common/pagination';
import { STOCK_DIRECT_REGISTRATION_SOURCE } from '../../core/lot';
import { PRODUCTION_WAREHOUSE } from '../../core/material-issue/production-warehouse';
import { IF_GOODS_RECEIPT, IF_WO_CLOSE } from '../../core/outbox';
import { failedDayError } from '../../integration/erp/day/day-status';
import { PrismaService } from '../../prisma/prisma.service';
import { codeList } from '../count/inventory-count-query.service';
import { STOCK_DIRECT_REGISTRATION, linkMessageKey } from './stock-direct-registration-rules';

/** 계약 `StockDirectRegistration` — 처리 이력 한 줄. 결재 상태는 가장 최근 결재 요청의 값이다. */
export interface StockDirectRegistrationView {
  stockDirectRegistrationId: number;
  registrationNo: string;
  /** 엑셀 묶음(omf-all-around#495) — 한 건씩 올린 등록은 비어 있다. */
  stockDirectRegistrationBatchId: number | null;
  batchNo: string | null;
  plantId: number;
  lotTypeCode: string;
  itemId: number;
  itemCode: string;
  itemName: string;
  quantity: number;
  uomId: number;
  uomCode: string;
  warehouseId: number | null;
  warehouseCode: string | null;
  warehouseName: string | null;
  locationId: number | null;
  locationCode: string | null;
  locationAliasName: string | null;
  targetRoutingOperationId: number | null;
  targetOperationSeq: number | null;
  targetProcessName: string | null;
  sourceProcessName: string | null;
  manufacturedOn: string | null;
  packageUomId: number | null;
  packageUomCode: string | null;
  packageCount: number | null;
  qtyPerPackage: number | null;
  reasonCode: string;
  remarks: string | null;
  statusCode: string;
  approvalRequestId: number | null;
  approvalStatusCode: string | null;
  /** 대표 LOT — 봉지마다 LOT 을 만든 등록은 첫 LOT 이다. */
  lotId: number | null;
  lotNo: string | null;
  /** 반영 전엔 만들 LOT 수(`lotCountOf`), 반영 뒤엔 만든 LOT 수. */
  lotCount: number;
  postedAt: string | null;
  createdAt: string;
  createdByName: string | null;
  /** [발주 연결] 한 ERP P/O 라인(자재 · omf-all-around#383). */
  purchaseOrderLineId: number | null;
  erpPurchaseOrderNo: string | null;
  purchaseOrderLineNo: number | null;
  /** [작업지시 연결] 한 ERP W/O(생산). */
  productionOrderId: number | null;
  erpOrderNo: string | null;
  linkedAt: string | null;
  /** 연결이 적재한 ERP 메시지의 상태(PENDING · PROCESSING · DONE · FAILED) — 연결 전이면 비어 있다. */
  erpMessageStatusCode: string | null;
  /** 보는 사람이 이 등록의 지금 차례 결재자인가 — 화면 팝업의 [승인] · [반려]가 이 값으로 보인다. */
  canDecide: boolean;
  versionNo: number;
}

/** 계약 `StockDirectRegistrationDetail` — 상세 · 등록 · 고치기 · 연결의 응답. */
export interface StockDirectRegistrationDetailView extends StockDirectRegistrationView {
  /** 반영이 만든 LOT — 반영 전엔 비어 있다. */
  lots: { lotId: number; lotNo: string }[];
}

export interface StockDirectRegistrationQuery {
  plantId?: number;
  lotTypeCode?: string;
  /** 등록 품목의 유형(쉼표로 여러 값) — 자재 · 제품 재고 관리 탭이 자기 범위만 본다(omf-all-around#495). */
  itemTypeCode?: string[] | string;
  /** 엑셀 묶음의 줄만 — 묶음 상세의 줄 목록(omf-all-around#495). */
  stockDirectRegistrationBatchId?: number;
  /** 처리 이력 상태 — 반영(POSTED)이 먼저, 아니면 가장 최근 결재 상태(화면 칩과 같은 계산). */
  statusCode?: string;
  registrationNo?: string;
  itemId?: number;
  warehouseId?: number;
  locationId?: number;
  lotNo?: string;
  sort?: string;
  page?: number;
  size?: number;
}

/** 승인하면 바로 반영되므로 「승인」 상태는 따로 없다(마지막 승인 = 반영). */
export const ROW_STATUSES = ['PENDING', 'REJECTED', 'POSTED'] as const;

export type StockDirectRegistrationList = PagedResponse<StockDirectRegistrationView> & {
  /** 상태 칩 건수 — 상태 조건만 빼고 같은 조건으로 센다. */
  statusCounts: Record<(typeof ROW_STATUSES)[number], number>;
};

interface Row {
  stock_direct_registration_id: bigint; registration_no: string; plant_id: bigint; lot_type_code: string;
  stock_direct_registration_batch_id: bigint | null; batch_no: string | null;
  item_id: bigint; item_code: string; item_name: string; qty: Prisma.Decimal; uom_id: bigint; uom_code: string;
  warehouse_id: bigint | null; warehouse_code: string | null; warehouse_name: string | null;
  location_id: bigint | null; location_code: string | null; location_alias_name: string | null;
  target_routing_operation_id: bigint | null; target_operation_seq: number | null; target_process_name: string | null;
  source_process_name: string | null; manufactured_on: Date | null;
  package_uom_id: bigint | null; package_uom_code: string | null; package_count: number | null; qty_per_package: Prisma.Decimal | null;
  reason_code: string; remarks: string | null; status_code: string;
  approval_request_id: bigint | null; approval_status_code: string | null; lot_id: bigint | null; lot_no: string | null; lot_count: number;
  posted_at: Date | null; created_at: Date; created_by_name: string | null; version_no: number; can_decide: boolean;
  purchase_order_line_id: bigint | null; erp_purchase_order_no: string | null; purchase_order_line_no: number | null;
  production_order_id: bigint | null; erp_order_no: string | null; linked_at: Date | null; erp_message_status_code: string | null;
}

/** 연결이 적재한 메시지 — 키가 등록번호로 정해져(`linkMessageKey`) 유일 색인으로 찾는다. */
const ERP_MESSAGE_STATUS = Prisma.sql`(SELECT CASE WHEN ${failedDayError(Prisma.sql`im.integration_message_id`)} IS NULL THEN im.status_code ELSE 'FAILED' END
  FROM integration.integration_message im
  WHERE im.message_key IN (${linkMessageKey(IF_GOODS_RECEIPT, '')} || r.registration_no,
                           ${linkMessageKey(IF_WO_CLOSE, '')} || r.registration_no)
  ORDER BY im.integration_message_id DESC LIMIT 1)`;

/** 반영한 등록은 만든 LOT 을 센다(`ix_lot_source`). 반영 전엔 `lotCountOf` 와 같은 규칙으로 만들 수를 낸다. */
const LOT_COUNT = Prisma.sql`(CASE WHEN r.status_code = 'POSTED'
  THEN (SELECT count(*)::int FROM trace.lot x
         WHERE x.source_type_code = ${STOCK_DIRECT_REGISTRATION_SOURCE} AND x.source_id = r.stock_direct_registration_id)
  WHEN r.lot_type_code = 'MATERIAL' AND w.warehouse_type_code = ${PRODUCTION_WAREHOUSE} AND r.package_count IS NOT NULL
  THEN r.package_count ELSE 1 END)`;

/** 묶음 줄은 묶음의 결재 요청 하나를 가리킨다(`approval_request_id`) — 묶음은 다시 상신하지 않아 그 요청이 마지막이다. */
const LAST_APPROVAL = Prisma.sql`(CASE WHEN r.stock_direct_registration_batch_id IS NOT NULL
  THEN (SELECT ar.status_code FROM app.approval_request ar WHERE ar.approval_request_id = r.approval_request_id)
  ELSE (SELECT ar.status_code FROM app.approval_request ar
         WHERE ar.target_type_code = ${STOCK_DIRECT_REGISTRATION} AND ar.target_id = r.stock_direct_registration_id
           AND ar.approval_type_code = ${STOCK_DIRECT_REGISTRATION}
         ORDER BY ar.approval_request_id DESC LIMIT 1) END)`;

const ROW_STATUS = Prisma.sql`(CASE WHEN r.status_code = 'POSTED' THEN 'POSTED' ELSE ${LAST_APPROVAL} END)`;

/** 목록 · 건수 · 상세가 같이 쓰는 FROM. */
const FROM = Prisma.sql`FROM inventory.stock_direct_registration r
  JOIN mdm.item i ON i.item_id = r.item_id
  JOIN mdm.uom u ON u.uom_id = r.uom_id
  LEFT JOIN mdm.warehouse w ON w.warehouse_id = r.warehouse_id
  LEFT JOIN mdm.location lc ON lc.location_id = r.location_id
  LEFT JOIN planning.routing_operation ro ON ro.routing_operation_id = r.target_routing_operation_id
  LEFT JOIN mdm.process tp ON tp.process_id = ro.process_id
  LEFT JOIN mdm.process sp ON sp.process_id = r.source_process_id
  LEFT JOIN mdm.uom pu ON pu.uom_id = r.package_uom_id
  LEFT JOIN trace.lot l ON l.lot_id = r.lot_id
  LEFT JOIN logistics.purchase_order_line pol ON pol.purchase_order_line_id = r.purchase_order_line_id
  LEFT JOIN logistics.purchase_order po ON po.purchase_order_id = pol.purchase_order_id
  LEFT JOIN planning.production_order pdo ON pdo.production_order_id = r.production_order_id
  LEFT JOIN app.app_user au ON au.app_user_id = r.created_by
  LEFT JOIN inventory.stock_direct_registration_batch sb ON sb.stock_direct_registration_batch_id = r.stock_direct_registration_batch_id`;

@Injectable()
export class StockDirectRegistrationQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /** 처리 이력 — 기본은 최근 등록이 위, `sort=createdAt,asc` 면 오래된 등록이 위. */
  async list(query: StockDirectRegistrationQuery, actorId: number | null = null): Promise<StockDirectRegistrationList> {
    const page = Math.max(1, query.page ?? 1);
    const size = Math.min(200, Math.max(1, query.size ?? 50));
    const like = (value: string | undefined) => {
      const text = value?.trim();
      return text ? `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : undefined;
    };
    const no = like(query.registrationNo);
    const lotNo = like(query.lotNo);
    const id = (value: number | undefined) => (value === undefined ? undefined : BigInt(value));
    const itemId = id(query.itemId);
    const warehouseId = id(query.warehouseId);
    const locationId = id(query.locationId);
    const batchId = id(query.stockDirectRegistrationBatchId);
    const itemTypes = codeList(query.itemTypeCode);
    const base = Prisma.sql`WHERE TRUE
      ${query.plantId === undefined ? Prisma.empty : Prisma.sql`AND r.plant_id = ${BigInt(query.plantId)}`}
      ${query.lotTypeCode === undefined ? Prisma.empty : Prisma.sql`AND r.lot_type_code = ${query.lotTypeCode}`}
      ${itemTypes === undefined ? Prisma.empty : Prisma.sql`AND i.item_type_code IN (${Prisma.join(itemTypes)})`}
      ${no === undefined ? Prisma.empty : Prisma.sql`AND r.registration_no ILIKE ${no}`}
      ${itemId === undefined ? Prisma.empty : Prisma.sql`AND r.item_id = ${itemId}`}
      ${warehouseId === undefined ? Prisma.empty : Prisma.sql`AND r.warehouse_id = ${warehouseId}`}
      ${locationId === undefined ? Prisma.empty : Prisma.sql`AND r.location_id = ${locationId}`}
      ${batchId === undefined ? Prisma.empty : Prisma.sql`AND r.stock_direct_registration_batch_id = ${batchId}`}
      ${lotNo === undefined ? Prisma.empty : Prisma.sql`AND l.lot_no ILIKE ${lotNo}`}`;
    const where = query.statusCode === undefined ? base : Prisma.sql`${base} AND ${ROW_STATUS} = ${query.statusCode}`;
    const order = query.sort === 'createdAt,asc'
      ? Prisma.sql`ORDER BY r.created_at ASC, r.stock_direct_registration_id ASC`
      : Prisma.sql`ORDER BY r.created_at DESC, r.stock_direct_registration_id DESC`;
    const [[{ total }], counts, rows] = await Promise.all([
      this.prisma.$queryRaw<{ total: bigint }[]>`SELECT count(*)::bigint AS total ${FROM} ${where}`,
      this.prisma.$queryRaw<{ status: string | null; n: bigint }[]>`
        SELECT ${ROW_STATUS} AS status, count(*)::bigint AS n ${FROM} ${base} GROUP BY 1`,
      this.rows(Prisma.sql`${where} ${order} LIMIT ${size} OFFSET ${(page - 1) * size}`, actorId),
    ]);
    const statusCounts = { PENDING: 0, REJECTED: 0, POSTED: 0 };
    for (const { status, n } of counts) {
      if (status !== null && status in statusCounts) statusCounts[status as keyof typeof statusCounts] = Number(n);
    }
    return { items: rows.map(view), page: { page, size, total: Number(total) }, statusCounts };
  }

  async get(
    id: bigint | number, actorId: number | null = null, db: Prisma.TransactionClient = this.prisma,
  ): Promise<StockDirectRegistrationDetailView> {
    const [row] = await this.rows(Prisma.sql`WHERE r.stock_direct_registration_id = ${BigInt(id)}`, actorId, db);
    if (row === undefined) throw new NotFoundException('없는 재고 직접 등록입니다.');
    const lots = row.status_code !== 'POSTED' ? [] : await db.lot.findMany({
      where: { source_type_code: STOCK_DIRECT_REGISTRATION_SOURCE, source_id: row.stock_direct_registration_id },
      select: { lot_id: true, lot_no: true },
      orderBy: { lot_id: 'asc' },
    });
    return { ...view(row), lots: lots.map((lot) => ({ lotId: Number(lot.lot_id), lotNo: lot.lot_no })) };
  }

  private rows(tail: Prisma.Sql, actorId: number | null, db: Prisma.TransactionClient = this.prisma): Promise<Row[]> {
    /* 지금 차례 = 결재 중 요청에서 아직 판정 없는 가장 앞 단계. 그 단계 결재자가 보는 사람이면 참. */
    const canDecide = actorId === null ? Prisma.sql`FALSE` : Prisma.sql`EXISTS (
      SELECT 1 FROM app.approval_request ar
        JOIN app.approval_step s ON s.approval_request_id = ar.approval_request_id
       WHERE ar.approval_request_id = r.approval_request_id AND ar.status_code = 'PENDING'
         AND s.decision_code IS NULL AND s.approver_id = ${BigInt(actorId)}
         AND s.step_no = (SELECT min(s2.step_no) FROM app.approval_step s2
                           WHERE s2.approval_request_id = ar.approval_request_id AND s2.decision_code IS NULL))`;
    return db.$queryRaw<Row[]>`
      SELECT r.stock_direct_registration_id, r.registration_no, r.stock_direct_registration_batch_id, sb.batch_no,
             r.plant_id, r.lot_type_code,
             r.item_id, i.item_code, i.item_name, r.qty, r.uom_id, u.uom_code,
             r.warehouse_id, w.warehouse_code, w.warehouse_name, r.location_id, lc.location_code, lc.alias_name AS location_alias_name,
             r.target_routing_operation_id, ro.operation_seq AS target_operation_seq, tp.process_name AS target_process_name,
             sp.process_name AS source_process_name, r.manufactured_on,
             r.package_uom_id, pu.uom_code AS package_uom_code, r.package_count, r.qty_per_package,
             r.reason_code, r.remarks, r.status_code, r.approval_request_id,
             ${LAST_APPROVAL} AS approval_status_code,
             r.lot_id, l.lot_no, ${LOT_COUNT} AS lot_count, r.posted_at, r.created_at, au.user_name AS created_by_name, r.version_no,
             ${canDecide} AS can_decide,
             r.purchase_order_line_id, po.erp_purchase_order_no, pol.line_no AS purchase_order_line_no,
             r.production_order_id, pdo.erp_order_no, r.linked_at, ${ERP_MESSAGE_STATUS} AS erp_message_status_code
        ${FROM}
      ${tail}`;
  }
}

function view(row: Row): StockDirectRegistrationView {
  const num = (v: bigint | null) => (v === null ? null : Number(v));
  return {
    stockDirectRegistrationId: Number(row.stock_direct_registration_id),
    registrationNo: row.registration_no,
    stockDirectRegistrationBatchId: num(row.stock_direct_registration_batch_id),
    batchNo: row.batch_no,
    plantId: Number(row.plant_id),
    lotTypeCode: row.lot_type_code,
    itemId: Number(row.item_id),
    itemCode: row.item_code,
    itemName: row.item_name,
    quantity: Number(row.qty),
    uomId: Number(row.uom_id),
    uomCode: row.uom_code,
    warehouseId: num(row.warehouse_id),
    warehouseCode: row.warehouse_code,
    warehouseName: row.warehouse_name,
    locationId: num(row.location_id),
    locationCode: row.location_code,
    locationAliasName: row.location_alias_name,
    targetRoutingOperationId: num(row.target_routing_operation_id),
    targetOperationSeq: row.target_operation_seq,
    targetProcessName: row.target_process_name,
    sourceProcessName: row.source_process_name,
    manufacturedOn: row.manufactured_on?.toISOString().slice(0, 10) ?? null,
    packageUomId: num(row.package_uom_id),
    packageUomCode: row.package_uom_code,
    packageCount: row.package_count,
    qtyPerPackage: row.qty_per_package === null ? null : Number(row.qty_per_package),
    reasonCode: row.reason_code,
    remarks: row.remarks,
    statusCode: row.status_code,
    approvalRequestId: num(row.approval_request_id),
    approvalStatusCode: row.approval_status_code,
    lotId: num(row.lot_id),
    lotNo: row.lot_no,
    lotCount: row.lot_count,
    postedAt: row.posted_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    createdByName: row.created_by_name,
    purchaseOrderLineId: num(row.purchase_order_line_id),
    erpPurchaseOrderNo: row.erp_purchase_order_no,
    purchaseOrderLineNo: row.purchase_order_line_no,
    productionOrderId: num(row.production_order_id),
    erpOrderNo: row.erp_order_no,
    linkedAt: row.linked_at?.toISOString() ?? null,
    erpMessageStatusCode: row.erp_message_status_code,
    canDecide: row.can_decide,
    versionNo: row.version_no,
  };
}
