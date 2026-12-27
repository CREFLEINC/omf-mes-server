import { Prisma } from '@prisma/client';

/**
 * 같은 설비 앞 작업 금형(사용자 결정 2026-12-17) — 계획 설비에서 이 W/O 가 아닌 가장 최근 작업 세션의 금형.
 * POP 은 이것이 계획 금형과 같으면 금형이 그대로 걸려 있다고 보고 금형 스캔을 건너뛴다.
 * 계획 설비가 없거나 · 그 설비의 다른 세션이 없거나 · 그 세션에 금형이 없으면 null.
 */
export async function previousMoldOf(
  db: Pick<Prisma.TransactionClient, 'work_session'>, row: { work_order_id: bigint; planned_equipment_id: bigint | null },
): Promise<bigint | null> {
  if (row.planned_equipment_id === null) return null;
  const session = await db.work_session.findFirst({
    where: { equipment_id: row.planned_equipment_id, work_order_id: { not: row.work_order_id } },
    orderBy: [{ started_at: 'desc' }, { work_session_id: 'desc' }],
    select: { mold_id: true },
  });
  return session?.mold_id ?? null;
}
