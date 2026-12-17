import type { Prisma } from '@prisma/client';

import { CONSUMPTION_TYPE_CANCEL } from '../../core/lot/counted-consumption';
import { CONSUMPTION_STATUS } from '../material-consumption/material-consumption.constants';

/** 이 W/O 들에 취소하지 않은 투입(자재·반제품)이 있나 — W/O 취소와 편성 수정이 같은 기준으로 막는다. */
export async function hasLiveInputs(db: Pick<Prisma.TransactionClient, 'material_consumption'>, workOrderIds: readonly bigint[]): Promise<boolean> {
  if (workOrderIds.length === 0) return false;
  const inputs = await db.material_consumption.count({
    where: { work_order_id: { in: [...workOrderIds] }, status_code: CONSUMPTION_STATUS, NOT: { consumption_type_code: CONSUMPTION_TYPE_CANCEL } },
  });
  return inputs > 0;
}
