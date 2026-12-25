import { Prisma } from '@prisma/client';

import { ATTRIBUTION } from './material-return.constants';
import { IssueCandidate, attributionOf, fieldReturnPending, holdingCaps, holdingsOf, issueCandidates, latestWorkOrderIssues, returnableQty } from './return-attribution';

const D = (value: number) => new Prisma.Decimal(value);

function candidate(over: Partial<IssueCandidate> & Pick<IssueCandidate, 'goodsIssueLineId'>): IssueCandidate {
  return {
    lotId: 1n, issuedAt: new Date('2026-11-27T01:00:00Z'), issueQty: D(120), uomId: 9n,
    issueStatusCode: 'POSTED', cancelled: false, requestTypeCode: 'WORK_ORDER',
    workOrderId: 10n, workOrderNo: 'WO-10', sourceWarehouseId: 5n, destinationLocationId: null, transfers: [], returns: [], fieldReturns: [],
    ...over,
  };
}

describe('반납 귀속 규칙(피처 019 R-2)', () => {
  describe('FR-010 가장 최근 W/O 출고 라인', () => {
    it('FR-010 LOT 마다 출고 시각이 가장 늦은 W/O 출고 라인을 고른다', () => {
      const latest = latestWorkOrderIssues([
        candidate({ goodsIssueLineId: 1n, issuedAt: new Date('2026-11-27T01:00:00Z'), workOrderId: 10n }),
        candidate({ goodsIssueLineId: 2n, issuedAt: new Date('2026-11-27T05:00:00Z'), workOrderId: 12n }),
        candidate({ goodsIssueLineId: 3n, lotId: 2n, workOrderId: 11n }),
      ]);
      expect(latest.get(1n)?.goodsIssueLineId).toBe(2n);
      expect(latest.get(1n)?.workOrderId).toBe(12n);
      expect(latest.get(2n)?.workOrderId).toBe(11n);
    });

    it('FR-010 출고 시각이 같으면 라인 id 가 늦은 것이다', () => {
      const latest = latestWorkOrderIssues([
        candidate({ goodsIssueLineId: 7n, workOrderId: 12n }),
        candidate({ goodsIssueLineId: 4n, workOrderId: 10n }),
      ]);
      expect(latest.get(1n)?.goodsIssueLineId).toBe(7n);
    });

    it('FR-010 취소된 출고·전기 전 출고는 빼고 그 앞의 W/O 출고가 남는다', () => {
      const latest = latestWorkOrderIssues([
        candidate({ goodsIssueLineId: 1n, workOrderId: 10n }),
        candidate({ goodsIssueLineId: 2n, issuedAt: new Date('2026-11-28T00:00:00Z'), workOrderId: 12n, cancelled: true }),
        candidate({ goodsIssueLineId: 3n, issuedAt: new Date('2026-11-28T01:00:00Z'), workOrderId: 13n, issueStatusCode: 'REGISTERED' }),
      ]);
      expect(latest.get(1n)?.workOrderId).toBe(10n);
    });

    it('FR-010 W/O 경로가 아닌 출고(보충 이동·피킹 없는 출고)는 무시한다', () => {
      const latest = latestWorkOrderIssues([
        candidate({ goodsIssueLineId: 1n, workOrderId: 10n }),
        candidate({ goodsIssueLineId: 2n, issuedAt: new Date('2026-11-28T00:00:00Z'), requestTypeCode: 'REPLENISHMENT', workOrderId: null }),
        candidate({ goodsIssueLineId: 3n, issuedAt: new Date('2026-11-28T01:00:00Z'), requestTypeCode: null, workOrderId: null }),
      ]);
      expect(latest.get(1n)?.goodsIssueLineId).toBe(1n);
    });

    it('FR-003 W/O 출고 이력이 없는 LOT 은 결과에 없다', () => {
      const latest = latestWorkOrderIssues([candidate({ goodsIssueLineId: 1n, requestTypeCode: 'REPLENISHMENT', workOrderId: null })]);
      expect(latest.has(1n)).toBe(false);
    });
  });

  describe('지금 가진 W/O(W/O 자재 넘김 · #489)', () => {
    const at = (h: number) => new Date(`2026-11-27T0${h}:00:00Z`);
    const transfer = (from: bigint, to: bigint, qty: number, h: number) => ({ fromWorkOrderId: from, toWorkOrderId: to, toWorkOrderNo: `WO-${to}`, qty: D(qty), at: at(h) });
    const only = (over: Partial<IssueCandidate>) => [...latestWorkOrderIssues([candidate({ goodsIssueLineId: 1n, ...over })]).values()][0];

    it('넘기지 않았으면 출고 W/O 가 출고량만큼 가진다', () => {
      expect(holdingsOf(only({}))).toEqual([{ workOrderId: 10n, workOrderNo: 'WO-10', qty: D(120), since: new Date('2026-11-27T01:00:00Z') }]);
    });

    it('일부만 넘기면 보낸 W/O 와 받은 W/O 가 함께 가진다 — 늦게 받은 W/O 가 앞, 출고 W/O 가 맨 뒤', () => {
      const issue = only({ transfers: [transfer(10n, 20n, 30, 3), transfer(20n, 30n, 5, 4)] });
      expect(holdingsOf(issue).map((h) => [h.workOrderId, h.qty.toNumber()])).toEqual([[30n, 5], [20n, 25], [10n, 90]]);
    });

    it('다 넘긴 W/O 는 빠진다', () => {
      expect(holdingsOf(only({ transfers: [transfer(10n, 20n, 120, 3)] })).map((h) => h.workOrderId)).toEqual([20n]);
    });

    it('W/O 마다 상한 = 가진 양 − 그 W/O 귀속 반납, 최종 마감 W/O 는 귀속 없음 반납도 뺀다', () => {
      const issue = only({
        transfers: [transfer(10n, 20n, 20, 3)],
        returns: [{ workOrderId: 10n, qty: D(30) }, { workOrderId: 20n, qty: D(5) }, { workOrderId: null, qty: D(4) }],
      });
      const caps = (finalized: bigint[]) => holdingCaps(issue, holdingsOf(issue), new Set(finalized)).map((c) => [c.holding.workOrderId, c.cap.toNumber()]);
      expect(caps([])).toEqual([[20n, 15], [10n, 66]]);
      expect(caps([20n])).toEqual([[20n, 11], [10n, 70]]);
      // 둘 다 최종 마감이어도 귀속 없음 반납 4 는 한 번만 뺀다 — 늦게 받은 W/O 부터 진다.
      expect(caps([20n, 10n])).toEqual([[20n, 11], [10n, 70]]);
    });

    it('귀속 없음 반납은 마감 W/O 가 가진 몫까지만 지고 남는 것은 다음 마감 W/O 가 진다', () => {
      const issue = only({
        transfers: [transfer(10n, 20n, 20, 3)],
        returns: [{ workOrderId: 20n, qty: D(5) }, { workOrderId: null, qty: D(25) }],
      });
      const caps = holdingCaps(issue, holdingsOf(issue), new Set([20n, 10n])).map((c) => [c.holding.workOrderId, c.cap.toNumber()]);
      expect(caps).toEqual([[20n, 0], [10n, 90]]);
      // 품목 여지도 떠안은 양만 뺀다(`return-room-load` held) — 25 를 15 · 10 으로 나눠 진다.
      expect(holdingCaps(issue, holdingsOf(issue), new Set([20n, 10n])).map((c) => [c.holding.workOrderId, c.absorbed.toNumber()])).toEqual([[20n, 15], [10n, 10]]);
    });
  });

  describe('FR-003 반납 가능 양', () => {
    it('FR-003 출고 라인 수량 − 그 라인에 귀속된 반납 합', () => {
      expect(returnableQty(D(120), D(20)).toNumber()).toBe(100);
    });

    it('FR-003 0 아래로 내려가지 않는다', () => {
      expect(returnableQty(D(120), D(130)).toNumber()).toBe(0);
    });
  });

  describe('FR-011 귀속', () => {
    it('FR-010 최종 마감이 아니면 그 W/O 에 자동 귀속(AUTO_LATEST_ISSUE)', () => {
      expect(attributionOf(10n, false, false)).toEqual({ workOrderId: 10n, attributionCode: ATTRIBUTION.AUTO_LATEST_ISSUE });
    });

    it('FR-016 W/O 로 찾기로 고른 줄은 WORK_ORDER_PICKED', () => {
      expect(attributionOf(10n, false, true)).toEqual({ workOrderId: 10n, attributionCode: ATTRIBUTION.WORK_ORDER_PICKED });
    });

    it('FR-011 그 W/O 가 최종 마감이면 귀속 없음(NONE_FINALIZED · W/O null) — 고른 줄도 같다', () => {
      expect(attributionOf(10n, true, false)).toEqual({ workOrderId: null, attributionCode: ATTRIBUTION.NONE_FINALIZED });
      expect(attributionOf(10n, true, true)).toEqual({ workOrderId: null, attributionCode: ATTRIBUTION.NONE_FINALIZED });
    });
  });

  it('#1855 취소한 반납과 재출고 전 기록은 빼고 남은 기록이 없으면 0 이다', async () => {
    const query = jest.fn().mockResolvedValueOnce([{
      goods_issue_line_id: 1n, lot_id: 2n, issue_qty: D(20), issue_created_at: new Date(2),
    }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([
      { lot_id: 2n, work_order_id: 10n, qty: D(9), created_at: new Date(1) },
    ]);
    const [issue] = await issueCandidates({ $queryRaw: query }, [2n]);
    expect(query.mock.calls[3][0].join('?')).toContain("f.kind_code = 'FIELD_RETURN' AND f.cancelled_at IS NULL");
    expect(fieldReturnPending(issue).toNumber()).toBe(0);
  });

  it('#1855 부분 입고한 두 W/O 의 잔량을 더하고 자동 반납은 차감하지 않는다', () => {
    const issue = candidate({
      goodsIssueLineId: 1n,
      fieldReturns: [{ workOrderId: 10n, qty: D(8) }, { workOrderId: 11n, qty: D(7) }],
      returns: [{ workOrderId: 10n, qty: D(4), autoQty: D(1) }, { workOrderId: 11n, qty: D(2) }],
    });
    expect(fieldReturnPending(issue).toNumber()).toBe(10);
    expect(fieldReturnPending(issue, 10n).toNumber()).toBe(5);
  });

  describe('#514 현장 반납이 남은 W/O', () => {
    it('현장 반납 − 그 W/O 귀속 창고 반납이고, 다 붙었거나 넘쳤으면 0 이다', () => {
      const issue = candidate({
        goodsIssueLineId: 1n,
        fieldReturns: [{ workOrderId: 10n, qty: D(3560) }, { workOrderId: 12n, qty: D(5) }],
        returns: [{ workOrderId: 10n, qty: D(1000) }, { workOrderId: 12n, qty: D(9) }, { workOrderId: null, qty: D(50) }],
      });
      expect(fieldReturnPending(issue).toNumber()).toBe(2560);
      expect(fieldReturnPending(issue, 10n).toNumber()).toBe(2560);
      expect(fieldReturnPending(issue, 12n).toNumber()).toBe(0);
      expect(fieldReturnPending(issue, 99n).toNumber()).toBe(0);
    });
  });
});
