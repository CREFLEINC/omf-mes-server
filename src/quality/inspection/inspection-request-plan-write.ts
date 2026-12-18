import { Prisma } from '@prisma/client';
import { ConflictException } from '../../common/errors';

/** 기준 변경과 첫 결과 저장이 같은 의뢰를 잠그므로, 예전 규격의 측정값이 새 기준에 섞이지 않는다. */
export async function lockInspectionPlanForWrite(tx: Prisma.TransactionClient, requestId: number, specIds: readonly number[], version?: number): Promise<void> {
  const [locked] = await tx.$queryRaw<{ version_no: number; inspection_plan_version_id: bigint | null; status_code: string }[]>`
    SELECT version_no, inspection_plan_version_id, status_code FROM quality.inspection_request
    WHERE inspection_request_id = ${BigInt(requestId)} FOR UPDATE`;
  if (locked === undefined || !['REQUESTED', 'IN_PROGRESS'].includes(locked.status_code)) throw new ConflictException('user', '검사 의뢰 상태가 변경되었습니다. 다시 조회하세요.', { code: 'INVALID_STATE' });
  if (version !== undefined && locked.version_no !== version) throw new ConflictException('user', '검사 기준 또는 의뢰가 변경되었습니다. 다시 조회하세요.', { code: 'VERSION_CONFLICT', currentVersion: String(locked.version_no) });
  const ids = [...new Set(specIds.map(BigInt))];
  if (ids.length > 0 && (locked.inspection_plan_version_id === null || await tx.inspection_item_spec.count({ where: { inspection_item_spec_id: { in: ids }, inspection_plan_version_id: locked.inspection_plan_version_id } }) !== ids.length)) throw new ConflictException('user', '검사 기준이 변경되었습니다. 최신 기준으로 다시 입력하세요.', { code: 'INVALID_STATE' });
}
