import { Prisma } from '@prisma/client';

import { ConflictException } from '../../common/errors';

const DEFECTIVE_QUALITY = 'DEFECTIVE';
const REWORK_WAREHOUSE = 'REWORK';

/**
 * 불량으로 입고한 재고(잔액 품질 상태가 불량)는 재고 이동으로 불량창고 · 재작업창고 밖에 내놓지 않는다 — 나가는 길은 재고 재등록 ·
 * 반품 · 폐기뿐이다(불량 LOT 은 불량창고로만 · 사용자 결정 2026-12-09). 이동은 품질 상태를 그대로 옮겨서, 열어 두면 불합격 자재가
 * 일반 창고에 「불량」 재고로 선다.
 * ⭐ LOT 상태가 아니라 «잔액» 을 본다 — 생산 창고 OQC 불합격 LOT 은 정상 재고인 채 재작업창고에 갔다가 다시 합격하면 돌아온다.
 */
export async function assertDefectiveStockStaysWithin(
  tx: Prisma.TransactionClient,
  toWarehouseId: bigint,
  rows: readonly { lotId: bigint | null; quality_status_code: string }[],
): Promise<void> {
  const defective = rows.filter((row) => row.quality_status_code === DEFECTIVE_QUALITY && row.lotId !== null).map((row) => row.lotId as bigint);
  if (defective.length === 0) return;
  const to = await tx.warehouse.findUnique({ where: { warehouse_id: toWarehouseId }, select: { is_defect: true, warehouse_type_code: true } });
  if (to?.is_defect || to?.warehouse_type_code === REWORK_WAREHOUSE) return;
  const lots = await tx.lot.findMany({ where: { lot_id: { in: defective } }, select: { lot_no: true }, orderBy: { lot_id: 'asc' } });
  throw new ConflictException(null, `불량으로 입고한 재고는 불량창고 · 재작업창고로만 옮길 수 있습니다. 다시 쓰려면 재고 재등록으로 처리하세요. (${lots.map((lot) => lot.lot_no).join(', ')})`, {
    code: 'DEFECTIVE_STOCK_STAYS',
  });
}
