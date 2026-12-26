import { ContractException } from '../../common/errors';
import { PUTAWAY_LOCATION_MESSAGES, planLinePutaway } from './receipt-putaway-location';
import type { ShopfloorReceiptCreate } from './shopfloor-receipt.service';

type Db = Parameters<typeof planLinePutaway>[0];

describe('planLinePutaway', () => {
  it('도착 위치가 없는 수령(W/O 직접 수령)에 위치를 실으면 400 이고 위치를 찾지도 않는다', async () => {
    const findFirst = jest.fn();
    const db = {
      goods_issue: { findUniqueOrThrow: async () => ({ in_transit: true }) },
      lot: { findMany: async () => [{ lot_id: 7n, plant_id: 1n, item_id: 3n, status_code: 'NORMAL' }] },
      location: { findFirst },
    } as unknown as Db;
    const input = {
      goodsIssueId: 1, workOrderId: 9, receivedAt: '', businessDate: '', occurredAt: '',
      lines: [{ goodsIssueLineId: 1, itemId: 3, lotId: 7, issuedQty: 5, receivedQty: 5, uomId: 1, putawayLocationId: 40 }],
    } satisfies ShopfloorReceiptCreate;

    const thrown = await planLinePutaway(db, input).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(ContractException);
    expect((thrown as ContractException).getResponse()).toMatchObject({
      errors: [{ field: 'lines[0].putawayLocationId', code: 'INVALID', message: PUTAWAY_LOCATION_MESSAGES.noArrival }],
    });
    expect(findFirst).not.toHaveBeenCalled();
  });
});
