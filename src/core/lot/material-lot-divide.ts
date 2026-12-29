import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import {
  issueMaterialLotBatchWithin, MATERIAL_LOT_COUNT_MAX, type MaterialLotBatchActor, type MaterialLotCreationMode, type MaterialPackageInput,
} from './lot-registry-batch';
import { nextMaterialLotNos, type Tx } from './lot-registry.service';
import { packagingOf } from './material-lot-po-plan';
import { boxOf, lockUnprintedMaterialLotWithin } from './material-lot-revise';

/**
 * 대기 자재 관리 LOT 나누기(사용자 2026-12-02) — 품목 LOT 기본값이 없어 P/O 라인 전체로 만든 LOT 하나를, 사람이 넣은 포장 단위
 * (LOT 하나의 수량)로 나눈다. 원래 LOT 이 첫 조각이 되고(`lot_id` 그대로 · 번호는 새 수량 접두사의 다음 일련) 나머지 조각은 새 LOT 이다.
 * ⭐ 조각 합 = 원래 수량이라 몫 계산이 바뀌지 않는다 — 새 조각도 원래 LOT 의 P/O 라인 몫 기록·공급사 LOT 번호·만든 방식을 물려받는다.
 * 패키징이 있던 LOT 은 조각마다 같은 봉지 크기로 다시 센다(`packagingOf`). 넣은 포장 단위는 품목 기준정보에 저장하지 않는다.
 * 자물쇠·행 잠금·상태 검사는 출력 전 수정과 같고, 번호 충돌(`uq_lot`) 재시도는 호출자 몫이다.
 */
export interface MaterialLotDivision {
  /** 포장 단위 — 조각 하나의 수량(품목 기본 단위). */
  lotQty: number;
  businessDate: string;
}

export interface MaterialLotDivided {
  /** 원래 LOT 이 맨 앞, 그 뒤가 새 조각이다(포장 단위 조각 → 나머지 조각). */
  lotIds: bigint[];
  oldLotNo: string;
  oldQty: Prisma.Decimal;
}

const QTY_SCALE = 6;
const SUPPLIER_LOT_IDENTIFIER = 'SUPPLIER_LOT';

export async function divideMaterialLotWithin(
  tx: Tx, lotId: bigint, division: MaterialLotDivision, actor: MaterialLotBatchActor,
): Promise<MaterialLotDivided> {
  if (!(division.lotQty > 0)) throw range('포장 단위는 0 보다 커야 합니다.');
  const unit = new Prisma.Decimal(division.lotQty);
  if (unit.decimalPlaces() > QTY_SCALE) throw range(`포장 단위는 소수 ${String(QTY_SCALE)}자리까지입니다.`);
  const lot = await lockUnprintedMaterialLotWithin(tx, lotId, '나눌');
  if (!unit.lessThan(lot.initial_qty)) throw range('포장 단위는 LOT 수량보다 작아야 합니다.');
  const full = lot.initial_qty.dividedToIntegerBy(unit).toNumber();
  const rest = lot.initial_qty.minus(unit.times(full));
  if (full + (rest.greaterThan(0) ? 1 : 0) > MATERIAL_LOT_COUNT_MAX) throw range(`한 번에 ${String(MATERIAL_LOT_COUNT_MAX)}개까지 나눌 수 있습니다.`);

  const [batch, plan, supplierLot] = await Promise.all([
    tx.material_lot_batch.findUniqueOrThrow({ where: { material_lot_batch_id: lot.source_id }, select: { creation_mode_code: true } }),
    tx.material_lot_po_plan.findUnique({ where: { lot_id: lotId }, select: { purchase_order_line_id: true } }),
    tx.lot_external_identifier.findFirst({
      where: { lot_id: lotId, identifier_type_code: SUPPLIER_LOT_IDENTIFIER }, select: { external_identifier: true },
    }),
  ]);
  const combo = { plantId: Number(lot.plant_id), itemId: Number(lot.item_id), supplierId: Number(lot.supplierId), businessDate: division.businessDate };
  const packOf = (qty: Prisma.Decimal): MaterialPackageInput | null => {
    const pack = lot.package_uom_id === null ? null : packagingOf(qty, lot.qty_per_package);
    return pack === null ? null : { uomId: Number(lot.package_uom_id), count: pack.count, qtyPerPackage: pack.qtyPerPackage.toNumber() };
  };

  // 원래 LOT 을 먼저 고친다 — 새 조각이 이 번호의 다음 일련을 받는다.
  const [lotNo] = await nextMaterialLotNos(tx, { ...combo, receivedQty: division.lotQty }, 1, 'lotQty');
  const pack = packOf(unit);
  await tx.lot.update({
    where: { lot_id: lotId },
    data: {
      lot_no: lotNo, initial_qty: unit,
      package_uom_id: pack?.uomId ?? null, package_count: pack?.count ?? null, qty_per_package: pack?.qtyPerPackage ?? null,
      ...boxOf(unit, lot.qty_per_box),
      updated_at: new Date(), version_no: { increment: 1 },
    },
  });
  const lotIds = [lotId];
  for (const [qty, count] of [[unit, full - 1], [rest, rest.greaterThan(0) ? 1 : 0]] as const) {
    if (count === 0) continue;
    const created = await issueMaterialLotBatchWithin(tx, {
      plantId: combo.plantId, supplierId: combo.supplierId, itemId: combo.itemId, lotQty: qty.toNumber(), package: packOf(qty),
      supplierLotNo: supplierLot?.external_identifier ?? null, lotCount: count, businessDate: division.businessDate,
    }, actor, batch.creation_mode_code as MaterialLotCreationMode);
    if (lot.qty_per_box !== null) await tx.lot.updateMany({ where: { lot_id: { in: created.lotIds } }, data: boxOf(qty, lot.qty_per_box) });
    if (plan !== null) {
      await tx.material_lot_po_plan.createMany({
        data: created.lotIds.map((id) => ({ lot_id: id, purchase_order_line_id: plan.purchase_order_line_id })),
      });
    }
    lotIds.push(...created.lotIds);
  }
  return { lotIds, oldLotNo: lot.lot_no, oldQty: lot.initial_qty };
}

function range(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [field('lotQty', ERROR_CODE.RANGE, message)]);
}
