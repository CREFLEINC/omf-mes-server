import { Prisma } from '@prisma/client';

import { itemPackages } from '../../core/material-issue/package-rounding';
import { goodsIssueLineView, type GoodsIssueLineRow } from './goods-issue-view';
import { bagPieces, planPieces, type IssueSplitInput } from './issue-split';

jest.mock('../../core/material-issue/package-rounding', () => ({ itemPackages: jest.fn() }));

const d = (value: number) => new Prisma.Decimal(value);
const nums = (pieces: Prisma.Decimal[]) => pieces.map((piece) => piece.toNumber());

describe('소포장 조각 나누기', () => {
  it('소포장 크기 조각과 나머지 한 조각', () => {
    expect(nums(bagPieces(d(250), d(100)))).toEqual([100, 100, 50]);
  });

  it('배수면 나머지가 없다', () => {
    expect(nums(bagPieces(d(300), d(100)))).toEqual([100, 100, 100]);
  });

  it('소포장보다 작으면 한 조각', () => {
    expect(nums(bagPieces(d(40), d(100)))).toEqual([40]);
  });

  it('소수 소포장', () => {
    expect(nums(bagPieces(d(1.3), d(0.5)))).toEqual([0.5, 0.5, 0.3]);
  });
});

describe('출고 분할 계획', () => {
  const UOM = 7n;
  const ITEM = 3n;
  const LOT = 11n;

  /** LOT 재고 `onHand` 중 `issueQty` 를 낼 때의 계획. `bag` 은 LOT 봉지 크기, `master` 는 품목 소포장 크기. */
  async function plan(opts: { onHand: number; issueQty: number; bag?: number; master?: number; source?: string; sourceId?: bigint; pickingLineId?: bigint }) {
    jest.mocked(itemPackages).mockResolvedValue(
      new Map(opts.master === undefined ? [] : [[ITEM, { size: d(opts.master), stockUomId: UOM, packageUomId: 9n }]]),
    );
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ lot_id: LOT, on_hand: d(opts.onHand) }]),
      lot: {
        findMany: jest.fn().mockResolvedValue([{
          lot_id: LOT, lot_type_code: 'MATERIAL', source_type_code: opts.source ?? 'INBOUND_RECEIPT', source_id: opts.sourceId ?? null, uom_id: UOM,
          package_uom_id: opts.bag === undefined ? null : 9n, qty_per_package: opts.bag === undefined ? null : d(opts.bag),
        }]),
      },
    };
    const input = {
      lines: [{ goodsIssueLineId: 1n, itemId: ITEM, lotId: LOT, issueQty: d(opts.issueQty), uomId: UOM, sourceLocationId: 5n, pickingLineId: opts.pickingLineId ?? null }],
      businessDate: '2026-12-21',
    } as unknown as IssueSplitInput;
    const plans = await planPieces(tx as unknown as Prisma.TransactionClient, input);
    return plans.get(0)?.map((piece) => ({ qty: piece.qty.toNumber(), packaged: piece.packaging !== null }));
  }

  it.each([
    ['LOT 봉지', { bag: 1 }],
    ['품목 소포장', { master: 1 }],
  ])('소포장이 기본 단위 1개면 소포장이 없는 것으로 본다 — 부분 출고는 묶음 한 조각 (%s)', async (_label, size) => {
    expect(await plan({ onHand: 100, issueQty: 40, ...size })).toEqual([{ qty: 40, packaged: false }]);
  });

  it.each([
    ['LOT 봉지', { bag: 1 }],
    ['품목 소포장', { master: 1 }],
  ])('소포장이 기본 단위 1개인 LOT 을 통째로 내면 나누지 않는다 (%s)', async (_label, size) => {
    expect(await plan({ onHand: 40, issueQty: 40, ...size })).toBeUndefined();
  });

  it('피킹 때 나눈 봉지는 그 피킹 라인으로 낼 때 다시 나누지 않는다', async () => {
    // 지금 규칙이면 봉지 10 셋으로 나뉠 자리다.
    expect(await plan({ onHand: 30, issueQty: 30, bag: 10, source: 'INBOUND_RECEIPT' })).toHaveLength(3);
    expect(await plan({ onHand: 30, issueQty: 30, bag: 10, source: 'PICKING_SPLIT', sourceId: 70n, pickingLineId: 70n })).toBeUndefined();
  });

  it('닫힌 피킹에서 선반에 남은 봉지를 다른 라인이 일부만 내면 여느 LOT 처럼 나눈다', async () => {
    expect(await plan({ onHand: 30, issueQty: 10, source: 'PICKING_SPLIT', sourceId: 70n, pickingLineId: 80n })).toEqual([{ qty: 10, packaged: false }]);
  });

  it('봉지를 낸 줄의 splitFromLotId 는 원래 상자 LOT 이다', () => {
    const row = {
      goods_issue_line_id: 500n, goods_issue_id: 50n, line_no: 1, picking_line_id: 70n, item_id: ITEM, lot_id: 12n,
      issue_qty: d(30), uom_id: UOM, source_location_id: 5n, inventory_transaction_line_id: null,
      // 출고 취소로 새 피킹 라인(71)에 옮겨 간 봉지 — 원천 id 가 이 출고 라인과 달라도 상자를 가리킨다.
      lot: { lot_no: 'BOX-S1', source_type_code: 'PICKING_SPLIT', source_id: 71n, parent_lot_id: LOT, parent_lot: { lot_no: 'BOX' } },
    } as unknown as GoodsIssueLineRow;
    expect(goodsIssueLineView(row)).toEqual(expect.objectContaining({ lotId: 12, splitFromLotId: Number(LOT), splitFromLotNo: 'BOX' }));
  });
});
