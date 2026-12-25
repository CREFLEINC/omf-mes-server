import { RelayValues } from '../outbound-rows';
import { MAT_MOVE, OTHER_ISSUE, PROD_RSLT, RcvTable } from '../rcv-tables';

/** 하루 묶음으로 보내는 중계 표 하나 — 낱개 행을 어느 칸으로 합치고 어느 칸을 묶음 값으로 바꾸는가. */
export interface DayTable {
  table: RcvTable;
  /**
   * 같은 날짜 안에서 보내는 순서 — 생산입고 1, 창고 이동 2, 기타출고 3. ERP 재고가 느는 것을 먼저 보내 그날 만들거나 받은 것을
   * 그날 써도 ERP 에 없는 재고가 나가지 않는다.
   */
  order: number;
  /** 이 칸이 모두 같은 낱개 행을 한 전표로 합친다. */
  keyColumns: readonly string[];
  /** 합친 수량을 적을 칸. */
  qtyColumns: readonly string[];
  /** 전표 안에서 품목을 가르는 칸. 전표가 한 품목뿐인 표는 null. */
  itemColumn: string | null;
  documentNoColumn: string | null;
  dateColumn: string;
  dateValue: (sendDate: string) => string;
  /** 낱개 행의 문서번호를 적는 칸. */
  remark: { column: string; length: number } | null;
  /** 합친 낱개끼리 값이 갈리면 대신 적을 값. */
  mixed?: RelayValues;
  /** 창고 이동이면 나간 창고와 들어간 창고 — 같은 날 이동끼리 차례를 정한다(`move-order.ts`). */
  moveEnds?: (values: RelayValues) => { from: string; to: string };
}

const startOfDay = (sendDate: string): string => `${sendDate} 00:00:00`;

/** 생산입고 — ERP W/O 마다 한 줄. ERP 는 근무조로 실적을 나누지 않아 주야가 섞이면 주간(D)으로 적는다. */
const PROD_RSLT_DAY: DayTable = {
  table: PROD_RSLT,
  order: 1,
  keyColumns: ['PLANT_CD', 'PRODT_ORDER_NO', 'OPR_NO'],
  qtyColumns: ['PROD_QTY_IN_ORDER_UNIT', 'PROD_QTY_IN_BASE_UNIT'],
  itemColumn: null,
  documentNoColumn: null,
  dateColumn: 'REPORT_DT',
  dateValue: (sendDate) => sendDate,
  remark: { column: 'REMARK', length: 20 },
  mixed: { SHIFT_CD: 'D' },
};

/** 창고 이동 — 보낸 창고 · 받은 창고 · 수불유형마다 한 장. 중계 표에 비고 칸이 없다. */
const MAT_MOVE_DAY: DayTable = {
  table: MAT_MOVE,
  order: 2,
  keyColumns: ['PLANT_CD', 'FROM_SL_CD', 'TO_PLANT_CD', 'TO_SL_CD', 'ERP_MOV_TYPE'],
  qtyColumns: ['MOVE_QTY'],
  itemColumn: 'ITEM_CD',
  documentNoColumn: 'MAT_MOVE_NO',
  dateColumn: 'MOVE_DT',
  dateValue: startOfDay,
  remark: null,
  moveEnds: (values) => ({ from: `${values.PLANT_CD}|${values.FROM_SL_CD}`, to: `${values.TO_PLANT_CD}|${values.TO_SL_CD}` }),
};

/** 기타출고 — ERP W/O · 나간 창고 · 수불유형마다 한 장. */
const OTHER_ISSUE_DAY: DayTable = {
  table: OTHER_ISSUE,
  order: 3,
  keyColumns: ['PLANT_CD', 'SL_CD', 'ERP_MOV_TYPE', 'PRODT_ORDER_NO'],
  qtyColumns: ['ISSUE_QTY'],
  itemColumn: 'ITEM_CD',
  documentNoColumn: 'OTHRER_ISSUE_NO',
  dateColumn: 'ISSUE_DT',
  dateValue: startOfDay,
  remark: { column: 'REMARK', length: 100 },
};

const DAY_TABLES: readonly DayTable[] = [PROD_RSLT_DAY, MAT_MOVE_DAY, OTHER_ISSUE_DAY];

export function dayTableNamed(name: string): DayTable {
  const day = DAY_TABLES.find((candidate) => candidate.table.name === name);
  if (day === undefined) throw new Error(`하루 묶음으로 보내는 표가 아니다: ${name}`);
  return day;
}

/** 합치는 기준 값 — 빈 칸도 자리를 둔다. */
export function documentKeyOf(day: DayTable, values: RelayValues): string {
  return day.keyColumns.map((column) => values[column] ?? '').join('|');
}

/** 비고 — 첫 문서번호와 나머지 수(`WO-… +2`). 중계 표가 varchar 라 한글을 쓰지 않는다(칸 길이를 바이트로 센다). */
export function remarkOf(documentNos: readonly string[], length: number): string {
  const distinct = [...new Set(documentNos)];
  const rest = distinct.length > 1 ? ` +${distinct.length - 1}` : '';
  return `${(distinct[0] ?? '').slice(0, length - rest.length)}${rest}`;
}
