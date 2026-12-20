import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { incomingLines } from './leaf-location';
import { PostingLine } from './posting.types';

const arrivals = (lines: readonly PostingLine[]): bigint[] => [...new Set(incomingLines(lines).map((line) => BigInt(line.to.locationId)))];

/**
 * 사용 중지하거나 삭제한 위치에는 재고를 두지 않는다 — 고르는 화면에 없어 꺼낼 길이 없다. 삭제한 위치는 늘 꺼져 있다.
 * ⛔ 잔액을 «쓴 뒤에» 부른다 — 위치를 끄고 지우는 쪽(`location-closing.ts`)은 잔액 표를 잠그고 재고를 확인하므로, 쓴 뒤에 읽어야 앞서 커밋한 것이 보인다.
 */
export async function assertOpenLocations(tx: Pick<Prisma.TransactionClient, 'location'>, lines: readonly PostingLine[]): Promise<void> {
  const ids = arrivals(lines);
  if (ids.length === 0) return;
  const closed = await tx.location.findFirst({ where: { location_id: { in: ids }, is_active: false }, select: { location_id: true } });
  if (closed === null) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    { scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '사용 중지되거나 삭제된 위치에는 재고를 둘 수 없습니다 — 다른 위치를 고릅니다.' },
  ]);
}

/**
 * 역처리로 재고가 돌아온 위치가 그사이 꺼지거나 삭제됐으면 상위까지 다시 켠다 — 막으면 전표를 취소할 수 없고(`leaf-location.ts` 와 같은 까닭), 두면 재고를 꺼낼 수 없다.
 * ⛔ 잔액을 «쓴 뒤에» 부른다 — 까닭은 `assertOpenLocations` 와 같다.
 */
export async function reopenLocations(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, lines: readonly PostingLine[]): Promise<void> {
  const ids = arrivals(lines);
  if (ids.length === 0) return;
  await tx.$executeRaw`
    WITH RECURSIVE up AS (
      SELECT location_id, parent_location_id FROM mdm.location WHERE location_id = ANY(${ids}::bigint[]) AND NOT is_active
      UNION
      SELECT parent.location_id, parent.parent_location_id FROM mdm.location parent JOIN up ON parent.location_id = up.parent_location_id
    )
    UPDATE mdm.location SET is_deleted = false, is_active = true, version_no = version_no + 1
     WHERE NOT is_active AND location_id IN (SELECT location_id FROM up)`;
}
