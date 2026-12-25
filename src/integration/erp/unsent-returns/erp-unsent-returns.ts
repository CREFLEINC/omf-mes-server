import { Prisma } from '@prisma/client';

import { RELEASES_PO } from '../../../logistics/inbound-lot/inbound-lot-replacement';

/**
 * 「ERP 에 안 올린 반품 · 반송」(사용자 결정 2026-12-25) — MES 재고는 움직였는데 ERP 에는 보내지 않은 전표를 모아 본다.
 * ERP 처리 방법이 정해지지 않은 자리들이라, 담당자가 이 목록으로 ERP 와 맞춘다. 전표 하나(품목마다)가 한 줄이다.
 * - INTERPLANT_RETURN: 공장간 반송. ERP 는 자재가 아직 받는 공장에 있다고 안다.
 * - RETURNED_SCRAP · RETURNED_REINSTATE: 돌아온 불량을 보낸 공장에서 폐기하거나 일반 창고로 재등록했다.
 * - SUPPLIER_RETURN: ERP 가 이미 받은 것으로 아는 자재의 공급사 반품(입고 마감 뒤 하자 반품 · 돌아온 불량의 반품).
 *   입고 마감 전 반품은 P/O 받은 수량만 되돌리고 ERP 에 구매입고가 올라간 적이 없어 여기 없다(`RELEASES_PO`).
 */
export type ErpUnsentReturnKind = 'INTERPLANT_RETURN' | 'RETURNED_SCRAP' | 'RETURNED_REINSTATE' | 'SUPPLIER_RETURN';

export interface ErpUnsentReturnFilters {
  plantId?: number;
  kindCode?: ErpUnsentReturnKind;
  occurredFrom?: string;
  occurredTo?: string;
}

export interface ErpUnsentReturnRow {
  kind_code: ErpUnsentReturnKind; document_type_code: 'STOCK_TRANSFER' | 'GOODS_ISSUE'; document_id: bigint; document_no: string; occurred_at: Date;
  plant_id: bigint; plant_name: string; to_plant_id: bigint | null; to_plant_name: string | null; item_id: bigint; item_code: string; item_name: string; qty: Prisma.Decimal; uom_id: bigint;
  nonconformance_id: bigint | null; nonconformance_no: string | null;
}

/** 계약 `ErpUnsentReturn`. */
export interface ErpUnsentReturnView {
  kindCode: ErpUnsentReturnKind;
  documentTypeCode: 'STOCK_TRANSFER' | 'GOODS_ISSUE';
  documentId: number;
  documentNo: string;
  occurredAt: string;
  plantId: number;
  plantName: string;
  /** 반송이 돌아간 공장 — 반송이 아니면 null. */
  toPlantId: number | null;
  toPlantName: string | null;
  itemId: number;
  itemCode: string;
  itemName: string;
  qty: number;
  uomId: number;
  nonconformanceId: number | null;
  nonconformanceNo: string | null;
}

/** 돌아온 불량(`return_stock_transfer_id`)의 처분 `d` 인가. */
const RETURNED_DEFECT = Prisma.sql`EXISTS (SELECT 1 FROM quality.nonconformance rnc
           WHERE rnc.nonconformance_id = d.nonconformance_id AND rnc.return_stock_transfer_id IS NOT NULL)`;

const DOCUMENTS = Prisma.sql`
    SELECT 'INTERPLANT_RETURN' AS kind_code, 'STOCK_TRANSFER' AS document_type_code, t.stock_transfer_id AS document_id, t.stock_transfer_no AS document_no,
           t.shipped_at AS occurred_at, w.plant_id, tw.plant_id AS to_plant_id, l.item_id, sum(l.shipped_qty) AS qty, min(l.uom_id) AS uom_id, d.nonconformance_id
      FROM logistics.stock_transfer t
      JOIN quality.disposition_decision d ON d.disposition_decision_id = t.return_decision_id
      JOIN mdm.warehouse w ON w.warehouse_id = t.from_warehouse_id
      JOIN mdm.warehouse tw ON tw.warehouse_id = t.to_warehouse_id
      JOIN logistics.stock_transfer_line l ON l.stock_transfer_id = t.stock_transfer_id
     WHERE t.shipped_at IS NOT NULL
     GROUP BY t.stock_transfer_id, w.plant_id, tw.plant_id, l.item_id, d.nonconformance_id
    UNION ALL
    SELECT 'RETURNED_REINSTATE', 'STOCK_TRANSFER', t.stock_transfer_id, t.stock_transfer_no,
           COALESCE(t.received_at, t.shipped_at), w.plant_id, NULL::bigint, l.item_id, sum(l.received_qty), min(l.uom_id), d.nonconformance_id
      FROM logistics.stock_transfer t
      JOIN quality.disposition_decision d ON d.disposition_decision_id = t.disposition_decision_id
      JOIN mdm.warehouse w ON w.warehouse_id = t.from_warehouse_id
      JOIN logistics.stock_transfer_line l ON l.stock_transfer_id = t.stock_transfer_id
     WHERE ${RETURNED_DEFECT}
     GROUP BY t.stock_transfer_id, w.plant_id, l.item_id, d.nonconformance_id
    UNION ALL
    SELECT CASE WHEN gi.issue_type_code = 'SUPPLIER_RETURN' THEN 'SUPPLIER_RETURN' ELSE 'RETURNED_SCRAP' END, 'GOODS_ISSUE', gi.goods_issue_id, gi.goods_issue_no,
           gi.issued_at, w.plant_id, NULL::bigint, gl.item_id, sum(gl.issue_qty), min(gl.uom_id), d.nonconformance_id
      FROM logistics.goods_issue gi
      JOIN mdm.warehouse w ON w.warehouse_id = gi.source_warehouse_id
      JOIN logistics.goods_issue_line gl ON gl.goods_issue_id = gi.goods_issue_id
      LEFT JOIN quality.disposition_decision d ON gi.source_document_type_code = 'DISPOSITION_DECISION' AND d.disposition_decision_id = gi.source_document_id
     WHERE gi.status_code = 'POSTED'
       AND ((gi.issue_type_code = 'SUPPLIER_RETURN' AND NOT ${RELEASES_PO})
            OR (gi.issue_type_code <> 'SUPPLIER_RETURN' AND d.disposition_type_code = 'SCRAP' AND ${RETURNED_DEFECT}))
     GROUP BY gi.goods_issue_id, w.plant_id, gl.item_id, d.nonconformance_id`;

function whereOf(filters: ErpUnsentReturnFilters): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`TRUE`];
  // 반송은 두 공장에 걸친다 — 내보낸 공장에서도 돌려받은 공장에서도 보인다.
  if (filters.plantId !== undefined) parts.push(Prisma.sql`${BigInt(filters.plantId)} IN (x.plant_id, x.to_plant_id)`);
  if (filters.kindCode !== undefined) parts.push(Prisma.sql`x.kind_code = ${filters.kindCode}`);
  // 끝 경계는 «미만»이다(반열림).
  if (filters.occurredFrom !== undefined) parts.push(Prisma.sql`x.occurred_at >= ${new Date(filters.occurredFrom)}`);
  if (filters.occurredTo !== undefined) parts.push(Prisma.sql`x.occurred_at < ${new Date(filters.occurredTo)}`);
  return Prisma.join(parts, ' AND ');
}

export const erpUnsentReturnRows = (filters: ErpUnsentReturnFilters, page: { skip: number; take: number }): Prisma.Sql => Prisma.sql`
    SELECT x.*, p.plant_name, tp.plant_name AS to_plant_name, i.item_code, i.item_name, nc.nonconformance_no
      FROM (${DOCUMENTS}) x
      JOIN mdm.plant p ON p.plant_id = x.plant_id
      LEFT JOIN mdm.plant tp ON tp.plant_id = x.to_plant_id
      JOIN mdm.item i ON i.item_id = x.item_id
      LEFT JOIN quality.nonconformance nc ON nc.nonconformance_id = x.nonconformance_id
     WHERE ${whereOf(filters)}
     ORDER BY x.occurred_at DESC, x.document_type_code, x.document_id DESC, x.item_id
     LIMIT ${page.take} OFFSET ${page.skip}`;

export const erpUnsentReturnCount = (filters: ErpUnsentReturnFilters): Prisma.Sql =>
  Prisma.sql`SELECT count(*)::int AS total FROM (${DOCUMENTS}) x WHERE ${whereOf(filters)}`;

export const erpUnsentReturnView = (row: ErpUnsentReturnRow): ErpUnsentReturnView => ({
  kindCode: row.kind_code, documentTypeCode: row.document_type_code, documentId: Number(row.document_id), documentNo: row.document_no,
  occurredAt: row.occurred_at.toISOString(), plantId: Number(row.plant_id), plantName: row.plant_name,
  toPlantId: row.to_plant_id === null ? null : Number(row.to_plant_id), toPlantName: row.to_plant_name,
  itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name, qty: Number(row.qty), uomId: Number(row.uom_id),
  nonconformanceId: row.nonconformance_id === null ? null : Number(row.nonconformance_id), nonconformanceNo: row.nonconformance_no,
});
