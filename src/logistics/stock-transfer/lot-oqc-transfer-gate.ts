import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';
import { lotOqcJudgments } from '../../quality/inspection/lot-oqc-judgment';

const REWORK_WAREHOUSE = 'REWORK';

/**
 * 마지막 생산 창고 OQC 가 불합격·보류인 LOT 은 불량창고로만 옮긴다(사용자 결정 2026-12-16). 불합격 LOT 은 처분을 기다리지 않고
 * 재작업창고로도 옮긴다(omf-all-around#523 · 사용자 결정 2026-12-23). 검사하지 않은 LOT 은 막지 않는다 — 출하 때 검사한다.
 * ⭐ LOT 상태가 아니라 판정을 본다 — 「정상」으로 처분돼 상태가 정상이어도 OQC 를 다시 합격해야 한다.
 */
export async function assertLotOqcPassedWithin(tx: Prisma.TransactionClient, toWarehouseId: bigint, lotIds: bigint[]): Promise<void> {
  const to = await tx.warehouse.findUnique({ where: { warehouse_id: toWarehouseId }, select: { is_defect: true, warehouse_type_code: true } });
  if (to?.is_defect) return;
  // OQC 판정 저장도 LOT 을 먼저 잠근다 — 같은 순간의 불합격과 이동이 둘 다 통과하지 않게 잠근 뒤에 읽는다.
  const lots = await tx.$queryRaw<{ lot_id: bigint; lot_no: string }[]>`
    SELECT lot_id, lot_no FROM trace.lot WHERE lot_id = ANY(${lotIds}::bigint[]) ORDER BY lot_id FOR UPDATE`;
  const judgments = await lotOqcJudgments(tx, lotIds);
  const allowed = to?.warehouse_type_code === REWORK_WAREHOUSE ? ['ACCEPTED', 'REJECTED'] : ['ACCEPTED'];
  const refused = lots.filter((lot) => !allowed.includes(judgments.get(lot.lot_id)?.judgmentCode ?? 'ACCEPTED'));
  if (refused.length === 0) return;
  const lotNos = refused.map((lot) => lot.lot_no).join(', ');
  throw new ConflictException('user', `생산 창고 OQC 불합격 LOT 은 불량창고·재작업창고로만, 보류 LOT 은 불량창고로만 옮길 수 있습니다. (${lotNos})`, {
    code: 'LOT_OQC_NOT_PASSED',
  });
}
