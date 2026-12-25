import { Prisma } from '@prisma/client';

import { localDate } from '../../planning/production-plan/plan-window';
import { PRODUCTION_LOT_TYPE } from '../lot/lot-type';
import { findInspectionPlanVersion, planDefaultSkip } from './inspection-plan-version';

const OQC = 'OQC';
const LOT_TARGET = 'LOT';

/** 서버가 LOT 완료 때 세울 OQC 의뢰의 재료 — 트랜잭션 «밖»에서 읽는다(채번이 밖이라 번호가 필요한지 먼저 안다). */
export interface LotOqcAutoRequest {
  lotId: bigint;
  itemId: bigint;
  uomId: bigint;
  planVersionId: bigint;
}

/**
 * 공장별 품목 OQC 자동 의뢰(사용자 결정 2026-12-21) — 이 생산 LOT 이 완료될 때 OQC 의뢰를 세워야 하면 그 재료, 아니면 `null`.
 * 세우는 때: 그 공장의 그 품목이 켜져 있고(`quality.item_oqc_setting`), 그날 유효한 품목 전용 OQC 기준이 하나로 정해지고 「기본 생략」이 아닐 때.
 * 기준이 없거나 여럿이면 세우지 않는다 — 판정할 수 없는 의뢰가 목록에 걸려 있지 않게 한다.
 */
export async function lotOqcAutoRequest(tx: Prisma.TransactionClient, lotId: number, at: Date): Promise<LotOqcAutoRequest | null> {
  const lot = await tx.lot.findUnique({
    where: { lot_id: lotId },
    select: { lot_id: true, lot_type_code: true, item_id: true, uom_id: true, plant_id: true, plant: { select: { timezone_code: true } } },
  });
  if (lot === null || lot.lot_type_code !== PRODUCTION_LOT_TYPE) return null;
  const setting = await tx.item_oqc_setting.findUnique({
    where: { plant_id_item_id: { plant_id: lot.plant_id, item_id: lot.item_id } },
    select: { enabled: true },
  });
  if (setting?.enabled !== true) return null;
  const planVersionId = await findInspectionPlanVersion(tx, OQC, Number(lot.item_id), localDate(at, lot.plant.timezone_code));
  if (planVersionId === null || await planDefaultSkip(tx, planVersionId)) return null;
  return { lotId: lot.lot_id, itemId: lot.item_id, uomId: lot.uom_id, planVersionId };
}

/**
 * 의뢰를 세운다 — LOT 마다 살아 있는 OQC 의뢰는 하나라(`uq_oqc_inspection_request_lot`) 이미 있으면(POP 에서 먼저 판정했거나 다시 완료) 세우지 않는다.
 * 판정 저장(`LotOqcWriteService`)은 이 의뢰를 그대로 이어 쓴다.
 */
export async function openLotOqcRequestWithin(
  tx: Prisma.TransactionClient,
  made: LotOqcAutoRequest,
  requestNo: string,
  qty: Prisma.Decimal,
  now: Date,
): Promise<void> {
  const found = await tx.inspection_request.findFirst({
    where: { inspection_type_code: OQC, target_type_code: LOT_TARGET, lot_id: made.lotId, status_code: { not: 'CANCELLED' } },
    select: { inspection_request_id: true },
  });
  if (found !== null) return;
  await tx.inspection_request.create({
    data: {
      inspection_request_no: requestNo, inspection_type_code: OQC, target_type_code: LOT_TARGET, target_id: made.lotId, lot_id: made.lotId,
      item_id: made.itemId, uom_id: made.uomId, inspection_plan_version_id: made.planVersionId, target_qty: qty,
      status_code: 'REQUESTED', requested_at: now,
    },
  });
}

/**
 * LOT 완료가 풀리면 아직 검사하지 않은 LOT 의뢰를 거둔다 — 완료 전 LOT 은 검사할 물건이 아니다. 다시 완료하면 새 의뢰가 선다.
 * 취소하지 않은 결과가 하나라도 있는 의뢰는 두고 다음 판정이 이어 쓴다. LOT 을 잠근 트랜잭션 안에서 부른다 — 판정 저장도 LOT 을 먼저 잠근다.
 */
export async function cancelUnjudgedLotOqcRequests(tx: Prisma.TransactionClient, lotIds: readonly bigint[], appUserId: number | undefined): Promise<void> {
  if (lotIds.length === 0) return;
  await tx.inspection_request.updateMany({
    where: {
      inspection_type_code: OQC, target_type_code: LOT_TARGET, lot_id: { in: [...lotIds] }, status_code: 'REQUESTED',
      inspection_result: { none: { status_code: { not: 'CANCELLED' } } },
    },
    data: { status_code: 'CANCELLED', updated_at: new Date(), updated_by: appUserId ?? null, version_no: { increment: 1 } },
  });
}
