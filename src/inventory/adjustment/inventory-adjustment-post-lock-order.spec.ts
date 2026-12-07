import { Prisma } from '@prisma/client';

import { DocumentStateService } from '../../core/document-state';
import { LotHoldService } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { postAdjustment } from './adjustment-posting';
import { InventoryAdjustmentService } from './inventory-adjustment.service';

jest.mock('./adjustment-posting', () => ({ postAdjustment: jest.fn() }));
jest.mock('./count-book-guard', () => ({
  ...jest.requireActual('./count-book-guard'),
  realignStaleDraft: jest.fn(),
  hasApprovalRequest: jest.fn().mockResolvedValue(true),
}));

/**
 * 잠금 순서 — 조정 반영도 재고 복원 반영(`stock-reinstatement-posting`)과 같이 LOT → 잔액 순서로 잠근다(omf-all-around#451).
 * 반대 순서면 같은 LOT 에 둘이 겹칠 때 교착(40P01)으로 한쪽이 500 으로 끝난다.
 */
describe('InventoryAdjustmentService.post — LOT 을 잔액보다 먼저 잠근다', () => {
  it('수량 지정 보류가 걸린 LOT 을 줄이면 `postAdjustment`(잔액 잠금) 전에 LOT 을 잠근다', async () => {
    const order: string[] = [];
    const D = (value: number) => new Prisma.Decimal(value);
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([
        { inventory_adjustment_id: 500n, inventory_adjustment_no: 'IA-1', status_code: 'REGISTERED', version_no: 1 },
      ]),
      inventory_adjustment_line: {
        findMany: jest.fn().mockResolvedValue([{
          inventory_adjustment_line_id: 1n, location_id: 1n, item_id: 1n, lot_id: 7n, adjustment_qty: D(-30),
          uom_id: 3n, quality_status_code: null, inventory_status_code: null, inventory_count_line_id: null,
        }]),
      },
      lot_hold: { findMany: jest.fn().mockResolvedValue([{ lot_id: 7n }]) },
      inventory_balance: { aggregate: jest.fn().mockResolvedValue({ _sum: { on_hand_qty: D(100) } }) },
      inventory_adjustment: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ inventory_adjustment_id: 500n }),
      },
    };
    const holds = new LotHoldService();
    jest.spyOn(holds, 'lockLotsWithin').mockImplementation(async () => {
      order.push('lot');
      return [{ lot_id: 7n }] as never;
    });
    jest.mocked(postAdjustment).mockImplementation(async () => {
      order.push('balance');
      return undefined as never;
    });
    const service = new InventoryAdjustmentService(
      { $transaction: (work: (client: unknown) => Promise<unknown>) => work(tx) } as unknown as PrismaService,
      undefined as never,
      undefined as never,
      undefined as never,
      { assertApproved: jest.fn() } as never,
      new DocumentStateService(),
      holds,
    );

    // 보기 변환은 이 시험의 관심이 아니다 — 잠금 순서만 본다.
    await service.post(500, 1, { businessDate: '2026-12-07', occurredAt: '2026-12-07T01:00:00.000Z' }, 1).catch(() => undefined);

    expect(order).toEqual(['lot', 'balance']);
  });
});
