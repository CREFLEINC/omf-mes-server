import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { lotNosTakenInPlant } from '../../core/lot';
import { lockLots } from '../../core/lot/lot-picking-lock';

/**
 * 공장이 다른 창고 사이의 재고 이동 규칙(사용자 결정 2026-12-24). 같은 LOT · 같은 라벨로 넘기고 도착 때 LOT 의 소속 공장을 바꾸므로
 * LOT 은 통째로만 간다. ERP 수불유형이 「양품 → 양품」(T21)뿐이라 정상 재고만 넘긴다.
 * 같은 공장 안의 이동에는 아무것도 걸지 않는다.
 */
type Tx = Prisma.TransactionClient;

const IN_PROCESS_WAREHOUSE = 'IN_PROCESS';
const LOT_NORMAL = 'NORMAL';
const GOOD_QUALITY = 'NORMAL';
const AVAILABLE = 'AVAILABLE';
/** 입하 LOT 의 최종 마감(입고 마감) — 구매입고 송신까지 끝났다. */
const INBOUND_LOT_FINALIZED = 'FINALIZED';

interface EndWarehouse {
  plant_id: bigint;
  is_defect: boolean;
  warehouse_type_code: string;
}

export interface TransferPlants {
  fromPlantId: bigint;
  toPlantId: bigint;
  interPlant: boolean;
}

/** 두 창고의 공장. 없는 창고는 호출자가 먼저 거른다 — 여기서는 「같은 공장」으로 답한다. */
export async function transferPlants(db: Pick<Tx, 'warehouse'>, fromWarehouseId: bigint, toWarehouseId: bigint): Promise<TransferPlants & { from?: EndWarehouse; to?: EndWarehouse }> {
  const rows = await db.warehouse.findMany({
    where: { warehouse_id: { in: [fromWarehouseId, toWarehouseId] } },
    select: { warehouse_id: true, plant_id: true, is_defect: true, warehouse_type_code: true },
  });
  const from = rows.find((row) => row.warehouse_id === fromWarehouseId);
  const to = rows.find((row) => row.warehouse_id === toWarehouseId);
  const fromPlantId = from?.plant_id ?? 0n;
  const toPlantId = to?.plant_id ?? fromPlantId;
  return { fromPlantId, toPlantId, interPlant: from !== undefined && to !== undefined && fromPlantId !== toPlantId, from, to };
}

export interface InterPlantIssueLine {
  lotId: bigint;
  qty: Prisma.Decimal;
  fromLocationId: bigint;
}

/**
 * 반출 규칙. 공장간 이동이면 `true`.
 * ⛔ 재고를 옮기기 «전»에 부른다 — 통째인지는 그 LOT 의 잔액 전부(이동 중 포함)를 보고 판정한다.
 */
export async function assertInterPlantIssue(tx: Tx, input: { fromWarehouseId: bigint; toWarehouseId: bigint; lines: readonly InterPlantIssueLine[] }): Promise<boolean> {
  const ends = await transferPlants(tx, input.fromWarehouseId, input.toWarehouseId);
  if (!ends.interPlant) return false;

  const errors: ErrorItem[] = [];
  const excluded = (warehouse: EndWarehouse | undefined) => warehouse?.is_defect === true || warehouse?.warehouse_type_code === IN_PROCESS_WAREHOUSE;
  if (excluded(ends.from)) errors.push(field('fromWarehouseId', ERROR_CODE.INVALID, '불량창고·재공창고의 재고는 다른 공장으로 보낼 수 없습니다.'));
  if (excluded(ends.to)) errors.push(field('toWarehouseId', ERROR_CODE.INVALID, '다른 공장의 불량창고·재공창고로는 보낼 수 없습니다.'));
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

  const lotIds = input.lines.map((line) => line.lotId);
  const lots = new Map((await lockLots(tx, lotIds)).map((lot) => [lot.lot_id, lot]));
  const [holds, unfinalized, balances, taken] = await Promise.all([
    tx.lot_hold.findMany({ where: { lot_id: { in: lotIds }, released_at: null }, select: { lot_id: true } }),
    // 보낸 공장의 입고 마감 · 구매입고가 끝난 자재만 넘긴다(사용자 결정 2026-12-25) — 받는 공장의 검사가 보낸 공장의 마감을 막지 않게.
    // 입하를 거치지 않은 LOT(직접 등록 · 생산품)은 입하 LOT 이 없어 걸리지 않는다.
    tx.lot.findMany({
      where: { lot_id: { in: lotIds }, inbound_lot: { status_code: { not: INBOUND_LOT_FINALIZED } } }, select: { lot_id: true },
    }),
    tx.inventory_balance.findMany({
      where: { lot_id: { in: lotIds }, on_hand_qty: { gt: 0 } },
      select: {
        lot_id: true, warehouse_id: true, location_id: true, quality_status_code: true, inventory_status_code: true,
        on_hand_qty: true, reserved_qty: true, picked_qty: true, blocked_qty: true,
      },
    }),
    lotNosTakenInPlant(tx, lotIds, ends.toPlantId),
  ]);
  const held = new Set(holds.map((hold) => hold.lot_id));
  const open = new Set(unfinalized.map((lot) => lot.lot_id));
  const seen = new Set<bigint>();
  for (const [index, line] of input.lines.entries()) {
    const at = (name: string) => `lines[${index}].${name}`;
    const lot = lots.get(line.lotId);
    if (lot === undefined) continue; // 없는 LOT 은 앞선 검사가 400 으로 막았다.
    if (seen.has(line.lotId)) {
      errors.push(field(at('lotId'), ERROR_CODE.INVALID, '같은 LOT 을 두 줄에 실었습니다. 다른 공장으로는 LOT 을 통째로 한 줄에 보냅니다.'));
      continue;
    }
    seen.add(line.lotId);
    if (held.has(line.lotId)) {
      errors.push(field(at('lotId'), ERROR_CODE.STATE_LOCKED, '보류된 LOT 은 다른 공장으로 보낼 수 없습니다.'));
      continue;
    }
    if (lot.status_code !== LOT_NORMAL) {
      errors.push(field(at('lotId'), ERROR_CODE.STATE_LOCKED, '정상 LOT 만 다른 공장으로 보낼 수 있습니다.'));
      continue;
    }
    if (open.has(line.lotId)) {
      errors.push(field(at('lotId'), ERROR_CODE.STATE_LOCKED, '입고 마감이 끝나지 않은 자재는 다른 공장으로 보낼 수 없습니다. 먼저 입고 마감하세요.'));
      continue;
    }
    if (taken.has(line.lotId)) {
      errors.push(field(at('lotId'), ERROR_CODE.UNIQUE_VIOLATION, '받는 공장에 같은 번호의 LOT 이 있습니다.'));
      continue;
    }
    const rows = balances.filter((row) => row.lot_id === line.lotId);
    const here = rows.filter((row) => row.warehouse_id === input.fromWarehouseId && row.location_id === line.fromLocationId);
    // 이 자리에 재고가 없거나 모자란 것은 전기가 「재고 없음」으로 답한다.
    if (here.length === 0) continue;
    const whole = rows.length === 1 && here.length === 1 && here[0].on_hand_qty.equals(line.qty);
    const free = here[0].quality_status_code === GOOD_QUALITY && here[0].inventory_status_code === AVAILABLE
      && here[0].reserved_qty.isZero() && here[0].picked_qty.isZero() && here[0].blocked_qty.isZero();
    if (!whole) {
      errors.push(field(at('requestedQty'), ERROR_CODE.INVALID, '다른 공장으로는 LOT 을 통째로 보냅니다. 일부만 보내려면 먼저 LOT 을 나누세요.'));
    } else if (!free) {
      errors.push(field(at('lotId'), ERROR_CODE.STATE_LOCKED, '집었거나 묶여 있는 재고는 다른 공장으로 보낼 수 없습니다.'));
    }
  }
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
  return true;
}

/** 도착 규칙 — 줄마다 전부 받거나 받지 않는다. LOT 의 소속 공장이 통째로 바뀌기 때문이다. */
export function assertInterPlantArrive(lines: readonly { receivedQty: number; shippedQty: Prisma.Decimal }[]): void {
  const errors = lines.flatMap((line, index) =>
    line.receivedQty === 0 || line.shippedQty.equals(line.receivedQty)
      ? []
      : [field(`lines[${index}].receivedQty`, ERROR_CODE.INVALID, '다른 공장에서 온 LOT 은 전부 받거나 받지 않습니다.')]);
  if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
}
