import { Prisma } from '@prisma/client';

import { ContractException } from '../../common/errors';
import { omitEmpty } from '../../common/http/omit-empty';
import { materialLotLabelQty, materialLotSuppliers } from '../../core/lot';
import { qualifyDocumentIssueTarget, type DocumentIssueDocumentType } from './document-issue-create-rules';
import type { DocumentIssueReprint, DocumentIssueRow } from './document-issue-view';

const LOT_LABEL_SELECT = {
  lot_id: true, initial_qty: true, created_at: true, package_uom_id: true, package_count: true, qty_per_package: true,
  uom: { select: { uom_code: true } },
  package_uom: { select: { uom_code: true, uom_name: true } },
  lot_external_identifier: {
    where: { identifier_type_code: 'SUPPLIER_LOT' }, select: { external_identifier: true }, orderBy: { lot_external_identifier_id: 'asc' }, take: 1,
  },
} satisfies Prisma.lotSelect;
type LabelLot = Prisma.lotGetPayload<{ select: typeof LOT_LABEL_SELECT }>;

/** 발행(`POST /app/document-issues`)과 같은 대상 자격 규칙으로 본다 — 폐기·불량 LOT, 실적이 없는 생산 LOT 은 다시 발행하지 못한다. */
function issuable(row: DocumentIssueRow): boolean {
  if (row.lot === null) return false;
  try {
    qualifyDocumentIssueTarget(row.document_type_code as DocumentIssueDocumentType,
      { index: 0, targetTypeCode: 'LOT', targetId: row.target_id, requestedLotId: null },
      {
        targetTypeCode: 'LOT', targetId: row.target_id, lotTypeCode: row.lot.lot_type_code, statusCode: row.lot.status_code,
        lifecycleStatusCode: row.lot.lifecycle_status_code, completedAt: row.lot.completed_at,
      });
    return true;
  } catch (error) {
    if (error instanceof ContractException) return false;
    throw error;
  }
}

/** 패키징 세 칸은 셋 다 있거나 다 없다(`ck_lot_package`) — 자재 LOT 목록(`MaterialPackage`)과 같은 꼴이다. */
function packageOf(lot: LabelLot) {
  if (lot.package_uom_id === null || lot.package_count === null || lot.qty_per_package === null) return undefined;
  return {
    uomId: Number(lot.package_uom_id), uomCode: lot.package_uom?.uom_code ?? '', uomName: lot.package_uom?.uom_name ?? '',
    count: lot.package_count, qtyPerPackage: Number(lot.qty_per_package),
  };
}

/**
 * 「라벨 발행 이력」(P-06-04 · 사용자 결정 2026-12-09)의 줄마다 — 지금 다시 발행할 수 있는지와, 단말이 라벨 면을 그릴 값.
 * 값은 원래 화면이 읽는 것과 같은 식이다: 자재 LOT 은 자재 LOT 목록(`MaterialLotSummary` · 공급사는 `materialLotSuppliers`), 위치는 위치 마스터.
 * 생산 LOT 라벨은 값을 싣지 않는다 — 단말이 LOT 조회로 그린다. ⚠ 단말의 라벨 공정 권한은 여기서 보지 않는다(발행 때 403 으로 갈린다).
 */
export async function loadIssueReprints(tx: Prisma.TransactionClient, rows: DocumentIssueRow[]): Promise<Map<bigint, DocumentIssueReprint>> {
  const materialIds = rows.flatMap((row) => (row.document_type_code === 'MATERIAL_LOT_LABEL' && row.lot_id !== null ? [row.lot_id] : []));
  const locationIds = rows.flatMap((row) => (row.document_type_code === 'LOCATION_LABEL' ? [row.target_id] : []));
  const [lots, labelQty, suppliers, locations] = await Promise.all([
    tx.lot.findMany({ where: { lot_id: { in: materialIds } }, select: LOT_LABEL_SELECT }),
    materialLotLabelQty(tx, materialIds),
    materialLotSuppliers(tx, materialIds),
    tx.location.findMany({
      where: { location_id: { in: locationIds } },
      select: { location_id: true, location_code: true, alias_name: true, warehouse: { select: { warehouse_code: true } } },
    }),
  ]);
  const lotById = new Map(lots.map((lot) => [lot.lot_id, lot]));
  const locationById = new Map(locations.map((location) => [location.location_id, location]));

  const reprintOf = (row: DocumentIssueRow): DocumentIssueReprint => {
    if (row.document_type_code === 'LOCATION_LABEL') {
      const location = locationById.get(row.target_id);
      // 발행 뒤 위치가 지워졌으면 그릴 값이 없다.
      return location === undefined ? { reprintable: false } : { reprintable: true, label: omitEmpty({
        warehouseCode: location.warehouse.warehouse_code, locationCode: location.location_code, aliasName: location.alias_name ?? undefined,
      }) };
    }
    const reprintable = issuable(row);
    const lot = row.lot_id === null ? undefined : lotById.get(row.lot_id);
    if (!reprintable || lot === undefined) return { reprintable };
    const supplier = suppliers.get(lot.lot_id);
    return { reprintable: true, label: omitEmpty({
      labelQty: Number(labelQty.get(lot.lot_id) ?? lot.initial_qty),
      lotQty: Number(lot.initial_qty),
      uomCode: lot.uom.uom_code,
      supplierCode: supplier?.code,
      supplierName: supplier?.name,
      supplierLotNo: lot.lot_external_identifier[0]?.external_identifier,
      package: packageOf(lot),
      lotCreatedAt: lot.created_at.toISOString(),
    }) };
  };
  return new Map(rows.map((row) => [row.document_issue_log_id, reprintOf(row)]));
}
