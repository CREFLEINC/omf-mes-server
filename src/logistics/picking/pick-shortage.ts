import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, field, one } from '../../common/errors';
import { PICKING_LINE_ISSUED_SQL } from '../../core/material-issue/issued-out';

type Tx = Prisma.TransactionClient;

const ZERO = new Prisma.Decimal(0);
/** 단말 한 화면에 들어가게 이름은 셋까지만 싣는다. */
const MAX_NAMES = 3;

export interface ShortageInput {
  pickingLineId: bigint;
  warehouseId: bigint;
  locationId: bigint;
  lotId: bigint;
  uomId: bigint;
  /** 이번에 더 집으려는 양. */
  delta: Prisma.Decimal;
}

/**
 * 선반 재고가 모자랄 때의 안내(사용자 결정 2026-12-21) — 남은 양과 원인 하나를 알려 작업자가 원인을 바로 찾게 한다.
 * 원인은 다른 피킹 지시가 먼저 집음 → 보류 → 실재고 부족 → 같은 LOT 이 다른 위치에 있음 → 그 밖(전산 재고가 원래 적음) 순서로 하나만 고른다.
 * 문장마다 베트남어 표(`messages-vi/logistics.ts`)에 있다 — 원인 문장은 바깥 문장의 값 자리에 들어가 함께 번역된다.
 */
export async function pickShortage(tx: Tx, input: ShortageInput, path = 'pickedQty'): Promise<ContractException> {
  const [location, lot, uom, stock] = await Promise.all([
    tx.location.findUniqueOrThrow({ where: { location_id: input.locationId }, select: { location_code: true, alias_name: true } }),
    tx.lot.findUniqueOrThrow({ where: { lot_id: input.lotId }, select: { lot_no: true } }),
    tx.uom.findUniqueOrThrow({ where: { uom_id: input.uomId }, select: { uom_code: true } }),
    tx.inventory_balance.aggregate({
      where: { warehouse_id: input.warehouseId, location_id: input.locationId, lot_id: input.lotId, inventory_status_code: { not: 'IN_TRANSIT' } },
      _sum: { on_hand_qty: true, available_qty: true, reserved_qty: true, blocked_qty: true },
    }),
  ]);
  const qty = (value: Prisma.Decimal): string => `${value.toString()}${uom.uom_code}`;
  const place = location.alias_name ?? location.location_code;
  const onHand = stock._sum.on_hand_qty ?? ZERO;

  const cause = await causeOf(tx, input, onHand, stock._sum.reserved_qty ?? ZERO, stock._sum.blocked_qty ?? ZERO, qty);
  const message = onHand.greaterThan(0)
    ? `선반 재고가 모자랍니다. ${place} 위치의 LOT ${lot.lot_no}에서 ${qty(input.delta)}만큼 집으려 했지만 남은 양은 ${qty(stock._sum.available_qty ?? ZERO)}입니다. ${cause}`
    : `${place} 위치에 LOT ${lot.lot_no} 재고가 없습니다. ${cause}`;
  return one(field(path, ERROR_CODE.NEGATIVE_BALANCE, message));
}

/** 원인 문장 하나 — 앞의 것이 있으면 뒤는 보지 않는다. */
async function causeOf(
  tx: Tx, input: ShortageInput, onHand: Prisma.Decimal, held: Prisma.Decimal, missing: Prisma.Decimal, qty: (value: Prisma.Decimal) => string,
): Promise<string> {
  const holders = await otherHolders(tx, input);
  if (holders.length > 0) return `다른 피킹 지시(${holders.join(', ')})가 먼저 집어 갔습니다.`;
  if (held.greaterThan(0)) return `보류가 걸린 양(${qty(held)})은 집을 수 없습니다.`;
  if (missing.greaterThan(0)) return `실재고 부족으로 적힌 양(${qty(missing)})은 집을 수 없습니다.`;
  const elsewhere = await otherPlaces(tx, input);
  if (elsewhere.length > 0) return `이 LOT은 ${elsewhere.join(', ')} 위치에도 있습니다. 그 위치를 확인하세요.`;
  return onHand.greaterThan(0)
    ? '다른 피킹이나 보류로 묶인 양은 없습니다. 실물이 더 있으면 재고 조정을 요청하세요.'
    : '이미 출고했거나 다른 위치로 옮겼는지 확인하세요.';
}

/**
 * 이 LOT·위치에서 집은 채 아직 안 낸 다른 피킹 줄의 출고 요청 번호(없으면 피킹 번호 · 사용자 결정 2027-01-01). 소포장으로 나눠 집었어도 줄 LOT 은 원래 LOT 이라 함께 잡힌다 —
 * 그 소포장만큼 원래 LOT 재고가 줄어 있다.
 */
async function otherHolders(tx: Tx, input: ShortageInput): Promise<string[]> {
  const rows = await tx.$queryRaw<{ request_no: string }[]>`
    SELECT DISTINCT COALESCE(mir.issue_request_no, o.picking_order_no) AS request_no
      FROM logistics.picking_line pl
      JOIN logistics.picking_order o ON o.picking_order_id = pl.picking_order_id
      LEFT JOIN logistics.material_issue_request mir ON o.source_document_type_code = 'MATERIAL_ISSUE_REQUEST' AND mir.material_issue_request_id = o.source_document_id
     WHERE pl.lot_id = ${input.lotId} AND pl.location_id = ${input.locationId}
       AND pl.picking_line_id <> ${input.pickingLineId}
       AND o.status_code = 'REGISTERED'
       AND pl.picked_qty > ${PICKING_LINE_ISSUED_SQL}
     ORDER BY request_no
     LIMIT ${MAX_NAMES}`;
  return rows.map((row) => row.request_no);
}

/** 같은 창고에서 이 LOT 을 집을 수 있는 다른 위치(별칭 먼저). */
async function otherPlaces(tx: Tx, input: ShortageInput): Promise<string[]> {
  const rows = await tx.inventory_balance.findMany({
    where: { warehouse_id: input.warehouseId, lot_id: input.lotId, location_id: { not: input.locationId }, available_qty: { gt: 0 }, inventory_status_code: { not: 'IN_TRANSIT' } },
    select: { location: { select: { location_code: true, alias_name: true } } },
    orderBy: { available_qty: 'desc' },
    take: MAX_NAMES,
  });
  return [...new Set(rows.map((row) => row.location.alias_name ?? row.location.location_code))];
}
