import type { OqcLotStatus } from '../../quality/inspection/oqc-lot-result';
import { blockerSummary, completionBlockers, isQualityBlocked } from './shipment-completion-rules';

const line = (lineNo: number, allocatedQty: number, pickedQty: number, salesOrderLineCancelled = false) =>
  ({ lineNo, allocatedQty, pickedQty, salesOrderLineCancelled });
const lot = (lotNo: string, oqcLotStatus: OqcLotStatus | null, qualityBlocked = false) => ({ lotNo, oqcLotStatus, qualityBlocked });

describe('completionBlockers — 출하 완료 관문(FR-016)', () => {
  it('US1-3 피킹이 목표 이상이고 LOT 이 모두 합격·검사 불필요·생략이면 막는 이유가 없다', () => {
    expect(completionBlockers({
      completed: false,
      lines: [line(1, 100, 110), line(2, 50, 50)],
      lots: [lot('L1', 'ACCEPTED'), lot('L2', 'NOT_REQUIRED'), lot('L3', 'SKIPPED')],
    })).toEqual([]);
  });

  it('US1-7·US1-4·US2-5 피킹 부족·미검사·불합격·보류를 라인·LOT 마다 낸다', () => {
    expect(completionBlockers({
      completed: false,
      lines: [line(1, 100, 80), line(2, 50, 50)],
      lots: [lot('L1', 'NOT_INSPECTED'), lot('L2', 'REJECTED'), lot('L3', 'HELD')],
    })).toEqual([
      { code: 'PICKING_SHORT', lineNo: 1 },
      { code: 'NOT_INSPECTED', lotNo: 'L1' }, { code: 'REJECTED', lotNo: 'L2' }, { code: 'HELD', lotNo: 'L3' },
    ]);
  });

  it('Q21 수주 라인이 취소됐으면 막는다(담당자에게 문의)', () => {
    expect(completionBlockers({ completed: false, lines: [line(1, 10, 10, true)], lots: [lot('L1', 'ACCEPTED')] }))
      .toEqual([{ code: 'SALES_ORDER_LINE_CANCELLED', lineNo: 1 }]);
  });

  it('US1-6 이미 완료면 그 이유 하나뿐이다 · LOT 이 하나도 없으면 피킹 부족이다', () => {
    expect(completionBlockers({ completed: true, lines: [line(1, 100, 0)], lots: [] })).toEqual([{ code: 'ALREADY_COMPLETED' }]);
    expect(completionBlockers({ completed: false, lines: [line(1, 0, 0)], lots: [] })).toEqual([{ code: 'PICKING_SHORT' }]);
  });

  it('US3-3·Q10 피킹 부족은 줄 출고 창고 이름을 함께 싣는다(「피킹 부족: 라인 n(창고 …)」) — 창고 없는 옛 줄은 싣지 않는다', () => {
    expect(completionBlockers({
      completed: false,
      lines: [{ ...line(1, 10, 10), warehouseName: '창고A' }, { ...line(2, 5, 0), warehouseName: '창고B' }, line(3, 5, 0)],
      lots: [lot('L1', 'ACCEPTED')],
    })).toEqual([{ code: 'PICKING_SHORT', lineNo: 2, warehouseName: '창고B' }, { code: 'PICKING_SHORT', lineNo: 3 }]);
  });

  it('Q1 피킹 뒤 품질 보류·불량이 된 LOT 은 OQC 판정과 따로 LOT_ON_HOLD 를 낸다 — OQC 보류(HELD)와 겹치면 둘 다 낸다', () => {
    expect(completionBlockers({
      completed: false,
      lines: [line(1, 30, 30)],
      lots: [lot('L1', 'ACCEPTED', true), lot('L2', 'NOT_REQUIRED', true), lot('L3', 'HELD', true), lot('L4', 'ACCEPTED')],
    })).toEqual([
      { code: 'LOT_ON_HOLD', lotNo: 'L1' }, { code: 'LOT_ON_HOLD', lotNo: 'L2' },
      { code: 'HELD', lotNo: 'L3' }, { code: 'LOT_ON_HOLD', lotNo: 'L3' },
    ]);
  });

  it('Q1 열린 보류가 있거나 품질 상태가 정상이 아니면(검사 대기·불량·폐기) 품질로 막힌 LOT 이다', () => {
    expect(isQualityBlocked({ statusCode: 'NORMAL', openHoldCount: 0 })).toBe(false);
    expect(isQualityBlocked({ statusCode: 'NORMAL', openHoldCount: 1 })).toBe(true);
    expect(['INSPECTION_PENDING', 'DEFECTIVE', 'SCRAPPED'].map((statusCode) => isQualityBlocked({ statusCode, openHoldCount: 0 })))
      .toEqual([true, true, true]);
  });

  it('목록 요약은 이유 코드별 수다', () => {
    expect(blockerSummary([{ code: 'NOT_INSPECTED', lotNo: 'a' }, { code: 'NOT_INSPECTED', lotNo: 'b' }, { code: 'PICKING_SHORT', lineNo: 1 }]))
      .toEqual({ NOT_INSPECTED: 2, PICKING_SHORT: 1 });
  });
});
