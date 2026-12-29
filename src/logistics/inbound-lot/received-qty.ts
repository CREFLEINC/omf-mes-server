import { Prisma } from '@prisma/client';

import { ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { packagingOf } from '../../core/lot';

/** 본문 `lots[]` 의 수량 칸 — 안 보내면 라벨 수량 전체다. */
export interface ReceivedQtyEntry {
  receivedQty?: number;
  boxCount?: number;
  qtyPerBox?: number;
}

/** LOT 행의 수량 · 소포장 · 박스. */
export interface LotQtyFacts {
  initial_qty: Prisma.Decimal;
  package_uom_id: bigint | null;
  package_count: number | null;
  qty_per_package: Prisma.Decimal | null;
  box_count: number | null;
  qty_per_box: Prisma.Decimal | null;
}

export interface ReceivedQty {
  qty: Prisma.Decimal;
  /** 받으면서 LOT 에 새로 적을 값 — 라벨과 같으면 `null`(고칠 것 없음). */
  changed: LotQtyFacts | null;
  /** 라벨의 값 — 등록 해제가 이 값으로 되돌린다. */
  label: LotQtyFacts;
}

export function assertBoxPair(entry: ReceivedQtyEntry, at: string, errors: ErrorItem[]): void {
  if ((entry.boxCount === undefined) === (entry.qtyPerBox === undefined)) return;
  errors.push(field(`${at}.${entry.boxCount === undefined ? 'boxCount' : 'qtyPerBox'}`, ERROR_CODE.INVALID, '박스 수와 박스당 수량을 함께 넣으세요.'));
}

/**
 * 받은 수량을 LOT 값으로 바꾼다. 박스를 안 보내면 라벨의 박스당 수량으로 다시 센다(덜 찬 박스도 하나).
 * 소포장으로 나누어떨어지지 않으면 소포장을 비운다 — `ck_lot_package` 가 「수 × 소포장당 = 수량」을 요구하고, 출고 분할은 품목 기본값을 쓴다.
 */
export function receivedQtyOf(entry: ReceivedQtyEntry, label: LotQtyFacts, at: string, errors: ErrorItem[]): ReceivedQty {
  const qty = entry.receivedQty === undefined ? label.initial_qty : new Prisma.Decimal(entry.receivedQty);
  const qtyPerBox = entry.qtyPerBox === undefined ? label.qty_per_box : new Prisma.Decimal(entry.qtyPerBox);
  const boxCount = entry.boxCount ?? (qtyPerBox === null ? null : qty.dividedBy(qtyPerBox).ceil().toNumber());
  if (boxCount !== null && qtyPerBox !== null && qty.greaterThan(qtyPerBox.times(boxCount))) {
    errors.push(field(`${at}.boxCount`, ERROR_CODE.INVALID, '받은 수량이 박스 수 × 박스당 수량보다 많습니다. 박스 수를 확인하세요.'));
  }
  const sameQty = qty.equals(label.initial_qty);
  const sameBox = boxCount === label.box_count && (qtyPerBox === null ? label.qty_per_box === null : label.qty_per_box?.equals(qtyPerBox) === true);
  if (sameQty && sameBox) return { qty, changed: null, label };
  const pack = sameQty ? null : packagingOf(qty, label.qty_per_package);
  const packaging = sameQty
    ? { package_uom_id: label.package_uom_id, package_count: label.package_count, qty_per_package: label.qty_per_package }
    : { package_uom_id: pack === null ? null : label.package_uom_id, package_count: pack?.count ?? null, qty_per_package: pack?.qtyPerPackage ?? null };
  return { qty, changed: { initial_qty: qty, ...packaging, box_count: boxCount, qty_per_box: qtyPerBox }, label };
}

/** 등록 이력(JSON)에 남기는 라벨 값. */
export interface LabelQtySnapshot {
  qty: string;
  packageUomId: string | null;
  packageCount: number | null;
  qtyPerPackage: string | null;
  boxCount: number | null;
  qtyPerBox: string | null;
}

export function labelSnapshot(label: LotQtyFacts): LabelQtySnapshot {
  return {
    qty: label.initial_qty.toString(), packageUomId: label.package_uom_id?.toString() ?? null, packageCount: label.package_count,
    qtyPerPackage: label.qty_per_package?.toString() ?? null, boxCount: label.box_count, qtyPerBox: label.qty_per_box?.toString() ?? null,
  };
}

export function labelFacts(snapshot: LabelQtySnapshot): LotQtyFacts {
  const decimal = (value: string | null): Prisma.Decimal | null => (value === null ? null : new Prisma.Decimal(value));
  return {
    initial_qty: new Prisma.Decimal(snapshot.qty), package_uom_id: snapshot.packageUomId === null ? null : BigInt(snapshot.packageUomId),
    package_count: snapshot.packageCount, qty_per_package: decimal(snapshot.qtyPerPackage),
    box_count: snapshot.boxCount, qty_per_box: decimal(snapshot.qtyPerBox),
  };
}
