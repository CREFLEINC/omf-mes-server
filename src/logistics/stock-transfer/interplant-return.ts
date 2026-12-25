import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem, field } from '../../common/errors';
import { lotNosTakenInPlant } from '../../core/lot';
import { lockLots } from '../../core/lot/lot-picking-lock';
import { transferPlants } from './interplant-transfer';

type Tx = Prisma.TransactionClient;

export const INTERPLANT_RETURN = 'INTERPLANT_RETURN';
const RETURN = 'RETURN';
const TRANSFER_ARRIVAL = 'TRANSFER_ARRIVAL';

export interface InterPlantReturnIssue {
  transferTypeCode: string;
  returnDecisionId?: number | null;
  fromWarehouseId: bigint;
  toWarehouseId: bigint;
  lines: readonly { lotId: bigint; qty: Prisma.Decimal; fromLocationId: bigint }[];
}

/**
 * 공장간 반송의 반출 규칙(사용자 결정 2026-12-25). 다른 공장에서 넘어와 도착 검사에서 불합격한 자재를 「반품」 처분으로
 * 보낸 공장의 불량창고에 돌려보낸다. 돌려주는 것은 그 반품 처분 — 반송이 아니면 `null` 이다.
 * - 그 처분의 부적합에 담긴 LOT 만, 통째로, 한 번만 보낸다. 도착 때 LOT 의 소속 공장이 통째로 돌아가기 때문이다.
 * - 보류 · 불량 LOT 이어도 보낸다 — 보통의 공장간 이동(`assertInterPlantIssue`)이 막는 것이 반송의 대상이다.
 * - 출발 창고는 따로 보지 않는다 — 그 LOT 의 재고가 있는 자리여야 전기가 되고, 한 번 반송한 LOT 은 다시 못 보낸다.
 * ⛔ 재고를 옮기기 «전»에 부른다 — 통째인지는 그 LOT 의 잔액 전부를 보고 판정한다.
 */
export async function assertInterPlantReturnIssue(tx: Tx, input: InterPlantReturnIssue): Promise<bigint | null> {
  const given = input.returnDecisionId ?? null;
  if (input.transferTypeCode !== INTERPLANT_RETURN) {
    if (given !== null) throw refuse([field('returnDecisionId', ERROR_CODE.INVALID, '반송이 아닌 이동에는 반품 처분을 싣지 않습니다.')]);
    return null;
  }
  if (given === null) throw refuse([field('returnDecisionId', ERROR_CODE.REQUIRED, '반송할 반품 처분을 고르세요.')]);

  const decisionId = BigInt(given);
  // ⭐ 판정 행을 먼저 잠근다 — 같은 LOT 을 실은 두 반송이 「아직 반송 안 함」을 함께 읽지 않게.
  await tx.$queryRaw`SELECT 1 FROM quality.disposition_decision WHERE disposition_decision_id = ${decisionId} FOR UPDATE`;
  const decision = await tx.disposition_decision.findUnique({
    where: { disposition_decision_id: decisionId },
    select: {
      disposition_type_code: true,
      nonconformance: {
        select: {
          nonconformance_lot: { select: { lot_id: true } },
          inspection_request: {
            select: {
              target_type_code: true,
              stock_transfer: {
                select: {
                  warehouse_stock_transfer_from_warehouse_idTowarehouse: { select: { plant_id: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  const arrival = decision?.nonconformance.inspection_request;
  const came = arrival?.target_type_code === TRANSFER_ARRIVAL ? arrival.stock_transfer : null;
  if (decision?.disposition_type_code !== RETURN || came == null) {
    throw refuse([field('returnDecisionId', ERROR_CODE.INVALID, '공장간 이동 도착 검사의 반품 처분이 아닙니다.')]);
  }
  const sentFromPlantId = came.warehouse_stock_transfer_from_warehouse_idTowarehouse.plant_id;

  const ends = await transferPlants(tx, input.fromWarehouseId, input.toWarehouseId);
  const errors: ErrorItem[] = [];
  if (ends.to?.plant_id !== sentFromPlantId || !ends.to.is_defect) {
    errors.push(field('toWarehouseId', ERROR_CODE.INVALID, '반송은 보낸 공장의 불량창고로만 보냅니다.'));
  }
  if (errors.length > 0) throw refuse(errors);

  const lotIds = input.lines.map((line) => line.lotId);
  await lockLots(tx, lotIds);
  const [returned, balances, taken] = await Promise.all([
    tx.stock_transfer_line.findMany({ where: { lot_id: { in: lotIds }, stock_transfer: { return_decision_id: decisionId } }, select: { lot_id: true } }),
    tx.inventory_balance.findMany({
      where: { lot_id: { in: lotIds }, on_hand_qty: { gt: 0 } },
      select: { lot_id: true, warehouse_id: true, location_id: true, on_hand_qty: true, reserved_qty: true, picked_qty: true, blocked_qty: true },
    }),
    lotNosTakenInPlant(tx, lotIds, sentFromPlantId),
  ]);
  const own = new Set(decision.nonconformance.nonconformance_lot.map((row) => row.lot_id));
  const gone = new Set(returned.map((row) => row.lot_id));
  const seen = new Set<bigint>();
  for (const [index, line] of input.lines.entries()) {
    const at = (name: string) => `lines[${index}].${name}`;
    if (!own.has(line.lotId)) {
      errors.push(field(at('lotId'), ERROR_CODE.INVALID, '이 반품 처분의 LOT 이 아닙니다.'));
    } else if (seen.has(line.lotId)) {
      errors.push(field(at('lotId'), ERROR_CODE.INVALID, '같은 LOT 을 두 줄에 실었습니다. 다른 공장으로는 LOT 을 통째로 한 줄에 보냅니다.'));
    } else if (gone.has(line.lotId)) {
      errors.push(field(at('lotId'), ERROR_CODE.STATE_LOCKED, '이미 반송한 LOT 입니다.'));
    } else if (taken.has(line.lotId)) {
      errors.push(field(at('lotId'), ERROR_CODE.UNIQUE_VIOLATION, '받는 공장에 같은 번호의 LOT 이 있습니다.'));
    } else {
      const rows = balances.filter((row) => row.lot_id === line.lotId);
      const here = rows.filter((row) => row.warehouse_id === input.fromWarehouseId && row.location_id === line.fromLocationId);
      // 이 자리에 재고가 없거나 모자란 것은 전기가 「재고 없음」으로 답한다.
      if (here.length > 0) {
        if (rows.length !== 1 || !here[0].on_hand_qty.equals(line.qty)) {
          errors.push(field(at('requestedQty'), ERROR_CODE.INVALID, '다른 공장으로는 LOT 을 통째로 보냅니다. 일부만 보내려면 먼저 LOT 을 나누세요.'));
        } else if (!here[0].reserved_qty.isZero() || !here[0].picked_qty.isZero() || !here[0].blocked_qty.isZero()) {
          errors.push(field(at('lotId'), ERROR_CODE.STATE_LOCKED, '집었거나 묶여 있는 재고는 다른 공장으로 보낼 수 없습니다.'));
        }
      }
    }
    seen.add(line.lotId);
  }
  if (errors.length > 0) throw refuse(errors);
  return decisionId;
}

const refuse = (errors: ErrorItem[]): ContractException => new ContractException(HttpStatus.BAD_REQUEST, errors);
