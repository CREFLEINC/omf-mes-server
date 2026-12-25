import { RelayValues } from '../outbound-rows';
import { dayTableNamed } from './day-tables';

interface DayDocument {
  tableName: string;
  documentValues: RelayValues;
  itemCodes: ReadonlySet<string>;
}

/**
 * 창고 이동 전표끼리의 차례 — 같은 날 한 품목이 A → B → C 로 갔으면 A → B 가 먼저다. 거꾸로 보내면 ERP 의 B 창고에 없는 재고가 나간다.
 * 서로 오간 창고처럼 앞뒤를 가를 수 없으면 받은 차례대로 둔다. 이동이 아닌 전표는 차례를 바꾸지 않는다.
 */
export function inMoveOrder<T extends DayDocument>(documents: readonly T[]): T[] {
  const left = documents.map((document) => ({ document, ends: dayTableNamed(document.tableName).moveEnds?.(document.documentValues) }));
  const ordered: T[] = [];
  while (left.length > 0) {
    const free = left.findIndex(({ document, ends }) => !left.some((before) =>
      before.document !== document && ends !== undefined && before.ends?.to === ends.from && [...document.itemCodes].some((code) => before.document.itemCodes.has(code))));
    ordered.push(left.splice(Math.max(free, 0), 1)[0].document);
  }
  return ordered;
}
