import type { SplitLabelRow } from '../split-material-lot/split-material-lot-query.service';

type FamilyRow = Pick<SplitLabelRow, 'lot_id' | 'lot_no' | 'row_kind' | 'parent_lot_id' | 'goods_issue_id' | 'picking_order_id' | 'unprinted'>;

/**
 * 같은 출고(출고 전이면 피킹)에서 같은 원래 LOT 을 나눈 봉지들 — 몇 번째 봉지인지(`splitNo`)와 함께 고를 봉지(`siblingLotIds`).
 * 번호는 이미 찍은 봉지까지 세어 매긴다. 함께 고르는 것은 발행 상태가 같은 봉지만이고, 남은 원래 LOT 은 맨 뒤이며 자기만 고른다.
 */
export function splitFamilies(rows: readonly FamilyRow[]): Map<bigint, { splitNo: number; siblingLotIds: number[] }> {
  const families = new Map<string, FamilyRow[]>();
  for (const row of rows) {
    const key = familyKey(row);
    families.set(key, [...(families.get(key) ?? []), row]);
  }
  return new Map([...families.values()].flatMap((family) => {
    family.sort((a, b) => Number(isRemaining(a)) - Number(isRemaining(b)) || a.lot_no.localeCompare(b.lot_no, 'en', { numeric: true }));
    return family.map((row, index): [bigint, { splitNo: number; siblingLotIds: number[] }] => [row.lot_id, {
      splitNo: index + 1,
      siblingLotIds: (isRemaining(row) ? [row] : family.filter((each) => !isRemaining(each) && Boolean(each.unprinted) === Boolean(row.unprinted))).map((each) => Number(each.lot_id)),
    }]);
  }));
}

const isRemaining = (row: FamilyRow): boolean => row.row_kind === 'REMAINING_PARENT';

function familyKey(row: FamilyRow): string {
  const source = row.goods_issue_id !== null ? `issue-${row.goods_issue_id}` : `picking-${row.picking_order_id}`;
  return `${source}:${isRemaining(row) ? row.lot_id : row.parent_lot_id ?? row.lot_id}`;
}
