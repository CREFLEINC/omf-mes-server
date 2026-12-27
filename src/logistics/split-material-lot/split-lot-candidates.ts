import { Prisma } from '@prisma/client';

import { GOODS_ISSUE_SPLIT_SOURCE, MATERIAL_SPLIT_SOURCES, PICKING_SPLIT_MERGED, SPLIT_RELATION } from '../../core/lot';

const LABEL = 'MATERIAL_LOT_LABEL';
/** 「찍음」 목록의 기본 폭 — 미발행은 기간을 보지 않는다(FR-008 · SC-004). */
const PRINTED_DEFAULT_DAYS = 7;

/**
 * 발행 대기일 수 있는 LOT — 대기 보기는 여기서만 출발한다. 찍고 다 쓴 봉지는 날마다 쌓이는데, 분할 LOT 을 전부 줄로 풀어 놓고
 * 거르면 쌓인 만큼 느려진다(찍고 나간 봉지 10만 개 · 대기 700개를 200줄씩 읽는 데 10초 → 0.7초 · 2026-12-25 실측).
 * ⛔ `splitLabelRowsSql` 의 `unprinted` 식이 참이려면 아래 셋 중 하나여야 한다 — 그 식을 고치면 여기도 같이 고친다.
 *   ① 분할 줄: 라벨 발행 기록이 없다 ② 실패한 인쇄가 있다 ③ 재고가 남아 있고, 떼어 낸 분할이 있거나(잔량 줄) 재고 조정 줄이 있다(「수량 변경」).
 */
export function pendingSplitLotsSql(plantId: bigint): Prisma.Sql {
  // 값을 글자로 박는다 — 매개변수면 부분 색인(`ix_lot_split` · `ix_document_issue_material_label` · `ix_document_issue_failed`)을 못 쓸 수 있다.
  const splitSources = Prisma.raw(MATERIAL_SPLIT_SOURCES.map((source) => `'${source}'`).join(', '));
  const materialLabel = Prisma.raw(`d.target_type_code = 'LOT' AND d.document_type_code = '${LABEL}'`);
  return Prisma.sql`
      SELECT l.lot_id FROM trace.lot l
       WHERE l.source_type_code IN (${splitSources}) AND l.lifecycle_status_code IS DISTINCT FROM 'VOIDED' AND l.plant_id = ${plantId}
         AND NOT EXISTS (SELECT 1 FROM app.document_issue_log d WHERE ${materialLabel} AND d.target_id = l.lot_id)
      UNION
      SELECT d.target_id FROM app.document_issue_log d WHERE ${materialLabel} AND d.print_outcome_code = 'FAILED'
      UNION
      -- 재고가 남은 LOT 에서 출발한다 — 떼어 낸 분할에서 출발하면 지금까지 나눈 봉지를 모두 읽는다.
      SELECT b.lot_id FROM inventory.inventory_balance b
       WHERE b.on_hand_qty > 0
         AND EXISTS (SELECT 1 FROM trace.lot c WHERE c.parent_lot_id = b.lot_id AND c.source_type_code IN (${splitSources}) AND c.plant_id = ${plantId})
      UNION
      SELECT al.lot_id FROM inventory.inventory_adjustment_line al
       WHERE EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id = al.lot_id AND b.on_hand_qty > 0)`;
}

export interface Window { start: Date; end: Date }

export const within = (column: string, { start, end }: Window): Prisma.Sql =>
  Prisma.sql`${Prisma.raw(column)} >= ${start} AND ${Prisma.raw(column)} < ${end}`;

/**
 * 출고일이 그 기간일 수 있는 LOT — 「찍음」 보기는 여기서 출발한다.
 * ⛔ `splitLabelRowsSql` 의 `issued_at`(출고 시각, 없으면 나눈 시각) 이 기간에 들려면 아래 하나여야 한다 — 그 식을 고치면 여기도 고친다.
 *   그 기간에 나간 LOT · 그 기간의 부분 출고가 떼어 낸 LOT · 그 기간에 나누거나 되돌린 LOT, 그리고 그 LOT 들의 원래 LOT(잔량 줄).
 */
export function issuedSplitLotsSql(window: Window): Prisma.Sql {
  return Prisma.sql`
      WITH issued AS (
        SELECT gil.goods_issue_line_id, gil.lot_id FROM logistics.goods_issue gi
          JOIN logistics.goods_issue_line gil ON gil.goods_issue_id = gi.goods_issue_id
         WHERE ${within('gi.issued_at', window)}
      ), touched AS (
        SELECT i.lot_id FROM issued i WHERE i.lot_id IS NOT NULL
        UNION SELECT c.lot_id FROM issued i JOIN trace.lot c ON c.source_type_code = ${GOODS_ISSUE_SPLIT_SOURCE} AND c.source_id = i.goods_issue_line_id
        UNION SELECT r.target_lot_id FROM trace.lot_relation r
               WHERE r.relation_type_code = '${Prisma.raw(SPLIT_RELATION)}' AND ${within('r.occurred_at', window)}
        UNION SELECT c.lot_id FROM trace.lot c WHERE c.source_type_code IN (${Prisma.join(MATERIAL_SPLIT_SOURCES)}) AND ${within('c.created_at', window)}
        UNION SELECT h.lot_id FROM trace.lot_lifecycle_history h
               WHERE h.transition_code = ${PICKING_SPLIT_MERGED.transitionCode} AND ${within('h.changed_at', window)}
      )
      SELECT t.lot_id FROM touched t
      UNION SELECT c.parent_lot_id FROM touched t JOIN trace.lot c ON c.lot_id = t.lot_id WHERE c.parent_lot_id IS NOT NULL`;
}

/** 「찍음」의 출고일 폭 — UTC 하루 경계(출고 목록 `issuedAtWhere` 와 같다). 기본은 오늘까지 최근 7일이다. */
export function issuedWindow(from: string | undefined, to: string | undefined, now: Date): Window {
  const end = to === undefined ? startOfUtcDay(now) : new Date(`${to}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + 1);
  const start = from === undefined ? new Date(end.getTime() - PRINTED_DEFAULT_DAYS * 86_400_000) : new Date(`${from}T00:00:00.000Z`);
  return { start, end };
}

function startOfUtcDay(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
}
