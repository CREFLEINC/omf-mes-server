import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ConflictException, ContractException } from '../../common/errors';
import { assertCodeValues } from '../../common/master';
import { InventoryPostingService, PostingInput, assertAllowedItems, assertLeafDestinations } from '../../core/inventory-posting';
import { NO_INSPECTION_LOT_STATUS, STOCK_DIRECT_REGISTRATION_SOURCE, nextMesLotNos } from '../../core/lot';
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
import { lotCountOf, lotPiecesOf } from './bag-lots';
import { ITEM_SPLIT_SELECT, splitPiecesOf, splitsByLotSize, splitTableOf } from './material-warehouse-split';
import { siteToday } from '../../planning/routing/routing.service';

type Tx = Prisma.TransactionClient;
type Row = Prisma.stock_direct_registrationGetPayload<object>;

export interface BatchPostContext {
  plantId: bigint;
  businessDate: string;
  occurredAt: Date;
  appUserId: number;
}

/**
 * 엑셀 묶음 마지막 승인의 반영 — 저장된 값으로 다시 검사한 뒤 `writePostedRows` 로 쓴다.
 * 한 줄이라도 반영할 수 없으면 던져 승인째 되돌리고, 문구 앞에 그 줄의 등록번호를 붙인다 — 결재자는 묶음만 보고 있다.
 */
export async function postBatchRows(tx: Tx, posting: InventoryPostingService, rows: Row[], context: BatchPostContext): Promise<void> {
  await writePostedRows(tx, posting, rows, await recheckRows(tx, rows), context);
}

/**
 * 등록 반영의 쓰기 — LOT · 검사 생략 기록 · 원장 · 잔액 · 등록 상태를 등록 수와 상관없이 문장 몇 개로 쓴다. 건마다 돌면 5,000줄이
 * 약 70초라 승인 응답이 앞단 대기 60초를 넘는다(omf-all-around#509). 한 건 등록도 반제품(WIP)이 아니면 이 길로 쓴다.
 * 생산창고 자재 줄은 봉지마다 LOT 을 만들고(`lotPiecesOf`), 등록의 원장 거래 하나에 LOT 마다 한 줄을 단다.
 */
export async function writePostedRows(
  tx: Tx, posting: InventoryPostingService, rows: Row[], checked: CheckedRegistration[], context: BatchPostContext,
): Promise<void> {
  const { occurredAt, appUserId } = context;
  const perRow = rows.map((_, i) => lotPiecesOf(checked[i]));
  // 등록마다 첫 LOT 의 자리 — 조각은 등록 순서대로 펼친다.
  const firstPiece: number[] = [];
  let taken = 0;
  for (const list of perRow) {
    firstPiece.push(taken);
    taken += list.length;
  }
  const pieces = perRow.flatMap((list, i) => list.map((piece, seq) => ({ ...piece, row: rows[i], line: checked[i], seq })));
  const lotNos = await nextMesLotNos(tx, Number(context.plantId), context.businessDate, pieces.length);
  const lots = await tx.lot.createManyAndReturn({
    // `createWithin` 이 이 원천에 하는 일은 «보류 없이 정상으로 세우기» 뿐이다(외부 식별자 · IQC · 입하 연결 없음).
    data: pieces.map(({ row, line, ...piece }, j) => {
      // 생산 LOT 은 「실적 반영(ACTIVE)」으로 태어난다 — 한 건 반영의 머리말과 같다. 자재 LOT 으로 고른 반제품은 자재처럼 둔다.
      const produced = line.lotTypeCode !== 'MATERIAL';
      return {
        lot_no: lotNos[j], item_id: line.itemId, lot_type_code: line.lotTypeCode, plant_id: line.plantId,
        initial_qty: piece.qty, uom_id: line.uomId,
        source_type_code: STOCK_DIRECT_REGISTRATION_SOURCE, source_id: row.stock_direct_registration_id,
        status_code: NO_INSPECTION_LOT_STATUS, manufactured_at: line.manufacturedOn, created_by: BigInt(appUserId),
        package_uom_id: piece.packageUomId, package_count: piece.packageCount, qty_per_package: piece.qtyPerPackage,
        box_count: piece.boxCount, qty_per_box: piece.qtyPerBox,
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
  const lotIds = lotNos.map((lotNo) => lotIdByNo.get(lotNo) as bigint);

  // 직접 등록은 검사를 마친 물건이라 늘 생략으로 남긴다(사용자 결정 · omf-all-around#383) — `skipInspection` 과 같은 칸.
  // 번호는 등록 때 하나만 받아 두었다 — 봉지 LOT 둘째부터는 그 번호에 `-순번` 을 붙인다(승인 트랜잭션 안에서 채번하지 않는다).
  await tx.inspection_request.createMany({
    data: pieces.map(({ row, line, qty, seq }, j) => ({
      inspection_request_no: seq === 0 ? row.inspection_request_no as string : `${row.inspection_request_no as string}-${String(seq + 1)}`,
      inspection_type_code: line.lotTypeCode === 'MATERIAL' ? 'IQC' : 'PQC',
      inspection_plan_version_id: null, target_type_code: 'LOT', target_id: lotIds[j], item_id: line.itemId,
      lot_id: lotIds[j], target_qty: qty, uom_id: line.uomId,
      status_code: 'SKIPPED', skip_basis_code: 'DEFAULT', requested_at: occurredAt, created_by: BigInt(appUserId),
    })),
  });

  const inputs = rows.map((row, i): PostingInput => ({
    businessDate: context.businessDate, occurredAt, transactionTypeCode: STOCK_DIRECT_REGISTRATION,
    transactionNo: row.registration_no, statusCode: POSTED, plantId: Number(checked[i].plantId),
    sourceDocumentTypeCode: STOCK_DIRECT_REGISTRATION, sourceDocumentId: Number(row.stock_direct_registration_id),
    idempotencyKey: `${STOCK_DIRECT_REGISTRATION}:${row.registration_no}`, createdBy: appUserId,
    lines: perRow[i].map((piece, seq) => ({
      itemId: Number(checked[i].itemId), lotId: Number(lotIds[firstPiece[i] + seq]), qty: piece.qty.toNumber(), uomId: Number(checked[i].uomId),
      to: {
        warehouseId: Number(checked[i].warehouseId), locationId: Number(checked[i].locationId),
        qualityStatusCode: 'NORMAL', inventoryStatusCode: 'AVAILABLE',
      },
      ownershipTypeCode: 'OWNED',
    })),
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

  // 등록의 LOT 칸은 대표(첫 LOT)다 — 봉지 LOT 전부는 원천 칸(`source_id`)으로 찾는다.
  const firstLotIds = firstPiece.map((j) => lotIds[j]);
  await tx.$executeRaw`
    UPDATE inventory.stock_direct_registration r
       SET status_code = ${POSTED}, lot_id = v.lot_id, posted_at = ${occurredAt}, posted_by = ${BigInt(appUserId)},
           updated_by = ${BigInt(appUserId)}, updated_at = now(), version_no = r.version_no + 1
      FROM unnest(${rows.map((row) => row.stock_direct_registration_id.toString())}::bigint[],
                  ${firstLotIds.map(String)}::bigint[]) AS v(id, lot_id)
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
    select: { is_active: true, item_type_code: true, base_uom_id: true, ...ITEM_SPLIT_SELECT },
  });
  const splitTable = await splitTableOf(tx, items.map((i) => i.item_id), siteToday());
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
    const pieces = splitsByLotSize(lotTypeCode, warehouse.warehouse_type_code) ? splitPiecesOf(row.qty, item, splitTable) : null;
    return {
      lotTypeCode, plantId: warehouse.plant_id, itemId: row.item_id, qty: row.qty, uomId: item.base_uom_id,
      warehouseId: row.warehouse_id, locationId: row.location_id, targetRoutingOperationId: null, sourceProcessId: null,
      manufacturedOn: row.manufactured_on, packageUomId: row.package_uom_id, packageCount: row.package_count,
      qtyPerPackage: row.qty_per_package, reasonCode: row.reason_code, remarks: row.remarks,
      lotCount: pieces?.length ?? lotCountOf(lotTypeCode, warehouse.warehouse_type_code, row.package_count),
      pieces,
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
