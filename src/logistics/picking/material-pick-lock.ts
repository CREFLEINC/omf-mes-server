import { Prisma } from '@prisma/client';

/** 같은 지시서의 피킹끼리 직렬화한다 — 분할 라인의 line_no 배정. 출고 취소의 피킹 복원도 라인을 넣으므로 함께 잡는다. */
export async function lockMaterialPick(tx: Prisma.TransactionClient, pickingOrderId: number | bigint): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext('material-pick'), hashtext(${String(pickingOrderId)}))`;
}
