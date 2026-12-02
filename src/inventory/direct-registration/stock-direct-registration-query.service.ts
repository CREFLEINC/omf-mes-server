import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { STOCK_DIRECT_REGISTRATION } from './stock-direct-registration-rules';

/** 계약 `StockDirectRegistration` — 처리 이력 한 줄. 결재 상태는 가장 최근 결재 요청의 값이다. */
export interface StockDirectRegistrationView {
  stockDirectRegistrationId: number;
  registrationNo: string;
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
  lotId: number | null;
  lotNo: string | null;
  postedAt: string | null;
  createdAt: string;
  createdByName: string | null;
  versionNo: number;
}

export interface StockDirectRegistrationQuery {
  plantId?: number;
  lotTypeCode?: string;
  page?: number;
  size?: number;
}

interface Row {
  stock_direct_registration_id: bigint; registration_no: string; plant_id: bigint; lot_type_code: string;
  item_id: bigint; item_code: string; item_name: string; qty: Prisma.Decimal; uom_id: bigint; uom_code: string;
  warehouse_id: bigint | null; warehouse_code: string | null; warehouse_name: string | null;
  location_id: bigint | null; location_code: string | null;
  target_routing_operation_id: bigint | null; target_operation_seq: number | null; target_process_name: string | null;
  source_process_name: string | null; manufactured_on: Date | null;
  package_uom_id: bigint | null; package_uom_code: string | null; package_count: number | null; qty_per_package: Prisma.Decimal | null;
  reason_code: string; remarks: string | null; status_code: string;
  approval_request_id: bigint | null; approval_status_code: string | null; lot_id: bigint | null; lot_no: string | null;
  posted_at: Date | null; created_at: Date; created_by_name: string | null; version_no: number;
}

@Injectable()
export class StockDirectRegistrationQueryService {
  constructor(private readonly prisma: PrismaService) {}

  /** 처리 이력 — 최근 등록이 위. */
  async list(query: StockDirectRegistrationQuery): Promise<PagedResponse<StockDirectRegistrationView>> {
    const page = Math.max(1, query.page ?? 1);
    const size = Math.min(200, Math.max(1, query.size ?? 50));
    const where = Prisma.sql`WHERE TRUE
      ${query.plantId === undefined ? Prisma.empty : Prisma.sql`AND r.plant_id = ${BigInt(query.plantId)}`}
      ${query.lotTypeCode === undefined ? Prisma.empty : Prisma.sql`AND r.lot_type_code = ${query.lotTypeCode}`}`;
    const [{ total }] = await this.prisma.$queryRaw<{ total: bigint }[]>`
      SELECT count(*)::bigint AS total FROM inventory.stock_direct_registration r ${where}`;
    const rows = await this.rows(Prisma.sql`${where} ORDER BY r.created_at DESC, r.stock_direct_registration_id DESC
      LIMIT ${size} OFFSET ${(page - 1) * size}`);
    return { items: rows.map(view), page: { page, size, total: Number(total) } };
  }

  async get(id: bigint | number): Promise<StockDirectRegistrationView> {
    const [row] = await this.rows(Prisma.sql`WHERE r.stock_direct_registration_id = ${BigInt(id)}`);
    if (row === undefined) throw new NotFoundException('없는 재고 직접 등록입니다.');
    return view(row);
  }

  private rows(tail: Prisma.Sql): Promise<Row[]> {
    return this.prisma.$queryRaw<Row[]>`
      SELECT r.stock_direct_registration_id, r.registration_no, r.plant_id, r.lot_type_code,
             r.item_id, i.item_code, i.item_name, r.qty, r.uom_id, u.uom_code,
             r.warehouse_id, w.warehouse_code, w.warehouse_name, r.location_id, lc.location_code,
             r.target_routing_operation_id, ro.operation_seq AS target_operation_seq, tp.process_name AS target_process_name,
             sp.process_name AS source_process_name, r.manufactured_on,
             r.package_uom_id, pu.uom_code AS package_uom_code, r.package_count, r.qty_per_package,
             r.reason_code, r.remarks, r.status_code, r.approval_request_id,
             (SELECT ar.status_code FROM app.approval_request ar
               WHERE ar.target_type_code = ${STOCK_DIRECT_REGISTRATION} AND ar.target_id = r.stock_direct_registration_id
                 AND ar.approval_type_code = ${STOCK_DIRECT_REGISTRATION}
               ORDER BY ar.approval_request_id DESC LIMIT 1) AS approval_status_code,
             r.lot_id, l.lot_no, r.posted_at, r.created_at, au.user_name AS created_by_name, r.version_no
        FROM inventory.stock_direct_registration r
        JOIN mdm.item i ON i.item_id = r.item_id
        JOIN mdm.uom u ON u.uom_id = r.uom_id
        LEFT JOIN mdm.warehouse w ON w.warehouse_id = r.warehouse_id
        LEFT JOIN mdm.location lc ON lc.location_id = r.location_id
        LEFT JOIN planning.routing_operation ro ON ro.routing_operation_id = r.target_routing_operation_id
        LEFT JOIN mdm.process tp ON tp.process_id = ro.process_id
        LEFT JOIN mdm.process sp ON sp.process_id = r.source_process_id
        LEFT JOIN mdm.uom pu ON pu.uom_id = r.package_uom_id
        LEFT JOIN trace.lot l ON l.lot_id = r.lot_id
        LEFT JOIN app.app_user au ON au.app_user_id = r.created_by
      ${tail}`;
  }
}

function view(row: Row): StockDirectRegistrationView {
  const num = (v: bigint | null) => (v === null ? null : Number(v));
  return {
    stockDirectRegistrationId: Number(row.stock_direct_registration_id),
    registrationNo: row.registration_no,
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
    postedAt: row.posted_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    createdByName: row.created_by_name,
    versionNo: row.version_no,
  };
}
