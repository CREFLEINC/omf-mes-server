import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { fgKey, fgLinkMessage, resolveFgLocations } from '../../core/erp-warehouse/fg-location';
import { PrismaService } from '../../prisma/prisma.service';
import { plantScopeFor } from './production-order-scope';

/** 계약 `ProductionOrderImportLineInput` — 칸은 모두 비울 수 있고 빈 필수 칸은 줄 오류다. */
export interface ImportLineInput {
  productionOrderNo?: string | null;
  itemCode?: string | null;
  orderQty?: number | null;
  uomCode?: string | null;
  plannedStartDate?: string | null;
  dueDate?: string | null;
  operationNo?: string | null;
  storageLocationCode?: string | null;
  orderStatus?: string | null;
  producedQty?: number | null;
}

/** 계약 `ProductionOrderImport`. */
export interface ImportInput {
  plantId: number;
  lines: ImportLineInput[];
}

/** 계약 `ProductionOrderImportLine`. */
export interface ImportLineView {
  index: number;
  productionOrderNo: string | null;
  itemId: number | null;
  itemName: string | null;
  warehouseName: string | null;
  productionOrderId: number | null;
  errors: ErrorItem[];
}

export interface ImportView {
  lineCount: number;
  errorLineCount: number;
  lines: ImportLineView[];
}

interface CheckedLine {
  view: ImportLineView;
  /** 오류 없는 줄만 — 그대로 표에 넣는다. */
  data: Prisma.production_orderCreateManyInput | null;
}

/** ERP 화면(P4415MA1)이 내려 주는 오더상태 — 확정돼 생산할 수 있는 것만 받는다. */
const RELEASED = 'release';
const RECEIVED = 'RECEIVED';
/** `order_qty` 는 numeric(20,6) 이다. */
const QTY_SCALE = 6;
const QTY_LIMIT = new Prisma.Decimal(10).pow(14);
/** `erp_operation_no` varchar(3). */
const OPERATION_NO_LENGTH = 3;
const DUPLICATED = '이미 등록된 ERP W/O 번호입니다.';

type Db = Prisma.TransactionClient;

/**
 * ERP 화면에서 내려받은 엑셀의 ERP W/O 를 넣는다(사용자 결정 2026-12-17). 엑셀은 화면이 읽고 줄을 코드로 보낸다.
 * ERP 가 보낸 것과 같은 일반 ERP W/O 로 넣는다 — 번호 두 칸이 같아 나중에 ERP 가 같은 번호를 보내면 그 행에 이어지고,
 * 자동 W/O 공장이면 실행기가 배포한다. 새 번호만 받는다 — 고치거나 취소하는 길이 아니다.
 */
@Injectable()
export class ProductionOrderImportService {
  constructor(private readonly prisma: PrismaService) {}

  async validate(input: ImportInput, actor: number): Promise<ImportView> {
    return viewOf((await this.check(this.prisma, input, actor)).map((line) => line.view));
  }

  /** 오류 없는 줄만 넣고 나머지는 줄마다 사유를 돌려준다. */
  async create(input: ImportInput, actor: number, tx: Db): Promise<ImportView> {
    const checked = await this.check(tx, input, actor);
    // 검사와 넣기 사이에 같은 번호가 먼저 들어오면(ERP 받기 · 다른 사람) 그 줄만 건너뛴다.
    const created = await tx.production_order.createManyAndReturn({
      data: checked.flatMap((line) => (line.data === null ? [] : [line.data])),
      skipDuplicates: true,
      select: { production_order_id: true, production_order_no: true },
    });
    const idOf = new Map(created.map((row) => [row.production_order_no, Number(row.production_order_id)]));
    return viewOf(checked.map(({ view, data }) => {
      if (data === null) return view;
      const productionOrderId = idOf.get(data.production_order_no);
      return productionOrderId === undefined ? { ...view, errors: [duplicated()] } : { ...view, productionOrderId };
    }));
  }

  private async check(db: Db, input: ImportInput, actor: number): Promise<CheckedLine[]> {
    await plantScopeFor(db, actor, input.plantId);
    const plant = await db.plant.findUnique({
      where: { plant_id: input.plantId }, select: { plant_id: true, is_active: true, business_unit_id: true },
    });
    if (plant === null || !plant.is_active) throw plantError('없거나 사용 중지된 공장입니다.');
    if (plant.business_unit_id === null) throw plantError('사업부가 지정되지 않은 공장입니다.');
    const fixed = { plant_id: plant.plant_id, business_unit_id: plant.business_unit_id, created_by: BigInt(actor), updated_by: BigInt(actor) };
    const masters = await readMasters(db, plant.plant_id, input.lines);
    const seen = new Set<string>();
    return input.lines.map((line, index) => {
      const checked = checkLine(line, index, masters, fixed, seen);
      if (checked.view.productionOrderNo !== null) seen.add(checked.view.productionOrderNo);
      return checked;
    });
  }
}

async function readMasters(db: Db, plantId: bigint, lines: readonly ImportLineInput[]) {
  const texts = (pick: (line: ImportLineInput) => string | null | undefined): string[] =>
    [...new Set(lines.map((line) => textOf(pick(line))).filter((text): text is string => text !== null))];
  const orderNos = texts((line) => line.productionOrderNo);
  const [items, orders, warehouses] = await Promise.all([
    db.item.findMany({
      where: { item_code: { in: texts((line) => line.itemCode) } },
      select: { item_id: true, item_code: true, item_name: true, is_active: true, base_uom_id: true, uom: { select: { uom_code: true } } },
    }),
    db.production_order.findMany({
      where: { OR: [{ production_order_no: { in: orderNos } }, { erp_order_no: { in: orderNos } }] },
      select: { production_order_no: true, erp_order_no: true },
    }),
    resolveFgLocations(db, texts((line) => line.storageLocationCode).map((erpCode) => ({ plantId, erpCode }))),
  ]);
  return {
    items: new Map(items.map((item) => [item.item_code, item])),
    takenNos: new Set(orders.flatMap((order) => [order.production_order_no, order.erp_order_no])),
    warehouseOf: (erpCode: string) => warehouses.get(fgKey({ plantId, erpCode })),
  };
}

type Masters = Awaited<ReturnType<typeof readMasters>>;
type Fixed = Pick<Prisma.production_orderCreateManyInput, 'plant_id' | 'business_unit_id' | 'created_by' | 'updated_by'>;

function checkLine(line: ImportLineInput, index: number, masters: Masters, fixed: Fixed, seen: ReadonlySet<string>): CheckedLine {
  const errors: ErrorItem[] = [];
  const invalid = (name: keyof ImportLineInput, message: string): void => { errors.push(field(name, ERROR_CODE.INVALID, message)); };
  const required = (name: keyof ImportLineInput, value: string | null | undefined, message: string): string | null => {
    const text = textOf(value);
    if (text === null) errors.push(field(name, ERROR_CODE.REQUIRED, message));
    return text;
  };

  const orderNo = required('productionOrderNo', line.productionOrderNo, 'ERP W/O 번호가 비었습니다.');
  if (orderNo !== null && masters.takenNos.has(orderNo)) errors.push(duplicated());
  else if (orderNo !== null && seen.has(orderNo)) {
    errors.push(field('productionOrderNo', ERROR_CODE.UNIQUE_VIOLATION, '파일 안에 같은 ERP W/O 번호가 두 번 있습니다.'));
  }

  const itemCode = required('itemCode', line.itemCode, '품목 코드가 비었습니다.');
  const item = itemCode === null ? undefined : masters.items.get(itemCode);
  if (itemCode !== null && item?.is_active !== true) invalid('itemCode', 'MES 에 없거나 사용 중지된 품목입니다.');
  const uomCode = required('uomCode', line.uomCode, '오더단위가 비었습니다.');
  // 단위가 다르면 생산입고를 ERP 로 보낼 수 없다(`production-receipt.send.ts`).
  if (uomCode !== null && item !== undefined && uomCode !== item.uom.uom_code) {
    invalid('uomCode', `오더단위(${uomCode})가 품목 기본단위(${item.uom.uom_code})와 다릅니다.`);
  }

  const qty = line.orderQty == null ? null : new Prisma.Decimal(line.orderQty);
  if (qty === null) errors.push(field('orderQty', ERROR_CODE.REQUIRED, '오더수량이 비었습니다.'));
  else if (qty.lessThanOrEqualTo(0) || qty.greaterThanOrEqualTo(QTY_LIMIT) || qty.decimalPlaces() > QTY_SCALE) {
    errors.push(field('orderQty', ERROR_CODE.RANGE, '오더수량은 0보다 크고 정수 14자리·소수 6자리까지입니다.'));
  }
  const startDate = required('plannedStartDate', line.plannedStartDate, '착수예정일이 비었습니다.');

  // 글자 그대로 둔다 — ERP 가 `1` 과 `010` 을 섞어 쓰고, 생산입고에 받은 값을 돌려준다.
  const operationNo = required('operationNo', line.operationNo, '공정 번호가 비었습니다 — 없으면 ERP 로 생산입고를 보낼 수 없습니다.');
  if (operationNo !== null && operationNo.length > OPERATION_NO_LENGTH) invalid('operationNo', '공정 번호는 3자까지입니다.');

  const storageCode = required('storageLocationCode', line.storageLocationCode, '입고 창고를 고르세요.');
  const storage = storageCode === null ? undefined : masters.warehouseOf(storageCode);
  if (storage?.kind === 'LINK_FAILED') errors.push(field('storageLocationCode', storage.reason, fgLinkMessage(storage)));

  const status = required('orderStatus', line.orderStatus, '오더상태가 비었습니다.');
  if (status !== null && status.toLowerCase() !== RELEASED) invalid('orderStatus', `오더상태가 Release 가 아닙니다(${status}).`);
  if (line.producedQty == null) errors.push(field('producedQty', ERROR_CODE.REQUIRED, '생산수량이 비었습니다.'));
  else if (line.producedQty !== 0) invalid('producedQty', 'ERP 에 이미 생산 실적이 있는 W/O 입니다.');

  const view: ImportLineView = {
    index,
    productionOrderNo: orderNo,
    itemId: item === undefined ? null : Number(item.item_id),
    itemName: item?.item_name ?? null,
    warehouseName: storage?.kind === 'ERP_STORAGE_LOCATION' ? storage.warehouse.name : null,
    productionOrderId: null,
    errors,
  };
  if (errors.length > 0 || orderNo === null || item === undefined || qty === null || startDate === null) return { view, data: null };
  return {
    view,
    data: {
      ...fixed,
      production_order_no: orderNo,
      erp_order_no: orderNo,
      item_id: item.item_id,
      order_qty: qty,
      uom_id: item.base_uom_id,
      planned_start_date: new Date(startDate),
      due_date: line.dueDate == null ? null : new Date(line.dueDate),
      erp_operation_no: operationNo,
      erp_storage_location_code: storageCode,
      status_code: RECEIVED,
    },
  };
}

function viewOf(lines: ImportLineView[]): ImportView {
  return { lineCount: lines.length, errorLineCount: lines.filter((line) => line.errors.length > 0).length, lines };
}

function duplicated(): ErrorItem {
  return field('productionOrderNo', ERROR_CODE.UNIQUE_VIOLATION, DUPLICATED);
}

function plantError(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [field('plantId', ERROR_CODE.INVALID, message)]);
}

function textOf(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}
