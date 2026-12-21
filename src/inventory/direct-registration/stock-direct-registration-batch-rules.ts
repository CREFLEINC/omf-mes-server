import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { assertCodeValues } from '../../common/master';
import { siteToday } from '../../planning/routing/routing.service';
import {
  PACKAGE_COUNT_MAX,
  QTY_SCALE,
  REASON_GROUP,
  CheckedRegistration,
  quantityOf,
} from './stock-direct-registration-rules';
import { batchLotCountErrors, lineLotCountErrors, lotCountOf } from './bag-lots';
import { ITEM_SPLIT_SELECT, ItemSplitFacts, splitPiecesOf, splitsByLotSize, splitTableOf } from './material-warehouse-split';
import type { StockUomTable } from '../../core/bom/stock-uom';

/** 엑셀 묶음(omf-all-around#495) — 결재 대상 유형 · 채번 · 엔티티 등록부가 모두 이 값이다. */
export const STOCK_DIRECT_REGISTRATION_BATCH = 'STOCK_DIRECT_REGISTRATION_BATCH';
const DEFAULT_REASON = 'OPENING_STOCK';

type BatchLotType = 'MATERIAL' | 'PRODUCTION';

/**
 * 품목 유형 → 받는 LOT 종류. 한 건 등록이 LOT 종류마다 받는 품목 유형(`ITEM_TYPES`)과 같은 나눔이다.
 * 하나뿐이면 비운 줄을 그 값으로 정한다. 반제품은 외주로 들어와 입하처럼 자재 LOT 이 되기도 해서 꼭 고른다(사용자 결정 2026-12-15).
 * 공정 투입(WIP)은 엑셀에서 받지 않는다(사용자 결정 2026-12-14).
 */
const LOT_TYPES_OF: Readonly<Record<string, readonly BatchLotType[]>> = {
  RAW_MATERIAL: ['MATERIAL'],
  SUBSIDIARY_MATERIAL: ['MATERIAL'],
  MERCHANDISE: ['MATERIAL'],
  FINISHED: ['PRODUCTION'],
  SEMI_FINISHED: ['MATERIAL', 'PRODUCTION'],
};

/** 계약 `StockDirectRegistrationBatchLineInput` — 칸은 모두 비울 수 있고 빈 필수 칸은 줄 오류다. */
export interface BatchLineInput {
  itemCode?: string | null;
  lotTypeCode?: BatchLotType | null;
  warehouseCode?: string | null;
  locationCode?: string | null;
  quantity?: number | null;
  manufacturedOn?: string | null;
  packageUomCode?: string | null;
  packageCount?: number | null;
  remarks?: string | null;
}

/** 계약 `StockDirectRegistrationBatchCreate`. */
export interface BatchInput {
  plantId: number;
  itemTypeCodes: string[];
  reasonCode?: string | null;
  remarks?: string | null;
  lines: BatchLineInput[];
}

/** 계약 `StockDirectRegistrationBatchValidationLine`. */
export interface BatchLineView {
  index: number;
  itemId: number | null;
  itemName: string | null;
  itemTypeCode: string | null;
  uomCode: string | null;
  lotTypeCode: BatchLotType | null;
  warehouseId: number | null;
  warehouseName: string | null;
  locationId: number | null;
  qtyPerPackage: number | null;
  /** 반영이 만들 LOT 수 — 생산창고 자재 줄은 포장 수(`lotCountOf`). 오류 줄은 비어 있다. */
  lotCount: number | null;
  errors: ErrorItem[];
}

/** 검사한 줄 — 오류가 없으면 한 건 등록의 검사 결과 모양(`registration`)으로 옮겨 둔다(묶음 등록이 그대로 표에 쓴다). */
export interface CheckedBatchLine extends BatchLineView {
  registration: CheckedRegistration | null;
}

export interface CheckedBatch {
  plantId: bigint;
  itemTypeCodes: string[];
  reasonCode: string;
  remarks: string | null;
  lines: CheckedBatchLine[];
}

type Db = Pick<Prisma.TransactionClient, 'plant' | 'item' | 'uom' | 'warehouse' | 'location' | 'code_value' | 'item_uom_conversion'>;

/**
 * 묶음 검사 — 머리 값이 틀리면 400 으로 던지고, 줄은 던지지 않고 줄마다 오류를 모은다(미리 보기 표).
 * 코드 찾기는 칸마다 한 번에 읽는다(최대 5,000줄).
 */
export async function checkBatch(db: Db, input: BatchInput): Promise<CheckedBatch> {
  const reasonCode = input.reasonCode == null || input.reasonCode.trim() === '' ? DEFAULT_REASON : input.reasonCode;
  const unknownTypes = input.itemTypeCodes.filter((code) => !(code in LOT_TYPES_OF));
  const plant = await db.plant.findUnique({ where: { plant_id: input.plantId }, select: { plant_id: true } });
  const header: ErrorItem[] = [];
  if (plant === null) header.push(field('plantId', ERROR_CODE.INVALID, '없는 공장입니다.'));
  if (unknownTypes.length > 0) {
    header.push(field('itemTypeCodes', ERROR_CODE.INVALID, `재고 직접 등록이 받는 품목 유형이 아닙니다: ${unknownTypes.join(', ')}`));
  }
  if (header.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, header);
  await assertCodeValues(db, [{ field: 'reasonCode', value: reasonCode, groupCode: REASON_GROUP }]);

  const masters = await readMasters(db, input.plantId, input.lines);
  const scope = new Set(input.itemTypeCodes);
  const lines = input.lines.map((line, index) => checkLine(line, index, masters, scope, reasonCode, BigInt(input.plantId)));
  // 줄 상한(5,000)과 따로 LOT 수로 막는다 — 반영 작업량은 줄이 아니라 LOT 수에 비례한다(`BAG_LOT_BATCH_MAX`).
  const lotErrors = batchLotCountErrors(lines.reduce((sum, line) => sum + (line.lotCount ?? 0), 0));
  if (lotErrors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, lotErrors);
  return {
    plantId: BigInt(input.plantId),
    itemTypeCodes: [...scope],
    reasonCode,
    remarks: input.remarks == null || input.remarks.trim() === '' ? null : input.remarks.trim(),
    lines,
  };
}

interface LocationRow { location_id: bigint; warehouse_id: bigint; is_active: boolean; location_code: string; alias_name: string | null }

interface Masters {
  items: Map<string, ItemSplitFacts & { item_id: bigint; item_name: string; item_type_code: string; is_active: boolean; base_uom_id: bigint }>;
  splitTable: StockUomTable;
  uomCodeById: Map<bigint, string>;
  packageUoms: Map<string, bigint>;
  warehouses: Map<string, { warehouse_id: bigint; warehouse_name: string; warehouse_type_code: string; is_active: boolean }>;
  /** 적은 글자(별칭 또는 위치 코드)로 찾은 위치 전부 — 별칭은 창고가 다르면 겹칠 수 있어 창고로 거른다. */
  locations: Map<string, LocationRow[]>;
  /** 켜진 하위가 있는 위치 — 재고는 맨 아래 위치에만 둔다(`assertLeafDestinations`). */
  parents: Set<bigint>;
}

async function readMasters(db: Db, plantId: number, lines: readonly BatchLineInput[]): Promise<Masters> {
  const codes = (pick: (line: BatchLineInput) => string | null | undefined): string[] =>
    [...new Set(lines.map((line) => pick(line)?.trim()).filter((code): code is string => !!code))];
  const [items, warehouses, locations, packageUoms] = await Promise.all([
    db.item.findMany({
      where: { item_code: { in: codes((l) => l.itemCode) } },
      select: { item_code: true, item_name: true, item_type_code: true, is_active: true, base_uom_id: true, ...ITEM_SPLIT_SELECT },
    }),
    db.warehouse.findMany({
      where: { plant_id: plantId, warehouse_code: { in: codes((l) => l.warehouseCode) } },
      select: { warehouse_id: true, warehouse_code: true, warehouse_name: true, warehouse_type_code: true, is_active: true },
    }),
    db.location.findMany({
      where: { OR: [{ alias_name: { in: codes((l) => l.locationCode) } }, { location_code: { in: codes((l) => l.locationCode) } }] },
      select: { location_id: true, location_code: true, alias_name: true, warehouse_id: true, is_active: true },
    }),
    db.uom.findMany({ where: { uom_code: { in: codes((l) => l.packageUomCode) } }, select: { uom_id: true, uom_code: true } }),
  ]);
  const [baseUoms, children] = await Promise.all([
    db.uom.findMany({ where: { uom_id: { in: [...new Set(items.map((i) => i.base_uom_id))] } }, select: { uom_id: true, uom_code: true } }),
    db.location.findMany({
      where: { parent_location_id: { in: locations.map((l) => l.location_id) }, is_active: true },
      select: { parent_location_id: true },
    }),
  ]);
  return {
    items: new Map(items.map((i) => [i.item_code, i])),
    splitTable: await splitTableOf(db, items.map((i) => i.item_id), siteToday()),
    uomCodeById: new Map(baseUoms.map((u) => [u.uom_id, u.uom_code])),
    packageUoms: new Map(packageUoms.map((u) => [u.uom_code, u.uom_id])),
    warehouses: new Map(warehouses.map((w) => [w.warehouse_code, w])),
    locations: locationsByText(locations),
    parents: new Set(children.map((c) => c.parent_location_id).filter((id): id is bigint => id !== null)),
  };
}

function locationsByText(rows: readonly LocationRow[]): Map<string, LocationRow[]> {
  const byText = new Map<string, LocationRow[]>();
  for (const row of rows) {
    for (const text of new Set([row.alias_name, row.location_code])) {
      if (text !== null) byText.set(text, [...(byText.get(text) ?? []), row]);
    }
  }
  return byText;
}

/** 별칭을 먼저 찾고(고객사는 위치 코드를 모른다 · 사용자 결정 2026-12-21), 없으면 위치 코드로 찾는다. 별칭은 같은 창고 안에서 하나여야 한다. */
function locationOf(
  text: string,
  warehouseId: bigint | undefined,
  masters: Masters,
): { location: LocationRow | undefined; ambiguous: boolean } {
  const found = (masters.locations.get(text) ?? []).filter((row) => warehouseId === undefined || row.warehouse_id === warehouseId);
  const byAlias = found.filter((row) => row.alias_name === text);
  const pool = byAlias.length > 0 ? byAlias : found.filter((row) => row.location_code === text);
  return { location: pool[0], ambiguous: pool.length > 1 };
}

function checkLine(
  line: BatchLineInput,
  index: number,
  masters: Masters,
  scope: ReadonlySet<string>,
  reasonCode: string,
  plantId: bigint,
): CheckedBatchLine {
  const errors: ErrorItem[] = [];
  const required = (name: keyof BatchLineInput, value: string | null | undefined, label: string): string | null => {
    const text = value?.trim();
    if (text) return text;
    errors.push(field(name, ERROR_CODE.REQUIRED, `${label}를 넣으세요.`));
    return null;
  };

  const itemCode = required('itemCode', line.itemCode, '품목 코드');
  const item = itemCode === null ? undefined : masters.items.get(itemCode);
  if (itemCode !== null && (item === undefined || !item.is_active)) {
    errors.push(field('itemCode', ERROR_CODE.INVALID, '사용 중인 품목이 아닙니다.'));
  } else if (item !== undefined && !scope.has(item.item_type_code)) {
    errors.push(field('itemCode', ERROR_CODE.INVALID, '이 탭에서 등록하는 품목 유형이 아닙니다.'));
  }
  const lotTypeCode = item === undefined ? null : lotTypeOf(item.item_type_code, line.lotTypeCode, errors);

  const warehouseCode = required('warehouseCode', line.warehouseCode, '창고 코드');
  const warehouse = warehouseCode === null ? undefined : masters.warehouses.get(warehouseCode);
  if (warehouseCode !== null && (warehouse === undefined || !warehouse.is_active)) {
    errors.push(field('warehouseCode', ERROR_CODE.INVALID, '이 공장의 사용 중인 창고가 아닙니다.'));
  }
  const locationCode = required('locationCode', line.locationCode, '위치 코드');
  const { location, ambiguous } = locationCode === null ? { location: undefined, ambiguous: false } : locationOf(locationCode, warehouse?.warehouse_id, masters);
  if (ambiguous) {
    errors.push(field('locationCode', ERROR_CODE.INVALID, '같은 별칭의 위치가 여럿입니다 — 위치 코드로 적으세요.'));
  } else if (locationCode !== null && (location === undefined || !location.is_active)) {
    errors.push(field('locationCode', ERROR_CODE.INVALID, '이 창고의 사용 중인 위치가 아닙니다.'));
  } else if (location !== undefined && masters.parents.has(location.location_id)) {
    errors.push(field('locationCode', ERROR_CODE.INVALID, '하위 위치가 있는 위치입니다 — 맨 아래 위치를 적습니다.'));
  }

  let qty: Prisma.Decimal | null = null;
  if (line.quantity == null) errors.push(field('quantity', ERROR_CODE.REQUIRED, '수량을 넣으세요.'));
  else {
    const before = errors.length;
    const checked = quantityOf(line.quantity, errors);
    if (errors.length === before) qty = checked;
  }
  const pack = packageOf(line, lotTypeCode, qty, masters, errors);
  const pieces = item !== undefined && qty !== null && lotTypeCode !== null && splitsByLotSize(lotTypeCode, warehouse?.warehouse_type_code ?? null)
    ? splitPiecesOf(qty, item, masters.splitTable) : null;
  const lotCount = pieces?.length ?? (lotTypeCode === null ? 1 : lotCountOf(lotTypeCode, warehouse?.warehouse_type_code ?? null, pack?.packageCount ?? null));
  errors.push(...lineLotCountErrors(lotCount, pieces === null ? 'packageCount' : 'quantity', pieces !== null));

  const view: BatchLineView = {
    index,
    itemId: item === undefined ? null : Number(item.item_id),
    itemName: item?.item_name ?? null,
    itemTypeCode: item?.item_type_code ?? null,
    uomCode: item === undefined ? null : masters.uomCodeById.get(item.base_uom_id) ?? null,
    lotTypeCode,
    warehouseId: warehouse === undefined ? null : Number(warehouse.warehouse_id),
    warehouseName: warehouse?.warehouse_name ?? null,
    locationId: location === undefined ? null : Number(location.location_id),
    qtyPerPackage: pack === null ? null : pack.qtyPerPackage.toNumber(),
    lotCount: errors.length > 0 ? null : lotCount,
    errors,
  };
  if (errors.length > 0 || item === undefined || lotTypeCode === null || warehouse === undefined || location === undefined || qty === null) {
    return { ...view, registration: null };
  }
  return {
    ...view,
    registration: {
      lotTypeCode,
      plantId,
      itemId: item.item_id,
      qty,
      uomId: item.base_uom_id,
      warehouseId: warehouse.warehouse_id,
      locationId: location.location_id,
      targetRoutingOperationId: null,
      sourceProcessId: null,
      manufacturedOn: line.manufacturedOn == null ? null : new Date(line.manufacturedOn),
      packageUomId: pack?.packageUomId ?? null,
      packageCount: pack?.packageCount ?? null,
      qtyPerPackage: pack?.qtyPerPackage ?? null,
      pieces,
      reasonCode,
      remarks: line.remarks == null || line.remarks.trim() === '' ? null : line.remarks.trim(),
      lotCount,
    },
  };
}

function lotTypeOf(itemTypeCode: string, given: BatchLotType | null | undefined, errors: ErrorItem[]): BatchLotType | null {
  const allowed = LOT_TYPES_OF[itemTypeCode];
  if (allowed === undefined) {
    errors.push(field('itemCode', ERROR_CODE.INVALID, '재고 직접 등록이 받는 품목 유형이 아닙니다.'));
    return null;
  }
  if (given == null) {
    if (allowed.length === 1) return allowed[0];
    errors.push(field('lotTypeCode', ERROR_CODE.REQUIRED, '반제품은 LOT 종류(자재 · 생산)를 고릅니다.'));
    return null;
  }
  if (!allowed.includes(given)) {
    const message = given === 'PRODUCTION' ? '원자재 · 부자재 · 상품은 자재 LOT 만 받습니다.' : '완제품은 생산 LOT 만 받습니다.';
    errors.push(field('lotTypeCode', ERROR_CODE.INVALID, message));
    return null;
  }
  return given;
}

/**
 * 포장 — 자재 LOT 만, 단위 · 포장 수 둘 다 넣거나 둘 다 비운다. 포장당 수량은 서버가 수량 ÷ 포장 수로 채우고,
 * 곱이 수량과 정확히 같아야 한다(LOT 표 `ck_lot_package` — 한 건 등록과 같은 이유).
 */
function packageOf(
  line: BatchLineInput,
  lotTypeCode: BatchLotType | null,
  qty: Prisma.Decimal | null,
  masters: Masters,
  errors: ErrorItem[],
): { packageUomId: bigint; packageCount: number; qtyPerPackage: Prisma.Decimal } | null {
  const uomCode = line.packageUomCode?.trim() || null;
  const count = line.packageCount ?? null;
  if (uomCode === null && count === null) return null;
  if (uomCode === null || count === null) {
    errors.push(field(uomCode === null ? 'packageUomCode' : 'packageCount', ERROR_CODE.REQUIRED, '포장 단위 · 포장 수는 둘 다 넣거나 둘 다 비웁니다.'));
    return null;
  }
  if (lotTypeCode === 'PRODUCTION') {
    errors.push(field('packageUomCode', ERROR_CODE.INVALID, '포장은 자재 LOT 만 받습니다.'));
    return null;
  }
  const packageUomId = masters.packageUoms.get(uomCode);
  if (packageUomId === undefined) errors.push(field('packageUomCode', ERROR_CODE.INVALID, '없는 포장 단위입니다.'));
  if (!Number.isInteger(count) || count <= 0 || count > PACKAGE_COUNT_MAX) {
    errors.push(field('packageCount', ERROR_CODE.RANGE, '포장 수는 1 이상 정수입니다.'));
    return null;
  }
  if (qty === null || packageUomId === undefined) return null;
  const perPackage = qty.div(count);
  if (perPackage.decimalPlaces() > QTY_SCALE || !perPackage.mul(count).eq(qty)) {
    errors.push(field('packageCount', ERROR_CODE.INVALID, `수량이 포장 수로 나누어떨어지지 않습니다(포장당 수량은 소수 ${QTY_SCALE}자리까지).`));
    return null;
  }
  return { packageUomId, packageCount: count, qtyPerPackage: perPackage };
}

/** 검사 응답 — 줄마다 찾은 값과 오류. */
export function validationView(checked: CheckedBatch): { lineCount: number; errorLineCount: number; lines: BatchLineView[] } {
  const lines = checked.lines.map(({ registration: _registration, ...view }) => view);
  return { lineCount: lines.length, errorLineCount: lines.filter((line) => line.errors.length > 0).length, lines };
}
