import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { lotOqcJudgments } from '../../quality/inspection/lot-oqc-judgment';

const REWORK_WAREHOUSE = 'REWORK';
const DEFECTIVE = 'DEFECTIVE';

/**
 * 마지막 생산 창고 OQC 가 불합격·보류인 LOT 은 불량창고와 재작업창고로만 옮긴다(사용자 결정 2026-12-16 · 재작업창고는 불합격
 * omf-all-around#523, 보류 #528 · 사용자 결정 2026-12-23). 검사하지 않은 LOT 은 막지 않는다 — 출하 때 검사한다.
 * ⭐ LOT 상태가 아니라 판정을 본다 — 「정상」으로 처분돼 상태가 정상이어도 OQC 를 다시 합격해야 한다.
 */
export async function assertLotOqcPassedWithin(tx: Prisma.TransactionClient, toWarehouseId: bigint, lotIds: bigint[]): Promise<void> {
  if (await takesDefects(tx, toWarehouseId)) return;
  // OQC 판정 저장도 LOT 을 먼저 잠근다 — 같은 순간의 불합격과 이동이 둘 다 통과하지 않게 잠근 뒤에 읽는다.
  const lots = await tx.$queryRaw<{ lot_id: bigint; lot_no: string }[]>`
    SELECT lot_id, lot_no FROM trace.lot WHERE lot_id = ANY(${lotIds}::bigint[]) ORDER BY lot_id FOR UPDATE`;
  const judgments = await lotOqcJudgments(tx, lotIds);
  const refused = lots.filter((lot) => (judgments.get(lot.lot_id)?.judgmentCode ?? 'ACCEPTED') !== 'ACCEPTED');
  if (refused.length === 0) return;
  const lotNos = refused.map((lot) => lot.lot_no).join(', ');
  throw new ConflictException('user', `생산 창고 OQC 불합격·보류 LOT 은 불량창고·재작업창고로만 옮길 수 있습니다. (${lotNos})`, {
    code: 'LOT_OQC_NOT_PASSED',
  });
}

/**
 * 불량 LOT 은 불량창고와 재작업창고로만 옮긴다(사용자 결정 2026-12-26). 생산 창고 OQC 가 뺀 불량 LOT 은 자기 판정이 없고 잔액 품질도
 * 정상이라 위의 판정 관문과 잔액 관문(`assertDefectiveStockStaysWithin`)을 모두 지난다.
 * ⛔ 공장간 이동 검사 «뒤»에 부른다 — 다른 공장으로 보내는 불량 LOT 은 그 검사가 400 으로 답한다. LOT 은 위의 관문이 이미 잠갔다.
 */
export async function assertNoDefectiveLotWithin(tx: Prisma.TransactionClient, toWarehouseId: bigint, lotIds: bigint[]): Promise<void> {
  if (await takesDefects(tx, toWarehouseId)) return;
  const defective = await tx.lot.findMany({
    where: { lot_id: { in: lotIds }, status_code: DEFECTIVE }, select: { lot_no: true }, orderBy: { lot_id: 'asc' },
  });
  if (defective.length === 0) return;
  throw new ConflictException('user', `불량 LOT 은 불량창고·재작업창고로만 옮길 수 있습니다. (${defective.map((lot) => lot.lot_no).join(', ')})`, {
    code: 'LOT_DEFECTIVE',
  });
}

async function takesDefects(tx: Prisma.TransactionClient, warehouseId: bigint): Promise<boolean> {
  const to = await tx.warehouse.findUnique({ where: { warehouse_id: warehouseId }, select: { is_defect: true, warehouse_type_code: true } });
  return to?.is_defect === true || to?.warehouse_type_code === REWORK_WAREHOUSE;
}
