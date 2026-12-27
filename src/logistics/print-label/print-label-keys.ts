import { Prisma } from '@prisma/client';

import { MATERIAL_SPLIT_SOURCES, STOCK_DIRECT_REGISTRATION_SOURCE } from '../../core/lot';
import { batchFilterSql, directLabelRowsSql } from '../../inventory/direct-registration/direct-registration-lot-query.service';
import { bundleLabelRowsSql } from '../goods-issue-bundle/goods-issue-bundle-query.service';
import { pendingSplitLotsSql } from '../split-material-lot/split-lot-candidates';
import { splitLabelRowsSql } from '../split-material-lot/split-material-lot-query.service';

export type LabelKind = 'SPLIT' | 'BUNDLE' | 'DIRECT';
export type LabelState = 'UNPRINTED' | 'PRINTED';
export interface LabelScope { plantId: bigint; warehouseId: bigint | null; kinds: readonly LabelKind[]; batchNo: string }
export interface LabelWindow { start: Date | null; end: Date | null }

/**
 * 종류마다 볼 줄 — 없는 종류는 읽지 않는다. `split` 은 볼 LOT 을 고르는 질의(`lot_id` 한 칸), `bundle` · `direct` 는 조건이다.
 * `state` 를 주면 그 상태와 기간만 남긴다.
 */
export interface LabelKindFilter {
  split?: Prisma.Sql;
  bundle?: Prisma.Sql;
  direct?: Prisma.Sql;
  state?: { of: LabelState; window: LabelWindow };
}

const NO_LABELS = Prisma.sql`
  SELECT ''::text AS kind, 0 AS kind_order, 0::bigint AS id, false AS unprinted, now() AS at, ''::text AS place, 0::bigint AS line_order, 0 AS row_order, ''::text AS lot_no, ''::text AS found_text WHERE false`;

const TRUE = Prisma.sql`true`;
export const anyLabels = TRUE;
const DIRECT_UNPRINTED = Prisma.sql`(x.issue_count IS NULL OR x.last_outcome IS NOT DISTINCT FROM 'FAILED')`;

export function labelsInState({ plantId }: LabelScope, of: LabelState, window: LabelWindow): LabelKindFilter {
  if (of === 'UNPRINTED') return { split: pendingSplitLotsSql(plantId), bundle: TRUE, direct: DIRECT_UNPRINTED, state: { of, window } };
  // 찍고 나간 봉지는 날마다 쌓인다 — 그 기간에 찍은 LOT 에서만 출발한다.
  const printed = Prisma.sql`
    SELECT d.target_id AS lot_id FROM app.document_issue_log d WHERE d.target_type_code = 'LOT' AND ${between(Prisma.sql`d.issued_at`, window)}`;
  return { split: printed, bundle: TRUE, direct: Prisma.sql`NOT ${DIRECT_UNPRINTED} AND l.lot_id IN (${printed})`, state: { of, window } };
}

/** 스캔한 코드 — LOT 번호이거나 묶음 라벨의 QR(OMF-GIB|줄 id|출고번호|줄 번호). */
export function labelsOfCode(code: string): LabelKindFilter {
  const qr = /^OMF-GIB\|(\d{1,18})\|([^|]+)\|(\d{1,9})$/u.exec(code);
  if (qr !== null) {
    return { bundle: Prisma.sql`b.label_line_id = ${BigInt(qr[1])} AND b.goods_issue_no = ${qr[2]} AND b.label_line_no = ${Number(qr[3])}` };
  }
  return { split: Prisma.sql`SELECT l.lot_id FROM trace.lot l WHERE l.lot_no = ${code}`, direct: Prisma.sql`l.lot_no = ${code}` };
}

export const bundlesWithLot = (lotNo: string): LabelKindFilter => ({
  bundle: Prisma.sql`EXISTS (
    SELECT 1 FROM logistics.goods_issue_line gil JOIN trace.lot bl ON bl.lot_id = gil.lot_id
     WHERE gil.goods_issue_id = b.goods_issue_id AND gil.item_id = b.item_id AND gil.uom_id = b.uom_id AND bl.lot_no = ${lotNo})`,
});

/**
 * 세 라벨을 한 줄 모양으로 — kind · id(LOT 또는 묶음 라벨 줄) · at(기간과 시간순이 보는 시각) · place · found_text(검색 대상을 줄바꿈으로 이은 글).
 * at 은 미발행이면 나눈 · 출고한 · 등록한 시각, 발행함이면 마지막 발행 시각이다.
 */
export function printLabelKeysSql(scope: LabelScope, from: LabelKindFilter): Prisma.Sql {
  const warehouses = scope.warehouseId === null ? [] : [scope.warehouseId];
  const shows = (kind: LabelKind): boolean => scope.kinds.includes(kind);
  // 빈 줄이 맨 앞에서 칸 이름과 형을 정한다 — 단말이 못 보는 종류는 아예 읽지 않으므로 어느 종류가 앞일지 모른다.
  const parts: Prisma.Sql[] = [NO_LABELS];
  if (from.split !== undefined && shows('SPLIT')) {
    parts.push(Prisma.sql`
      SELECT 'SPLIT', 0, s.lot_id, COALESCE(s.unprinted, false), CASE WHEN s.unprinted THEN s.split_at ELSE s.last_issued_at END,
             s.warehouse_code::text, COALESCE(s.goods_issue_line_id, s.picking_line_id), s.kind_order, s.lot_no::text,
             concat_ws(E'\\n', s.lot_no, s.parent_lot_no, COALESCE(s.goods_issue_no, s.picking_order_no), s.item_code, s.item_name)
        FROM (${splitLabelRowsSql(scope.plantId, warehouses, null, from.split)}) s`);
  }
  if (from.bundle !== undefined && shows('BUNDLE')) {
    parts.push(Prisma.sql`
      SELECT 'BUNDLE', 1, b.label_line_id, b.unprinted, CASE WHEN b.unprinted THEN b.issued_at ELSE b.last_issued_at END,
             b.warehouse_code::text, b.goods_issue_id, b.label_line_no, NULL,
             concat_ws(E'\\n', concat_ws('|', 'OMF-GIB', b.label_line_id, b.goods_issue_no, b.label_line_no), b.goods_issue_no, b.item_code, b.item_name,
               (SELECT string_agg(bl.lot_no, E'\\n') FROM logistics.goods_issue_line gil JOIN trace.lot bl ON bl.lot_id = gil.lot_id
                 WHERE gil.goods_issue_id = b.goods_issue_id AND gil.item_id = b.item_id AND gil.uom_id = b.uom_id))
        FROM (${bundleLabelRowsSql(scope.plantId, warehouses)}) b
       WHERE ${from.bundle}`);
  }
  if (from.direct !== undefined && shows('DIRECT')) {
    parts.push(Prisma.sql`
      SELECT 'DIRECT', 2, r.lot_id, r.unprinted, CASE WHEN r.unprinted THEN r.posted_at ELSE r.last_issued_at END,
             r.location_code::text, NULL, 0, r.lot_no::text,
             concat_ws(E'\\n', r.lot_no, r.item_code, r.item_name, r.registration_no, r.location_code, r.location_alias_name)
        FROM (SELECT d.*, (d.issue_count IS NULL OR d.last_outcome IS NOT DISTINCT FROM 'FAILED') AS unprinted
                FROM (${directLabelRowsSql(scope.plantId, directFilters(scope, from.direct))}) d) r
       ${shows('SPLIT') ? Prisma.sql`WHERE r.lot_id NOT IN (SELECT s.lot_id FROM (${splitLabelRowsSql(scope.plantId, warehouses, null, dividedDirectLots(scope.plantId))}) s)` : Prisma.empty}`);
  }
  const all = Prisma.sql`SELECT * FROM (${Prisma.join(parts, ' UNION ALL ')}) k`;
  return from.state === undefined ? all : Prisma.sql`${all} WHERE k.unprinted = ${from.state.of === 'UNPRINTED'} AND ${between(Prisma.sql`k.at`, from.state.window)}`;
}

function directFilters({ warehouseId, batchNo }: LabelScope, filter: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`AND ${filter}
    ${warehouseId === null ? Prisma.empty : Prisma.sql`AND cur.warehouse_id = ${warehouseId}`} ${batchNo === '' ? Prisma.empty : Prisma.sql`AND ${batchFilterSql(batchNo)}`}`;
}

/** 봉지를 떼어 낸 직접 등록 LOT — 분할 라벨 목록의 잔량 줄로 나오면 직접 등록 줄은 빼야 한 LOT 이 두 줄이 되지 않는다. */
const dividedDirectLots = (plantId: bigint): Prisma.Sql => Prisma.sql`
  SELECT c.parent_lot_id AS lot_id FROM trace.lot c JOIN trace.lot o ON o.lot_id = c.parent_lot_id
   WHERE c.plant_id = ${plantId} AND c.source_type_code IN (${Prisma.join(MATERIAL_SPLIT_SOURCES)}) AND o.source_type_code = ${STOCK_DIRECT_REGISTRATION_SOURCE}`;

function between(column: Prisma.Sql, { start, end }: LabelWindow): Prisma.Sql {
  return Prisma.sql`${start === null ? TRUE : Prisma.sql`${column} >= ${start}`} AND ${end === null ? TRUE : Prisma.sql`${column} < ${end}`}`;
}
