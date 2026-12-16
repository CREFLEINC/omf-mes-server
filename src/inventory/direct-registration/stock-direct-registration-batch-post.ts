import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException } from '../../common/errors';
import { assertCodeValues } from '../../common/master';
import { InventoryPostingService, PostingInput, assertAllowedItems, assertLeafDestinations } from '../../core/inventory-posting';
import { NO_INSPECTION_LOT_STATUS, STOCK_DIRECT_REGISTRATION_SOURCE } from '../../core/lot';
import {
  CheckedRegistration,
  DirectLotType,
  POSTED,
  REASON_GROUP,
  STOCK_DIRECT_REGISTRATION,
  itemErrors,
  packageUomMissing,
  stockPlaceErrors,
} from './stock-direct-registration-rules';
import { lotCountOf } from './bag-lots';

type Tx = Prisma.TransactionClient;
type Row = Prisma.stock_direct_registrationGetPayload<object>;

export interface BatchPostContext {
  lotNos: string[];
  businessDate: string;
  occurredAt: Date;
  appUserId: number;
}

/**
 * 엑셀 묶음 마지막 승인의 반영 — 줄마다 한 건 반영(`postWithin`)과 같은 행(LOT · 검사 생략 기록 · 원장 · 잔액 · 등록 상태)을
 * 남기되 줄 수와 상관없이 문장 몇 개로 쓴다. 건마다 돌면 5,000줄이 약 70초라 승인 응답이 앞단 대기 60초를 넘는다(omf-all-around#509).
 * 한 줄이라도 반영할 수 없으면 던져 승인째 되돌리고, 문구 앞에 그 줄의 등록번호를 붙인다 — 결재자는 묶음만 보고 있다.
 */
export async function postBatchRows(tx: Tx, posting: InventoryPostingService, rows: Row[], context: BatchPostContext): Promise<void> {
  const checked = await recheckRows(tx, rows);
  const { occurredAt, appUserId } = context;
  const lots = await tx.lot.createManyAndReturn({
    // `createWithin` 이 이 원천에 하는 일은 «보류 없이 정상으로 세우기» 뿐이다(외부 식별자 · IQC · 입하 연결 없음).
    data: rows.map((row, i) => {
      const line = checked[i];
      // 생산 LOT 은 「실적 반영(ACTIVE)」으로 태어난다 — 한 건 반영의 머리말과 같다. 자재 LOT 으로 고른 반제품은 자재처럼 둔다.
      const produced = line.lotTypeCode !== 'MATERIAL';
      return {
        lot_no: context.lotNos[i], item_id: line.itemId, lot_type_code: line.lotTypeCode, plant_id: line.plantId,
        initial_qty: line.qty, uom_id: line.uomId,
        source_type_code: STOCK_DIRECT_REGISTRATION_SOURCE, source_id: row.stock_direct_registration_id,
        status_code: NO_INSPECTION_LOT_STATUS, manufactured_at: line.manufacturedOn, created_by: BigInt(appUserId),
        package_uom_id: line.packageUomId, package_count: line.packageCount, qty_per_package: line.qtyPerPackage,
        completed_at: produced ? occurredAt : null, ...(produced ? { lifecycle_status_code: 'ACTIVE' } : {}),
      };
    }),
    select: { lot_id: true, lot_no: true },
  }).catch((error: unknown) => {
    if (isDuplicateLotNo(error)) {
      throw new ConflictException('user', 'LOT 번호가 다른 작업과 겹쳐 반영하지 못했습니다. 잠시 후 다시 승인해 주세요.');
    }
    throw error;
  });
  const lotIdByNo = new Map(lots.map((lot) => [lot.lot_no, lot.lot_id]));
  const lotIds = context.lotNos.map((lotNo) => lotIdByNo.get(lotNo) as bigint);

  // 직접 등록은 검사를 마친 물건이라 늘 생략으로 남긴다(사용자 결정 · omf-all-around#383) — `skipInspection` 과 같은 칸.
  await tx.inspection_request.createMany({
    data: rows.map((row, i) => ({
      inspection_request_no: row.inspection_request_no as string,
      inspection_type_code: checked[i].lotTypeCode === 'MATERIAL' ? 'IQC' : 'PQC',
      inspection_plan_version_id: null, target_type_code: 'LOT', target_id: lotIds[i], item_id: checked[i].itemId,
      lot_id: lotIds[i], target_qty: checked[i].qty, uom_id: checked[i].uomId,
      status_code: 'SKIPPED', skip_basis_code: 'DEFAULT', requested_at: occurredAt, created_by: BigInt(appUserId),
    })),
  });

  const inputs = rows.map((row, i): PostingInput => ({
    businessDate: context.businessDate, occurredAt, transactionTypeCode: STOCK_DIRECT_REGISTRATION,
    transactionNo: row.registration_no, statusCode: POSTED, plantId: Number(checked[i].plantId),
    sourceDocumentTypeCode: STOCK_DIRECT_REGISTRATION, sourceDocumentId: Number(row.stock_direct_registration_id),
    idempotencyKey: `${STOCK_DIRECT_REGISTRATION}:${row.registration_no}`, createdBy: appUserId,
    lines: [{
      itemId: Number(checked[i].itemId), lotId: Number(lotIds[i]), qty: checked[i].qty.toNumber(), uomId: Number(checked[i].uomId),
      to: {
        warehouseId: Number(checked[i].warehouseId), locationId: Number(checked[i].locationId),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE',
      },
      ownershipTypeCode: 'OWNED',
    }],
  }));
  await posting.postMany(tx, inputs).catch(async (error: unknown) => {
    // 위치 검사는 묶음 전체로 돌아 어느 줄인지 모른다 — 한 줄씩 다시 돌려 그 줄의 등록번호를 붙인다(실패할 때만).
    if (error instanceof ContractException) {
      for (const [i, input] of inputs.entries()) {
        await withRegistrationNo(rows[i].registration_no, async () => {
          await assertLeafDestinations(tx, input.lines);
          await assertAllowedItems(tx, input.lines);
        });
      }
    }
    throw error;
  });

  await tx.$executeRaw`
    UPDATE inventory.stock_direct_registration r
       SET status_code = ${POSTED}, lot_id = v.lot_id, posted_at = ${occurredAt}, posted_by = ${BigInt(appUserId)},
           updated_by = ${BigInt(appUserId)}, updated_at = now(), version_no = r.version_no + 1
      FROM unnest(${rows.map((row) => row.stock_direct_registration_id.toString())}::bigint[],
                  ${lotIds.map(String)}::bigint[]) AS v(id, lot_id)
     WHERE r.stock_direct_registration_id = v.id`;
}

/**
 * 결재 중 기준정보가 바뀌었을 수 있어 저장된 값으로 다시 검사한다 — 품목(사용 · 유형) · 포장 단위 · 창고 · 위치 · 사유.
 * 줄마다 읽지 않고 표마다 한 번 읽는다. 수량 · 포장 셈 같은 본문 검사는 다시 하지 않는다 — 묶음 줄은 고칠 수 없어
 * 등록 때 지난 값 그대로다. 묶음은 반제품(WIP)을 받지 않는다(계약 `StockDirectRegistrationBatchCreate`).
 */
async function recheckRows(tx: Tx, rows: Row[]): Promise<CheckedRegistration[]> {
  for (const reasonCode of new Set(rows.map((row) => row.reason_code))) {
    const first = rows.find((row) => row.reason_code === reasonCode) as Row;
    await withRegistrationNo(first.registration_no, () =>
      assertCodeValues(tx, [{ field: 'reasonCode', value: reasonCode, groupCode: REASON_GROUP }]));
  }
  const idsOf = (pick: (row: Row) => bigint | null) =>
    [...new Set(rows.map(pick).filter((id): id is bigint => id !== null))];
  const items = await tx.item.findMany({
    where: { item_id: { in: idsOf((row) => row.item_id) } },
    select: { item_id: true, is_active: true, item_type_code: true, base_uom_id: true },
  });
  const uoms = await tx.uom.findMany({ where: { uom_id: { in: idsOf((row) => row.package_uom_id) } }, select: { uom_id: true } });
  const warehouses = await tx.warehouse.findMany({
    where: { warehouse_id: { in: idsOf((row) => row.warehouse_id) } },
    select: { warehouse_id: true, plant_id: true, is_active: true, warehouse_type_code: true },
  });
  const locations = await tx.location.findMany({
    where: { location_id: { in: idsOf((row) => row.location_id) }, is_active: true },
    select: { location_id: true, warehouse_id: true },
  });
  const itemById = new Map(items.map((item) => [item.item_id, item]));
  const uomIds = new Set(uoms.map((uom) => uom.uom_id));
  const warehouseById = new Map(warehouses.map((warehouse) => [warehouse.warehouse_id, warehouse]));
  const locationById = new Map(locations.map((location) => [location.location_id, location]));

  return rows.map((row) => {
    const lotTypeCode = row.lot_type_code as DirectLotType;
    if (lotTypeCode === 'WIP') throw new Error('엑셀 묶음에 반제품(WIP) 줄은 없다');
    const item = itemById.get(row.item_id) ?? null;
    const warehouse = warehouseById.get(row.warehouse_id as bigint) ?? null;
    const location = locationById.get(row.location_id as bigint);
    const errors = [
      ...itemErrors(item, lotTypeCode),
      ...(row.package_uom_id !== null && !uomIds.has(row.package_uom_id) ? [packageUomMissing()] : []),
      ...stockPlaceErrors(warehouse, location?.warehouse_id === row.warehouse_id ? location : null),
    ];
    if (errors.length > 0 || item === null || warehouse === null) {
      throw new ContractException(HttpStatus.BAD_REQUEST, errors.map((error) => ({ ...error, message: `${row.registration_no}: ${error.message}` })));
    }
    return {
      lotTypeCode, plantId: warehouse.plant_id, itemId: row.item_id, qty: row.qty, uomId: item.base_uom_id,
      warehouseId: row.warehouse_id, locationId: row.location_id, targetRoutingOperationId: null, sourceProcessId: null,
      manufacturedOn: row.manufactured_on, packageUomId: row.package_uom_id, packageCount: row.package_count,
      qtyPerPackage: row.qty_per_package, reasonCode: row.reason_code, remarks: row.remarks,
      lotCount: lotCountOf(lotTypeCode, warehouse.warehouse_type_code, row.package_count),
    };
  });
}

/** 거절 문구 앞에 등록번호를 붙인다. */
async function withRegistrationNo(registrationNo: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (!(error instanceof ContractException)) throw error;
    throw new ContractException(
      error.getStatus(),
      error.errors.map((item) => ({ ...item, message: `${registrationNo}: ${item.message}` })),
      error.extra,
    );
  }
}

export function isDuplicateLotNo(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  const target = (error.meta ?? {}).target;
  return Array.isArray(target) && target.some((column) => String(column) === 'lot_no');
}
