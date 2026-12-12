import { HttpStatus } from '@nestjs/common';

import { ContractException, ERROR_CODE, field } from '../../common/errors';
import { WIP_LOT_TYPE, inboundLotFamilySql, inboundLotOfSql, wipQuantitySqlText } from '../../core/lot';

/**
 * `GET /quality/lot-statuses` 의 SQL — 원시 SQL 이다(0단계 선례 `src/inventory/balance/balance-query.ts`).
 *
 * ⛔ **왜 raw SQL 인가.** 창고·수량 4칸(`inventory_balance`)과 보류 요약·최근 전이(`lot_hold`)를
 * `trace.lot` 한 행으로 접어야 하는데, 그 접기(`CASE WHEN count(DISTINCT …) = 1`)와
 * `EXISTS`/`NOT EXISTS` 필터는 Prisma 로 표현할 수 없다.
 *
 * ⭐ **§0 #5 판정** — `heldQty`·`availableQty` 는 `inventory_balance.blocked_qty`/`available_qty`
 * 를 쓰지 않는다(계약이 두 자리에서 못 박았다) — `lot_hold` 가 정본이다. 창고·위치·단위는 LOT
 * 하나에 잔액 행이 여럿이면 «비운다»(값이 하나일 때만 싣는다 · 미발행 · I-20 §9-2 후보 075).
 *
 * ⛔ 식별자(표·열 이름)는 이 파일의 상수·리터럴에서만 온다. 요청 값은 전부 파라미터로 묶는다.
 */

export const SORTS = [
  'lotNoAsc',
  'lotNoDesc',
  'itemAsc',
  'itemDesc',
  'latestTransitionAsc',
  'latestTransitionDesc',
] as const;
export type LotStatusSort = (typeof SORTS)[number];

export interface LotStatusFilters {
  lotStatusCode?: string;
  lotTypeCode?: string;
  itemId?: number;
  warehouseId?: number;
  locationId?: number;
  plantId?: number;
  /** 자재 관리 LOT 의 입하 LOT(피처 005 FR-035) — id 정확·번호 일치. */
  inboundLotId?: number;
  inboundLotNo?: string;
  heldOnly?: boolean;
  excludeFullyHeld?: boolean;
  transitionFrom?: string;
  transitionTo?: string;
  q?: string;
  /** 반제품 남은 수량 > 0 만(피처 018 FR-017) — `lotTypeCode=WIP` 와만 받는다. */
  wipRemainingOnly?: boolean;
}

export interface BuiltQuery {
  sql: string;
  params: unknown[];
}

/** 조건을 모으며 파라미터 번호를 붙인다 — 값이 SQL 문자열에 섞이지 않는다. */
class Conditions {
  readonly params: unknown[] = [];
  private readonly parts: string[] = [];

  add(template: (placeholder: string) => string, value: unknown): void {
    this.params.push(value);
    this.parts.push(template(`$${this.params.length}`));
  }

  raw(part: string): void {
    this.parts.push(part);
  }

  /** WHERE 밖(예: LIMIT·OFFSET)에서 값 하나를 파라미터로 묶는다. */
  param(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  get where(): string {
    return this.parts.length === 0 ? 'TRUE' : this.parts.join('\n   AND ');
  }
}

/**
 * 거르기·세기·정렬용 `FROM` — 목록의 쪽 고르기·건수·요약이 같이 쓴다(WHERE 가 참조하는 별칭은 `l`·`trans` 뿐).
 * `trans.event_at` 은 아래 `DETAIL_JOINS` ⓒ 의 맨 위 사건 시각과 같다 — 등록 시각은 늘 있고 `GREATEST` 는 NULL 을 건너뛴다.
 * ⛔ LATERAL 이 아니라 `lot_id` 로 묶은 집계라야 `trans` 를 아무도 안 쓸 때 PostgreSQL 이 조인을 지운다(성능 #1395 1단계 D).
 */
export const FROM_FILTER = `
    FROM trace.lot l
    LEFT JOIN (
      SELECT th.lot_id, max(GREATEST(th.held_at, th.released_at)) AS event_at
        FROM trace.lot_hold th
       GROUP BY th.lot_id
    ) trans ON trans.lot_id = l.lot_id`;

/**
 * 목록 한 쪽의 LOT 에만 붙이는 칸 — LATERAL 넷.
 * ⓐ 잔액 접기(창고·위치·단위는 값이 하나일 때만 · `on_hand_qty` 는 합계)
 * ⓑ 열린 보류 집계(`hold_qty IS NULL` 인 전량 보류는 따로 센다 — `SUM` 이 NULL 을 건너뛰어
 *   전량 보류 하나뿐이면 `partial_hold_qty` 가 NULL 이 되는 함정을 뷰에서 가른다)
 * ⓒ 최근 전이 — 등록(`held_at`)과 해제(`released_at`)를 한 사건 목록으로 펴서 최댓값 1건(사유 코드까지).
 *   계약 문자 그대로 `lot_hold` 최대 시각이다(미발행 · I-20 §9-2 후보 076).
 */
const DETAIL_JOINS = `
    LEFT JOIN trace.inbound_lot il ON il.inbound_lot_id = ${inboundLotOfSql('l')}
    LEFT JOIN LATERAL (
      SELECT sum(b.on_hand_qty) AS on_hand_qty,          -- ⛔ 0 행도 그대로 더한다(선례 balance-query.ts:128 은 행을 통째로 빼지만, 여긴 접는 칸만 뺀다 — 전량 소진 LOT 의 onHandQty=0 을 잃으면 안 된다)
             CASE WHEN count(DISTINCT b.uom_id) FILTER (WHERE b.on_hand_qty <> 0) = 1
                  THEN min(b.uom_id) FILTER (WHERE b.on_hand_qty <> 0) END AS uom_id,
             CASE WHEN count(DISTINCT b.warehouse_id) FILTER (WHERE b.on_hand_qty <> 0) = 1
                  THEN min(b.warehouse_id) FILTER (WHERE b.on_hand_qty <> 0) END AS warehouse_id,
             CASE WHEN count(DISTINCT b.location_id) FILTER (WHERE b.on_hand_qty <> 0) = 1
                  THEN min(b.location_id) FILTER (WHERE b.on_hand_qty <> 0) END AS location_id
        FROM inventory.inventory_balance b
       WHERE b.lot_id = l.lot_id
    ) bal ON TRUE
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS open_hold_count,
             bool_or(h.hold_qty IS NULL) AS fully_held,
             sum(h.hold_qty) FILTER (WHERE h.hold_qty IS NOT NULL) AS partial_hold_qty
        FROM trace.lot_hold h
       WHERE h.lot_id = l.lot_id AND h.released_at IS NULL
    ) hold ON TRUE
    LEFT JOIN LATERAL (
      SELECT e.event_at, e.reason_code
        FROM (
          SELECT he.held_at AS event_at, he.reason_code, he.lot_hold_id FROM trace.lot_hold he WHERE he.lot_id = l.lot_id
          UNION ALL
          SELECT hr.released_at, hr.reason_code, hr.lot_hold_id FROM trace.lot_hold hr
           WHERE hr.lot_id = l.lot_id AND hr.released_at IS NOT NULL
        ) e
       ORDER BY e.event_at DESC, e.lot_hold_id DESC   -- ⛔ 동률 깨기(Minor-5) — 같은 시각 사건 둘이면 결과가 흔들린다
       LIMIT 1
    ) trans ON TRUE
    LEFT JOIN LATERAL (
      SELECT x.remaining FROM (${wipQuantitySqlText('l.lot_id')}) x
       WHERE l.lot_type_code = '${WIP_LOT_TYPE}'   -- 반제품 줄에만 낸다(피처 018 R-8) — 이 조건은 조인 거르기로 올라가 부분 질의는 줄마다 돈다. 한 쪽에만 붙여 버틴다
    ) wq ON TRUE`;

/**
 * ⭐ **§0 #5 · SQL 3값 논리** — `heldOnly`/`excludeFullyHeld` 는 `EXISTS`/`NOT EXISTS` 로 쓴다.
 * 잔액이 없는 LOT(L7)까지 살리려면 창고·위치 필터도 접힌 칸이 아니라 `EXISTS` 로 건다 —
 * 접힌 칸(`bal.warehouse_id`)은 창고가 둘이면 NULL 이라 `NOT (…)` 로 걸면 그 LOT 이 통째로 사라진다.
 */
// ⭐ **§4-1 필터 빌더 공유** — `lot-status.service.ts`(요약)가 이 함수를 그대로 부른다(WHERE 는
// 목록·건수·요약이 완전히 같고 `FROM_FILTER` 위에 선다). 복붙하면 카드와 목록이 서로 다른 것을 센다
// (#175). ⚠ I-19 R-17(「공용 헬퍼로 뭉치지 마라」)의 반대 자리다 — 저기는 기간 규칙이 갈렸고,
// 여기는 계약·화면이 같은 질의를 요구한다(§4-1). ⛔ 여기서는 `l`·`trans` 별칭만 쓴다 — 나머지는 한 쪽을 고른 뒤에야 붙는다.
export function conditionsOf(filters: LotStatusFilters): Conditions {
  const c = new Conditions();
  if (filters.lotStatusCode !== undefined) c.add((p) => `l.status_code = ${p}`, filters.lotStatusCode);
  if (filters.lotTypeCode !== undefined) c.add((p) => `l.lot_type_code = ${p}`, filters.lotTypeCode);
  if (filters.itemId !== undefined) c.add((p) => `l.item_id = ${p}::bigint`, filters.itemId);
  if (filters.plantId !== undefined) c.add((p) => `l.plant_id = ${p}::bigint`, filters.plantId);
  // 분할 LOT 은 원래 LOT 의 입하 LOT 으로 함께 걸린다(피처 008).
  if (filters.inboundLotId !== undefined) c.add((p) => `l.lot_id IN (${inboundLotFamilySql('ID', p)})`, filters.inboundLotId);
  // `FROM_FILTER` 에는 `il` 이 없어 번호도 부분 질의로 건다.
  if (filters.inboundLotNo !== undefined) {
    c.add(
      (p) => `l.lot_id IN (${inboundLotFamilySql('NO', p)})`,
      filters.inboundLotNo,
    );
  }
  if (filters.warehouseId !== undefined) {
    c.add(
      (p) => `EXISTS (SELECT 1 FROM inventory.inventory_balance wb WHERE wb.lot_id = l.lot_id AND wb.warehouse_id = ${p}::bigint)`,
      filters.warehouseId,
    );
  }
  if (filters.locationId !== undefined) {
    c.add(
      (p) => `EXISTS (SELECT 1 FROM inventory.inventory_balance lb WHERE lb.lot_id = l.lot_id AND lb.location_id = ${p}::bigint)`,
      filters.locationId,
    );
  }
  if (filters.heldOnly === true) {
    c.raw('EXISTS (SELECT 1 FROM trace.lot_hold ho WHERE ho.lot_id = l.lot_id AND ho.released_at IS NULL)');
  }
  if (filters.excludeFullyHeld === true) {
    c.raw(
      'NOT EXISTS (SELECT 1 FROM trace.lot_hold fh WHERE fh.lot_id = l.lot_id AND fh.released_at IS NULL AND fh.hold_qty IS NULL)',
    );
  }
  // ⛔ 「미만」 반열림(공유계약 L-3-1) — transitionTo 와 같은 시각의 행은 뺀다.
  if (filters.transitionFrom !== undefined) c.add((p) => `trans.event_at >= ${p}::timestamptz`, filters.transitionFrom);
  if (filters.transitionTo !== undefined) c.add((p) => `trans.event_at < ${p}::timestamptz`, filters.transitionTo);
  if (filters.q !== undefined) c.add((p) => `l.lot_no ILIKE ${p}`, `%${filters.q}%`);
  // 반제품 남은 수량 있는 것만(피처 018 FR-017) — 스칼라 부분 질의라 목록·요약이 같은 모집단을 센다.
  if (filters.wipRemainingOnly === true) {
    c.raw(`l.lot_type_code = '${WIP_LOT_TYPE}' AND (SELECT x.remaining FROM (${wipQuantitySqlText('l.lot_id')}) x) > 0`);
  }
  return c;
}

/**
 * ⭐ **R-10** — `latestTransitionAt` 은 NULL 일 수 있다(보류를 한 번도 안 겪은 LOT). 방향과
 * 무관하게 `NULLS LAST` 로 고정하지 않으면 DESC 에서 NULL 이 맨 위로 와 페이지가 어긋난다
 * (선례 `src/maintenance/inspection/inspection-query.service.ts:128`). 세 정렬축 전부 `lot_id`
 * 로 동률을 깬다 — `lot_no`·`item_id` 는 물리로 유일함이 보장되지 않는다.
 */
const ORDER_BY: Record<LotStatusSort, string> = {
  lotNoAsc: 'l.lot_no ASC, l.lot_id ASC',
  lotNoDesc: 'l.lot_no DESC, l.lot_id DESC',
  itemAsc: 'l.item_id ASC, l.lot_id ASC',
  itemDesc: 'l.item_id DESC, l.lot_id DESC',
  latestTransitionAsc: 'trans.event_at ASC NULLS LAST, l.lot_id ASC',
  latestTransitionDesc: 'trans.event_at DESC NULLS LAST, l.lot_id DESC',
};

export const SELECT_COLUMNS = `
      l.lot_id, l.lot_no, l.item_id, l.lot_type_code, l.status_code, l.version_no, il.inbound_lot_id, il.inbound_lot_no,
      bal.on_hand_qty, bal.uom_id, bal.warehouse_id, bal.location_id,
      hold.open_hold_count, hold.fully_held, hold.partial_hold_qty,
      trans.event_at AS latest_transition_at, trans.reason_code AS latest_reason_code,
      wq.remaining AS wip_remaining_qty, l.uom_id AS lot_uom_id`;

/** `wipRemainingOnly` 는 반제품 유형에서만(피처 018 contracts §7) — 목록·요약 둘 다 부른다. */
export function assertWipRemainingOnly(filters: LotStatusFilters): void {
  if (filters.wipRemainingOnly === undefined || filters.lotTypeCode === WIP_LOT_TYPE) return;
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    field('wipRemainingOnly', ERROR_CODE.INVALID, '반제품 유형에서만 쓸 수 있습니다'),
  ]);
}

export function lotStatusRowsQuery(
  filters: LotStatusFilters,
  sort: LotStatusSort,
  page: { skip: number; take: number },
): BuiltQuery {
  const c = conditionsOf(filters);
  const limit = c.param(page.take);
  const offset = c.param(page.skip);
  // ⚠ Minor-3 — `sort` 검증은 계약 가드(ajv enum · R-19 #3)의 몫이다. 여긴 값 «검증»이 아니라 500 갈래를 막는 조회 기본값이다.
  const orderBy = ORDER_BY[sort] ?? ORDER_BY.latestTransitionDesc;
  // 한 쪽(LOT id)을 먼저 고르고 그 줄에만 LATERAL 을 붙인다 — 모든 LOT 에 계산한 뒤 20개만 남기던 것(성능 #1395 1단계 D).
  // 바깥 `trans` 의 시각은 안쪽과 같아 같은 정렬식으로 다시 줄 세운다.
  const sql = `
    SELECT ${SELECT_COLUMNS}
      FROM (
        SELECT l.lot_id
          ${FROM_FILTER}
         WHERE ${c.where}
         ORDER BY ${orderBy}
         LIMIT ${limit} OFFSET ${offset}
      ) pg
      JOIN trace.lot l ON l.lot_id = pg.lot_id
      ${DETAIL_JOINS}
     ORDER BY ${orderBy}`;
  return { sql, params: c.params };
}

/** `page.total` 은 필터 «전체» 기준이다 — 페이지 안에서 세지 않는다. */
export function lotStatusCountQuery(filters: LotStatusFilters): BuiltQuery {
  const c = conditionsOf(filters);
  const sql = `SELECT count(*)::int AS total ${FROM_FILTER} WHERE ${c.where}`;
  return { sql, params: c.params };
}
