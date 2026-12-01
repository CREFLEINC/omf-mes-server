import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { finalizedWorkOrderIds } from '../work-order/final-close-guard';

/**
 * W/O 최종 마감(피처 017) 판정 — 반납 귀속이 「귀속 없음」(NONE_FINALIZED)이 되는 유일한 근거(FR-011 · research R-2).
 * 최종 마감 표(`work_order_final_close`)에 줄이 있으면 최종 마감이다 — 배포 전 마감(LEGACY)도 그렇다.
 * 판정은 반납이 서버에 도착한 때 한다 — 오프라인 대기분이 그사이 최종 마감된 W/O 면 귀속 없음이다(Q15).
 *
 * ⭐ `lock` 은 반납 등록 트랜잭션 안의 판정에서만 켠다 — W/O 행을 `FOR SHARE` 로 읽어 최종 마감(`FOR UPDATE`)과 줄을 세운다.
 *    그래서 반납은 최종 마감 «앞»에 들어와 매칭의 반납 합에 들거나, «뒤»에 와서 귀속 없음이 된다(017 plan 「반납과 최종 마감」).
 *    잠금 순서는 반납 = LOT `FOR NO KEY UPDATE` → W/O `FOR SHARE`, 최종 마감 = W/O `FOR UPDATE` → 매칭 삽입(LOT 키 공유만)이라 교착이 없다.
 *    조회(LOT 조회·W/O 로 찾기)는 잠그지 않는다.
 * ⭐ 주입 가능한 서비스로 둔다 — e2e 가 대역으로 바꿀 수 있다.
 */
@Injectable()
export class FinalCloseProbe {
  async finalizedWorkOrders(
    db: Pick<Prisma.TransactionClient, '$queryRaw'>, workOrderIds: readonly bigint[], options: { lock?: boolean } = {},
  ): Promise<Set<bigint>> {
    const ids = [...new Set(workOrderIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (ids.length === 0) return new Set();
    if (options.lock === true) {
      await db.$queryRaw`SELECT work_order_id FROM production.work_order WHERE work_order_id = ANY(${ids}::bigint[]) ORDER BY work_order_id FOR SHARE`;
    }
    return finalizedWorkOrderIds(db, ids);
  }
}
