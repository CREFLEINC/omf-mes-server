import { HttpStatus, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { packageMatches, type MaterialPackageInput } from './lot-registry-batch';
import { PREISSUED_LIFECYCLE, nextMaterialLotNos, type Tx } from './lot-registry.service';
import { lockMaterialLotPlanWithin } from './material-lot-po-plan';
import { MATERIAL_LOT_BATCH_SOURCE } from './lot-source';

/**
 * 출력 전 자재 관리 LOT 수정(피처 014 R-7 · FR-016·017) — 같은 LOT 의 수량·패키징을 고친다. 수량이 바뀌면 번호의 수량 자리가 바뀌므로
 * 새 접두사(품목·수량·날짜·공급사)의 다음 일련을 받는다. 대기 LOT 은 재고·원장이 없어 번호를 바꿔도 남는 기록이 없다.
 * `lot_id`·몫 기록은 그대로라 몫 계산이 따라간다(줄이면 빈 몫을 다음 조회가 다시 만들고, 늘리면 만들 양이 줄어든다).
 * ⭐ 행 잠금보다 먼저 (공장·공급사·품목) 자물쇠를 잡는다(T048 · SC-002) — 미출력 조회(자동 생성)와 같은 자물쇠라, 수량을 늘린 수정과
 * 같은 조합의 생성이 겹쳐도 한쪽이 끝난 뒤 다른 쪽이 그 결과를 보고 몫을 센다. 자물쇠 → 행 잠금 차례는 생성 쪽과 같다.
 * 번호 충돌(`uq_lot`) 재시도는 호출자 몫이다.
 */

export const ALREADY_PRINTED = 'ALREADY_PRINTED';
const MATERIAL_LOT_LABEL = 'MATERIAL_LOT_LABEL';

export interface MaterialLotRevision {
  qty: number;
  package: MaterialPackageInput | null;
  /** 둘 다 없으면 LOT 의 박스당 수량으로 다시 센다. */
  boxCount?: number;
  qtyPerBox?: number;
  /** 새 번호의 날짜 자리 — 수량이 바뀔 때만 쓴다. */
  businessDate: string;
}

export interface MaterialLotRevised {
  lotId: bigint;
  oldLotNo: string;
  lotNo: string;
  renumbered: boolean;
  box: LotBox;
}

export interface LotBox {
  box_count: number | null;
  qty_per_box: Prisma.Decimal | null;
}

/** 수량이 바뀐 LOT 의 박스 수 — 덜 찬 박스도 하나로 센다. 박스당 수량을 모르면 비운다. */
export function boxOf(qty: Prisma.Decimal, qtyPerBox: Prisma.Decimal | null): LotBox {
  return { box_count: qtyPerBox === null ? null : qty.dividedBy(qtyPerBox).ceil().toNumber(), qty_per_box: qtyPerBox };
}

interface LockedLot {
  lot_id: bigint;
  lot_no: string;
  plant_id: bigint;
  item_id: bigint;
  lot_type_code: string;
  lifecycle_status_code: string | null;
  source_type_code: string;
  source_id: bigint;
  initial_qty: Prisma.Decimal;
  package_uom_id: bigint | null;
  qty_per_package: Prisma.Decimal | null;
  qty_per_box: Prisma.Decimal | null;
}

/** 잠근 「입하 전 대기 · 미출력」 자재 관리 LOT 과 그 묶음의 공급사. */
export type UnprintedMaterialLot = LockedLot & { supplierId: bigint };

/**
 * (공장·공급사·품목) 자물쇠 → LOT 행 잠금 → 「입하 전 대기 · 미출력」 검사. 출력 전 수정과 나누기가 같이 쓴다 — `verb` 는 오류 문장의 동사다.
 */
export async function lockUnprintedMaterialLotWithin(tx: Tx, lotId: bigint, verb: '고칠' | '나눌'): Promise<UnprintedMaterialLot> {
  const supplierId = await lockPlanOfLotWithin(tx, lotId);
  const [lot] = await tx.$queryRaw<LockedLot[]>`
    SELECT lot_id, lot_no, plant_id, item_id, lot_type_code, lifecycle_status_code, source_type_code, source_id, initial_qty,
           package_uom_id, qty_per_package, qty_per_box
      FROM trace.lot WHERE lot_id = ${lotId} FOR UPDATE`;
  if (lot === undefined) throw new NotFoundException('없는 LOT 입니다.');
  if (lot.lot_type_code !== 'MATERIAL' || lot.lifecycle_status_code !== PREISSUED_LIFECYCLE
    || lot.source_type_code !== MATERIAL_LOT_BATCH_SOURCE || supplierId === null) {
    throw conflict(ERROR_CODE.STATE_LOCKED, `입하 전 대기 자재 관리 LOT 만 ${verb} 수 있습니다.`);
  }
  const printed = await tx.document_issue_log.count({ where: { lot_id: lotId, document_type_code: MATERIAL_LOT_LABEL } });
  if (printed > 0) throw conflict(ALREADY_PRINTED, verb === '고칠' ? '이미 출력한 LOT 은 수량·패키징을 고칠 수 없습니다.' : '이미 출력한 LOT 은 나눌 수 없습니다.');
  return { ...lot, supplierId };
}

export async function reviseMaterialLotWithin(tx: Tx, lotId: bigint, revision: MaterialLotRevision): Promise<MaterialLotRevised> {
  assertRevisionShape(revision);
  const lot = await lockUnprintedMaterialLotWithin(tx, lotId, '고칠');
  const pack = revision.package;
  if (pack !== null && await tx.uom.findUnique({ where: { uom_id: pack.uomId }, select: { uom_id: true } }) === null) {
    throw new ContractException(HttpStatus.BAD_REQUEST, [field('package.uomId', ERROR_CODE.INVALID, '없는 단위입니다.')]);
  }

  const renumbered = !lot.initial_qty.equals(new Prisma.Decimal(revision.qty));
  let lotNo = lot.lot_no;
  if (renumbered) {
    [lotNo] = await nextMaterialLotNos(tx, {
      plantId: Number(lot.plant_id), itemId: Number(lot.item_id), receivedQty: revision.qty,
      supplierId: Number(lot.supplierId), businessDate: revision.businessDate,
    }, 1, 'qty');
  }
  const box = revision.boxCount === undefined || revision.qtyPerBox === undefined
    ? boxOf(new Prisma.Decimal(revision.qty), lot.qty_per_box)
    : { box_count: revision.boxCount, qty_per_box: new Prisma.Decimal(revision.qtyPerBox) };
  await tx.lot.update({
    where: { lot_id: lotId },
    data: {
      lot_no: lotNo,
      initial_qty: revision.qty,
      package_uom_id: pack === null ? null : pack.uomId,
      package_count: pack === null ? null : pack.count,
      qty_per_package: pack === null ? null : pack.qtyPerPackage,
      ...box,
      updated_at: new Date(),
      version_no: { increment: 1 },
    },
  });
  return { lotId, oldLotNo: lot.lot_no, lotNo, renumbered, box };
}

/**
 * 묶음에서 나온 자재 LOT 이면 그 (공장·공급사·품목) 자물쇠를 잡고 공급사를 돌려준다. 공장·품목·묶음은 LOT 이 생긴 뒤 바뀌지 않으므로
 * 행 잠금 전에 읽어도 된다. 묶음 LOT 이 아니면 잡지 않는다 — 뒤의 상태 검사가 409 로 막는다.
 */
async function lockPlanOfLotWithin(tx: Tx, lotId: bigint): Promise<bigint | null> {
  const lot = await tx.lot.findUnique({
    where: { lot_id: lotId }, select: { plant_id: true, item_id: true, lot_type_code: true, source_type_code: true, source_id: true },
  });
  if (lot === null || lot.lot_type_code !== 'MATERIAL' || lot.source_type_code !== MATERIAL_LOT_BATCH_SOURCE) return null;
  const batch = await tx.material_lot_batch.findUnique({
    where: { material_lot_batch_id: lot.source_id }, select: { supplier_id: true },
  });
  if (batch === null) return null;
  await lockMaterialLotPlanWithin(tx, { plantId: Number(lot.plant_id), supplierId: Number(batch.supplier_id), itemId: Number(lot.item_id) });
  return batch.supplier_id;
}

function assertRevisionShape(revision: MaterialLotRevision): void {
  const errors: ErrorItem[] = [];
  if (!(revision.qty > 0)) errors.push(field('qty', ERROR_CODE.RANGE, '수량은 0 보다 커야 합니다.'));
  const pack = revision.package;
  if (pack !== null) {
    if (!Number.isInteger(pack.count) || pack.count < 1) errors.push(field('package.count', ERROR_CODE.RANGE, '패키징 수는 1 이상입니다.'));
    if (!(pack.qtyPerPackage > 0)) errors.push(field('package.qtyPerPackage', ERROR_CODE.RANGE, '패키징당 수량은 0 보다 커야 합니다.'));
    if (errors.length === 0 && !packageMatches(revision.qty, pack)) {
      errors.push(field('package', ERROR_CODE.INVALID, '수량이 「패키징 수 × 패키징당 수량」과 같아야 합니다.'));
    }
  }
  const { boxCount, qtyPerBox } = revision;
  if ((boxCount === undefined) !== (qtyPerBox === undefined)) {
    errors.push(field(boxCount === undefined ? 'boxCount' : 'qtyPerBox', ERROR_CODE.INVALID, '박스 수와 박스당 수량을 함께 넣으세요.'));
  } else if (boxCount !== undefined && qtyPerBox !== undefined && new Prisma.Decimal(qtyPerBox).times(boxCount).lessThan(revision.qty)) {
    errors.push(field('boxCount', ERROR_CODE.INVALID, '수량이 박스 수 × 박스당 수량보다 많습니다. 박스 수를 확인하세요.'));
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}

function conflict(code: string, message: string): ContractException {
  return new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code, message }]);
}
