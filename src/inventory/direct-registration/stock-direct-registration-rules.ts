import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { assertCodeValues } from '../../common/master';
import { outboxMessageKey } from '../../core/outbox';
import { MES_MANAGED_OPERATION } from '../../core/work-order';
import { usableWhere } from '../../planning/routing/routing.service';
import { previousOperation } from '../../production/work-order/wip-source-operation';
import { lineLotCountErrors, lotCountOf, type LotPiece } from './bag-lots';
import { ITEM_SPLIT_SELECT, splitPiecesOf, splitsByLotSize, splitTableOf } from './material-warehouse-split';

/** 재고 직접 등록(omf-all-around#376) — 결재 유형 · 결재 대상 · LOT 원천 · 채번이 모두 이 값이다. */
export const STOCK_DIRECT_REGISTRATION = 'STOCK_DIRECT_REGISTRATION';
export const REASON_GROUP = 'STOCK_DIRECT_REGISTRATION_REASON';
export const REGISTERED = 'REGISTERED';
export const POSTED = 'POSTED';

/** 반영 뒤 연결이 ERP 로 보내는 메시지의 키(omf-all-around#383) — 등록번호는 유일하고 연결은 한 번뿐이라 평생 한 번 적재된다. */
export function linkMessageKey(interfaceCode: string, registrationNo: string): string {
  return outboxMessageKey(interfaceCode, `SDR:${registrationNo}`);
}

export type DirectLotType = 'MATERIAL' | 'PRODUCTION' | 'WIP';
const LOT_TYPES: readonly DirectLotType[] = ['MATERIAL', 'PRODUCTION', 'WIP'];

/**
 * LOT 종류마다 받는 품목 유형 — 입하가 자재 LOT 을 만드는 품목(상품 포함)과 생산 품목(`productionItemWhere`)을 따른다.
 * 외주 반제품은 입하로 들어오면 자재 LOT 이라 자재에도 받는다(사용자 결정 2026-12-15).
 */
const ITEM_TYPES: Readonly<Record<DirectLotType, readonly string[]>> = {
  MATERIAL: ['RAW_MATERIAL', 'SUBSIDIARY_MATERIAL', 'MERCHANDISE', 'SEMI_FINISHED'],
  PRODUCTION: ['FINISHED', 'SEMI_FINISHED'],
  WIP: ['FINISHED', 'SEMI_FINISHED'],
};
const ITEM_TYPE_MESSAGE: Readonly<Record<DirectLotType, string>> = {
  MATERIAL: '자재(원자재 · 부자재 · 상품 · 반제품) 품목이 아닙니다.',
  PRODUCTION: '제품 · 반제품 품목이 아닙니다.',
  WIP: '제품 · 반제품 품목이 아닙니다.',
};

/** `app.qty_t` = `numeric(20,6)` — 스케일 6 · 정수부 14(재생재 등록과 같은 판정 · 조용한 반올림 금지). */
export const QTY_SCALE = 6;
const QTY_INT_LIMIT = '100000000000000';
/** 포장 수 칸(int4) 상한. */
export const PACKAGE_COUNT_MAX = 2_147_483_647;
const REMARKS_MAX = 500;

/** 계약 `StockDirectRegistrationCreate`. 반제품은 창고 · 위치 대신 공장 · 투입할 공정을 받는다. */
export interface StockDirectRegistrationCreate {
  lotTypeCode: DirectLotType;
  itemId: number;
  quantity: number;
  warehouseId?: number | null;
  locationId?: number | null;
  plantId?: number | null;
  targetRoutingOperationId?: number | null;
  manufacturedOn?: string | null;
  packageUomId?: number | null;
  packageCount?: number | null;
  qtyPerPackage?: number | null;
  reasonCode: string;
  remarks?: string | null;
}

/** 검사를 통과한 값 — 서버가 정한 공장 · 단위 · 출처 공정이 붙는다. */
export interface CheckedRegistration {
  lotTypeCode: DirectLotType;
  plantId: bigint;
  itemId: bigint;
  qty: Prisma.Decimal;
  uomId: bigint;
  warehouseId: bigint | null;
  locationId: bigint | null;
  targetRoutingOperationId: bigint | null;
  sourceProcessId: bigint | null;
  manufacturedOn: Date | null;
  packageUomId: bigint | null;
  packageCount: number | null;
  qtyPerPackage: Prisma.Decimal | null;
  reasonCode: string;
  remarks: string | null;
  /** 반영이 만들 LOT 수(`lotCountOf` · 자재창고는 `pieces` 의 수). */
  lotCount: number;
  /** 자재창고 자재 줄이 만들 LOT(`splitPiecesOf`) — 없으면(`null`) 줄 그대로 · 봉지 규칙이다. */
  pieces?: LotPiece[] | null;
}

type Db = Pick<
  Prisma.TransactionClient,
  'item' | 'warehouse' | 'location' | 'routing_operation' | 'uom' | 'code_value' | 'plant' | 'item_uom_conversion'
>;

/**
 * 등록 · 고치기가 같이 쓰는 검사. 본문만 보고 거를 것을 먼저 거르고, 기준정보는 한 번에 읽는다.
 * 혼적 금지 위치는 막지 않는다 — 재생재 등록과 같이 화면이 알리고 현장이 판단한다.
 */
export async function checkRegistration(
  db: Db,
  input: StockDirectRegistrationCreate,
  siteToday: string,
): Promise<CheckedRegistration> {
  const errors: ErrorItem[] = [];
  if (!LOT_TYPES.includes(input.lotTypeCode)) {
    errors.push(field('lotTypeCode', ERROR_CODE.INVALID, 'LOT 종류는 자재 · 생산 · 반제품 중 하나입니다.'));
  }
  const qty = quantityOf(input.quantity, errors);
  const pack = packageOf(input, errors);
  // 포장 수 × 포장당 수량은 수량과 «정확히» 같아야 한다 — LOT 표의 `ck_lot_package` 가 그렇게 요구해서, 반올림 차이를 받아 두면
  // 마지막 승인의 반영이 CHECK 위반(500)으로 매번 되돌아가 그 등록은 반려 말고는 풀 길이 없다(PR #1225 리뷰).
  if (pack.packageCount !== null && pack.qtyPerPackage !== null && errors.length === 0) {
    if (!pack.qtyPerPackage.mul(pack.packageCount).eq(qty)) {
      errors.push(field('qtyPerPackage', ERROR_CODE.INVALID, '포장 수 × 포장당 수량이 수량과 맞지 않습니다.'));
    }
  }
  if (input.remarks != null && input.remarks.length > REMARKS_MAX) {
    errors.push(field('remarks', ERROR_CODE.RANGE, `비고는 ${REMARKS_MAX}자까지입니다.`));
  }
  const wip = input.lotTypeCode === 'WIP';
  if (wip) {
    if (input.warehouseId != null) errors.push(field('warehouseId', ERROR_CODE.INVALID, '반제품은 창고를 받지 않습니다.'));
    if (input.locationId != null) errors.push(field('locationId', ERROR_CODE.INVALID, '반제품은 위치를 받지 않습니다.'));
    if (input.plantId == null) errors.push(field('plantId', ERROR_CODE.REQUIRED, '공장을 고르세요.'));
    if (input.targetRoutingOperationId == null) {
      errors.push(field('targetRoutingOperationId', ERROR_CODE.REQUIRED, '투입할 공정을 고르세요.'));
    }
  } else {
    if (input.warehouseId == null) errors.push(field('warehouseId', ERROR_CODE.REQUIRED, '창고를 고르세요.'));
    if (input.locationId == null) errors.push(field('locationId', ERROR_CODE.REQUIRED, '위치를 고르세요.'));
    if (input.targetRoutingOperationId != null) {
      errors.push(field('targetRoutingOperationId', ERROR_CODE.INVALID, '투입할 공정은 반제품만 받습니다.'));
    }
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

  await assertCodeValues(db, [{ field: 'reasonCode', value: input.reasonCode, groupCode: REASON_GROUP }]);
  const item = await db.item.findUnique({
    where: { item_id: input.itemId },
    select: { is_active: true, item_type_code: true, base_uom_id: true, ...ITEM_SPLIT_SELECT },
  });
  errors.push(...itemErrors(item, input.lotTypeCode));
  if (pack.packageUomId !== null) {
    const uom = await db.uom.findUnique({ where: { uom_id: pack.packageUomId }, select: { uom_id: true } });
    if (uom === null) errors.push(packageUomMissing());
  }
  const place = wip
    ? await wipPlace(db, input, siteToday, errors)
    : await stockPlace(db, input, errors);
  const bySize = place !== null && item !== null && splitsByLotSize(input.lotTypeCode, place.warehouseTypeCode);
  const pieces = bySize ? splitPiecesOf(qty, item, await splitTableOf(db, [item.item_id], siteToday)) : null;
  const lotCount = pieces?.length ?? (place === null ? 1 : lotCountOf(input.lotTypeCode, place.warehouseTypeCode, pack.packageCount));
  errors.push(...lineLotCountErrors(lotCount, pieces === null ? 'packageCount' : 'quantity', pieces !== null));
  if (errors.length > 0 || item === null || place === null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  }

  return {
    lotTypeCode: input.lotTypeCode,
    plantId: place.plantId,
    itemId: BigInt(input.itemId),
    qty,
    uomId: item.base_uom_id,
    warehouseId: place.warehouseId,
    locationId: place.locationId,
    targetRoutingOperationId: place.targetRoutingOperationId,
    sourceProcessId: place.sourceProcessId,
    manufacturedOn: input.manufacturedOn == null ? null : new Date(input.manufacturedOn),
    ...pack,
    reasonCode: input.reasonCode,
    remarks: input.remarks == null || input.remarks.trim() === '' ? null : input.remarks.trim(),
    lotCount,
    pieces,
  };
}

/** 품목 검사 — 한 건 등록과 묶음 승인 반영(`stock-direct-registration-batch-post.ts`)이 같은 규칙 · 문구를 쓴다. */
export function itemErrors(item: { is_active: boolean; item_type_code: string } | null, lotTypeCode: DirectLotType): ErrorItem[] {
  if (item === null || !item.is_active) return [field('itemId', ERROR_CODE.INVALID, '사용 중인 품목이 아닙니다.')];
  if (!ITEM_TYPES[lotTypeCode].includes(item.item_type_code)) return [field('itemId', ERROR_CODE.INVALID, ITEM_TYPE_MESSAGE[lotTypeCode])];
  return [];
}

export const packageUomMissing = (): ErrorItem => field('packageUomId', ERROR_CODE.INVALID, '없는 포장 단위입니다.');

/** 창고 · 위치 검사 — `location` 은 «그 창고의 사용 중» 위치로 찾은 결과다. */
export function stockPlaceErrors(warehouse: { is_active: boolean } | null, location: unknown): ErrorItem[] {
  const errors: ErrorItem[] = [];
  if (warehouse === null || !warehouse.is_active) errors.push(field('warehouseId', ERROR_CODE.INVALID, '사용 중인 창고가 아닙니다.'));
  if (location === null || location === undefined) {
    errors.push(field('locationId', ERROR_CODE.INVALID, '이 창고의 사용 중인 위치가 아닙니다.'));
  }
  return errors;
}

interface Place {
  plantId: bigint;
  warehouseId: bigint | null;
  locationId: bigint | null;
  targetRoutingOperationId: bigint | null;
  sourceProcessId: bigint | null;
  warehouseTypeCode: string | null;
}

/** 자재 · 생산 — 공장은 창고에서 정해지고, 위치는 «그 창고의 사용 중» 위치여야 한다(재생재 등록과 같은 그물). */
async function stockPlace(db: Db, input: StockDirectRegistrationCreate, errors: ErrorItem[]): Promise<Place | null> {
  const [warehouse, location] = await Promise.all([
    db.warehouse.findUnique({
      where: { warehouse_id: input.warehouseId as number },
      select: { plant_id: true, is_active: true, warehouse_type_code: true },
    }),
    db.location.findFirst({
      where: { location_id: input.locationId as number, warehouse_id: input.warehouseId as number, is_active: true },
      select: { location_id: true },
    }),
  ]);
  errors.push(...stockPlaceErrors(warehouse, location));
  if (warehouse === null || location === null) return null;
  return {
    plantId: warehouse.plant_id, warehouseId: BigInt(input.warehouseId as number), locationId: location.location_id,
    targetRoutingOperationId: null, sourceProcessId: null, warehouseTypeCode: warehouse.warehouse_type_code,
  };
}

/**
 * 반제품 — 투입할 공정은 그 품목의 사용 중 Routing 공정이고, 바로 앞 공정(외주 제외)이 있어야 한다. 앞 공정이 끝났는지 ·
 * 작업지시가 있는지는 보지 않는다(명세 2안). 결재 중 Routing 이 바뀌면 반영할 때 이 검사를 다시 돈다.
 */
async function wipPlace(
  db: Db,
  input: StockDirectRegistrationCreate,
  siteToday: string,
  errors: ErrorItem[],
): Promise<Place | null> {
  const [plant, target] = await Promise.all([
    db.plant.findUnique({ where: { plant_id: input.plantId as number }, select: { plant_id: true } }),
    db.routing_operation.findFirst({
      where: {
        routing_operation_id: input.targetRoutingOperationId as number,
        routing: { ...usableWhere(siteToday), item_id: input.itemId },
        ...MES_MANAGED_OPERATION,
      },
      select: { routing_id: true, operation_seq: true },
    }),
  ]);
  if (plant === null) errors.push(field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.'));
  if (target === null) {
    errors.push(field('targetRoutingOperationId', ERROR_CODE.INVALID, '이 품목의 사용 중인 Routing 의 MES 관리 공정이 아닙니다.'));
    return null;
  }
  const siblings = await db.routing_operation.findMany({
    where: { routing_id: target.routing_id, ...MES_MANAGED_OPERATION },
    select: {
      operation_seq: true, is_subcontract: true,
      process: { select: { process_id: true, process_code: true, process_name: true, name_vi: true } },
    },
  });
  const source = previousOperation(siblings, target.operation_seq);
  if (source === null) {
    errors.push(field('targetRoutingOperationId', ERROR_CODE.INVALID, '첫 공정(또는 앞 공정이 외주인 공정)에는 반제품을 넣을 수 없습니다.'));
    return null;
  }
  if (plant === null) return null;
  return {
    plantId: plant.plant_id, warehouseId: null, locationId: null,
    targetRoutingOperationId: BigInt(input.targetRoutingOperationId as number), sourceProcessId: source.processId,
    warehouseTypeCode: null,
  };
}

export function quantityOf(value: number, errors: ErrorItem[]): Prisma.Decimal {
  const qty = new Prisma.Decimal(value);
  if (!qty.isFinite() || qty.lte(0)) errors.push(field('quantity', ERROR_CODE.RANGE, '수량은 0보다 커야 합니다.'));
  else if (qty.decimalPlaces() > QTY_SCALE) {
    errors.push(field('quantity', ERROR_CODE.RANGE, `수량은 소수점 ${QTY_SCALE}자리까지입니다.`));
  } else if (qty.gte(QTY_INT_LIMIT)) errors.push(field('quantity', ERROR_CODE.RANGE, '수량은 정수 14자리를 넘을 수 없습니다.'));
  return qty;
}

/** 포장은 자재만, 셋 다 넣거나 다 비운다(`ck_stock_direct_registration_package`). */
function packageOf(
  input: StockDirectRegistrationCreate,
  errors: ErrorItem[],
): { packageUomId: bigint | null; packageCount: number | null; qtyPerPackage: Prisma.Decimal | null } {
  const given = [input.packageUomId, input.packageCount, input.qtyPerPackage].filter((v) => v != null).length;
  if (given === 0) return { packageUomId: null, packageCount: null, qtyPerPackage: null };
  if (input.lotTypeCode !== 'MATERIAL') {
    errors.push(field('packageUomId', ERROR_CODE.INVALID, '포장은 자재 LOT 만 받습니다.'));
  } else if (given < 3) {
    errors.push(field('packageUomId', ERROR_CODE.INVALID, '포장 단위 · 포장 수 · 포장당 수량은 셋 다 넣거나 다 비우세요.'));
  } else {
    // 포장 수는 int4 칸이다 — 넘치면 DB 가 500 으로 낸다.
    if (!Number.isInteger(input.packageCount) || (input.packageCount as number) <= 0 || (input.packageCount as number) > PACKAGE_COUNT_MAX) {
      errors.push(field('packageCount', ERROR_CODE.RANGE, '포장 수는 1 이상 정수입니다.'));
    }
    // 포장당 수량은 수량과 같은 칸(소수 6자리 · 정수 14자리) — 말없이 반올림되거나 0 으로 깎여 CHECK 위반이 나지 않게.
    const perPackage = new Prisma.Decimal(input.qtyPerPackage as number);
    if (!perPackage.isFinite() || perPackage.lte(0)) {
      errors.push(field('qtyPerPackage', ERROR_CODE.RANGE, '포장당 수량은 0보다 커야 합니다.'));
    } else if (perPackage.decimalPlaces() > QTY_SCALE) {
      errors.push(field('qtyPerPackage', ERROR_CODE.RANGE, `포장당 수량은 소수점 ${QTY_SCALE}자리까지입니다.`));
    } else if (perPackage.gte(QTY_INT_LIMIT)) {
      errors.push(field('qtyPerPackage', ERROR_CODE.RANGE, '포장당 수량은 정수 14자리를 넘을 수 없습니다.'));
    }
  }
  if (errors.length > 0) return { packageUomId: null, packageCount: null, qtyPerPackage: null };
  return {
    packageUomId: BigInt(input.packageUomId as number),
    packageCount: input.packageCount as number,
    qtyPerPackage: new Prisma.Decimal(input.qtyPerPackage as number),
  };
}

/** 표 한 행에 옮겨 쓰는 값 — 등록 · 고치기가 같은 칸을 쓴다. */
export function registrationColumns(
  checked: CheckedRegistration,
): Omit<Prisma.stock_direct_registrationUncheckedCreateInput, 'registration_no' | 'status_code'> {
  return {
    plant_id: checked.plantId,
    lot_type_code: checked.lotTypeCode,
    item_id: checked.itemId,
    qty: checked.qty,
    uom_id: checked.uomId,
    warehouse_id: checked.warehouseId,
    location_id: checked.locationId,
    target_routing_operation_id: checked.targetRoutingOperationId,
    source_process_id: checked.sourceProcessId,
    manufactured_on: checked.manufacturedOn,
    package_uom_id: checked.packageUomId,
    package_count: checked.packageCount,
    qty_per_package: checked.qtyPerPackage,
    reason_code: checked.reasonCode,
    remarks: checked.remarks,
  };
}
