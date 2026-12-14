import { ConflictException, ContractException } from '../../../common/errors';

import type { CloseAdjustmentCreate } from './close-adjustment.service';

/** 계약 `WorkOrderCloseAdjustmentBatchCreate` — 채움·투입 확인 줄들과 채움 원장 업무일. */
export interface CloseAdjustmentBatch {
  items: Pick<CloseAdjustmentCreate, 'kind' | 'lotId' | 'qty' | 'reason' | 'balanceId' | 'stockUnconfirmed'>[];
  businessDate?: string;
}

/** 일괄 등록 줄의 오류에 몇 번째 줄인지 붙인다 — 400 은 field 앞에 `items[i].`, 409 는 meta.itemIndex. */
export async function atLine<T>(index: number, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ContractException) {
      throw new ContractException(error.getStatus(), error.errors.map((item) => (item.field === undefined ? item : { ...item, field: `items[${index}].${item.field}` })), error.extra);
    }
    if (error instanceof ConflictException) {
      const { conflictCause, message, ...extra } = error.conflict;
      throw new ConflictException(conflictCause ?? null, message, { ...extra, meta: { ...extra.meta, itemIndex: index } });
    }
    throw error;
  }
}
