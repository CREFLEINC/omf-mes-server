import { Prisma } from '@prisma/client';

import { TRANSITIONS } from '../document-state/transitions';
import { SPLIT_RELATION } from './lot-genealogy';
import { MATERIAL_SPLIT_SOURCES, PICKING_SPLIT_SOURCE } from './lot-source';

/**
 * 자재 LOT 라벨 수량(피처 019 · omf-all-around#367 · 2026-11-28 사용자 결정) — LOT `l` 에 거는 SQL 식.
 *
 * 반납 줄이 없는 LOT 은 지금처럼 `initial_qty`(분할 LOT 이면 분할 수량)다. 반납 줄이 있는 LOT 은 «실물»을 찍는다 —
 * 지금 재고(그 LOT 의 재고 잔액 위치 합 on_hand) > 0 이면 그 값, 없으면 가장 최근 반납 한 건에서 그 LOT 줄들의 반납 수량 합이다
 * (일부 넘긴 LOT 은 한 번 반납이 가진 W/O 마다 줄로 나뉜다 · #489).
 * 그렇지 않으면 반납 입고 뒤 「나중에」 찍거나 PDA 로 받은 반납 LOT 이 처음 출고 양(예 300)으로 찍힌다(실물 40).
 *
 * 반납 줄이 없는 LOT 에서는 부분 출고로 떼어 낸 «직속» 분할 자식(원천 `GOODS_ISSUE_SPLIT`)과 피킹 때 나눈 소포장(`PICKING_SPLIT`) 수량을
 * 뺀다(omf-all-around#407 · 사용자 결정 2026-12-21) — 되돌린(폐번) 소포장은 원래 LOT 으로 합쳐져 빼지 않는다.
 * 창고에 남은 원래 LOT 을 남은 수량으로 다시 찍는다. 재고 합을 쓰지 않는다(이동·적치마다 라벨 숫자가 흔들린다 · 피처 013 R-4 와
 * 같은 원칙). 반납 LOT 의 재고 값에는 분할로 나간 양이 이미 빠져 있어 다시 빼지 않는다.
 * 재고 조정·실사로 반영된 증감(`lotAdjustedQtySql`)은 더한다(omf-all-around#458) — 원래 라벨 화면이 현재 기준 수량으로 찍는다.
 * 반납 LOT 의 재고 값에는 조정도 이미 들어 있어 다시 더하지 않는다.
 *
 * P-01-02 분할 LOT 라벨 목록의 `qty`(클라가 라벨 수량으로 그대로 쓴다)·P-01-01 의 `labelQty`·서버 자재 LOT 라벨 렌디션이 같은 식을 쓴다.
 */
export function materialLotLabelQtySql(lotAlias: string): Prisma.Sql {
  const l = Prisma.raw(lotAlias);
  return Prisma.sql`(
    CASE
      WHEN NOT EXISTS (SELECT 1 FROM production.material_return_line mrl WHERE mrl.lot_id = ${l}.lot_id) THEN ${l}.initial_qty - ${issueSplitQtySql(lotAlias)} + ${lotAdjustedQtySql(lotAlias)}
      WHEN COALESCE((SELECT SUM(b.on_hand_qty) FROM inventory.inventory_balance b WHERE b.lot_id = ${l}.lot_id), 0) > 0
        THEN (SELECT SUM(b.on_hand_qty) FROM inventory.inventory_balance b WHERE b.lot_id = ${l}.lot_id)
      ELSE (SELECT SUM(mrl.return_qty) FROM production.material_return_line mrl
             WHERE mrl.lot_id = ${l}.lot_id AND mrl.material_return_id = (
               SELECT last.material_return_id FROM production.material_return_line last WHERE last.lot_id = ${l}.lot_id
                ORDER BY last.created_at DESC, last.material_return_line_id DESC LIMIT 1))
    END)`;
}

/** LOT 별 라벨 수량 — 없는 LOT 은 빠진다. */
export async function materialLotLabelQty(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotIds: readonly bigint[],
): Promise<Map<bigint, Prisma.Decimal>> {
  if (lotIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ lot_id: bigint; qty: Prisma.Decimal }[]>`
    SELECT l.lot_id, ${materialLotLabelQtySql('l')} AS qty FROM trace.lot l WHERE l.lot_id = ANY(${[...new Set(lotIds)]}::bigint[])`;
  return new Map(rows.map((row) => [row.lot_id, new Prisma.Decimal(row.qty)]));
}

/** LOT `l` 에서 부분 출고·피킹 소포장으로 떼어 낸 직속 분할 자식 수량의 합(없으면 0) — 되돌린 소포장은 뺀다. */
export function issueSplitQtySql(lotAlias: string): Prisma.Sql {
  const l = Prisma.raw(lotAlias);
  return Prisma.sql`COALESCE((
    SELECT SUM(r.relation_qty) FROM trace.lot_relation r JOIN trace.lot c ON c.lot_id = r.target_lot_id
     WHERE r.source_lot_id = ${l}.lot_id AND r.relation_type_code = ${SPLIT_RELATION}
       AND c.source_type_code IN (${Prisma.join(MATERIAL_SPLIT_SOURCES)}) AND c.lifecycle_status_code IS DISTINCT FROM 'VOIDED'), 0)`;
}

/**
 * LOT `l` 에 반영된 재고 조정 증감의 합(없으면 0 · omf-all-around#458) — 실사 차이 조정 포함, 원장에 반영된 전표만.
 * 자재·생산 LOT 라벨 수량에 더한다. 출고·이동은 라벨 숫자를 흔들지 않고 조정만 반영된다.
 */
export function lotAdjustedQtySql(lotAlias: string): Prisma.Sql {
  const l = Prisma.raw(lotAlias);
  return Prisma.sql`COALESCE((
    SELECT SUM(al.adjustment_qty) FROM inventory.inventory_adjustment_line al
      JOIN inventory.inventory_adjustment a ON a.inventory_adjustment_id = al.inventory_adjustment_id
     WHERE al.lot_id = ${l}.lot_id AND a.status_code = 'POSTED' AND al.inventory_transaction_line_id IS NOT NULL), 0)`;
}

/**
 * 「수량 변경」 표시 — LOT `l` 에 마지막으로 제대로 찍힌 `documentTypeCode` 라벨(인쇄 실패 제외) 뒤에 반영된 재고 조정이 있다
 * (omf-all-around#458 · 옛 「수량 변경 라벨」 화면의 출력 대기와 같은 판정). 라벨을 찍은 적 없으면 조정이 있기만 하면 참이다.
 * 비교는 조정 반영 시각(지난 날로 적힐 수 있다)이 아니라 원장 줄이 생긴 순간이다.
 */
export function labelQtyChangedSql(lotAlias: string, documentTypeCode: Prisma.Sql): Prisma.Sql {
  const l = Prisma.raw(lotAlias);
  return Prisma.sql`EXISTS (
    SELECT 1 FROM inventory.inventory_adjustment_line al
      JOIN inventory.inventory_adjustment a ON a.inventory_adjustment_id = al.inventory_adjustment_id
      JOIN inventory.inventory_transaction_line t ON t.inventory_transaction_line_id = al.inventory_transaction_line_id
     WHERE al.lot_id = ${l}.lot_id AND a.status_code = 'POSTED'
       AND t.created_at > COALESCE((
         SELECT MAX(d.issued_at) FROM app.document_issue_log d
          WHERE d.target_type_code = 'LOT' AND d.target_id = ${l}.lot_id AND d.document_type_code = ${documentTypeCode}
            AND d.print_outcome_code IS DISTINCT FROM 'FAILED'), '-infinity'::timestamptz))`;
}

/** `labelQtyChangedSql` 가 참인 LOT — 자재 LOT 라벨 기준. */
export async function materialLabelQtyChangedLotIds(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>, lotIds: readonly bigint[],
): Promise<Set<bigint>> {
  if (lotIds.length === 0) return new Set();
  const rows = await db.$queryRaw<{ lot_id: bigint }[]>`
    SELECT l.lot_id FROM trace.lot l
     WHERE l.lot_id = ANY(${[...new Set(lotIds)]}::bigint[]) AND ${labelQtyChangedSql('l', Prisma.sql`'MATERIAL_LOT_LABEL'`)}`;
  return new Set(rows.map((row) => row.lot_id));
}

/** 피킹 소포장을 원래 LOT 으로 되돌린(합친) 생애 전이 — `:unpick-lots`(사용자 결정 2026-12-21). */
export const PICKING_SPLIT_MERGED = TRANSITIONS['trace.lot.lifecycle_status_code']['picking-split-merged'];

/**
 * 「되돌린 소포장」 표시 — LOT `l` 에서 마지막 라벨(`lastLabelAt`) «전에» 떼어 냈다가 그 «뒤에» 되돌린 소포장이 있다.
 * 그 라벨은 소포장 몫을 뺀 수량을 적었으니 되돌린 뒤엔 실물보다 적다. 라벨 «뒤에» 떼어 낸 소포장을 되돌리면 라벨 숫자가
 * 다시 맞으므로 들지 않는다.
 */
export function mergedSinceLabelSql(lotAlias: string, lastLabelAt: Prisma.Sql): Prisma.Sql {
  const l = Prisma.raw(lotAlias);
  return Prisma.sql`EXISTS (
    SELECT 1 FROM trace.lot c
      JOIN trace.lot_lifecycle_history h ON h.lot_id = c.lot_id AND h.transition_code = ${PICKING_SPLIT_MERGED.transitionCode}
      JOIN trace.lot_relation r ON r.target_lot_id = c.lot_id AND r.relation_type_code = ${SPLIT_RELATION}
     WHERE c.parent_lot_id = ${l}.lot_id AND c.source_type_code = ${PICKING_SPLIT_SOURCE} AND c.lifecycle_status_code = ${PICKING_SPLIT_MERGED.to}
       AND COALESCE(r.occurred_at, c.created_at) < ${lastLabelAt} AND h.changed_at > ${lastLabelAt})`;
}
