import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { WAREHOUSE_WHOLE } from '../../common/master';
import { assertBranchEmpty, branchIds } from './location-hierarchy';

/**
 * 위치를 끄거나 지울 수 있는가 — 그 위치와 밑의 위치 전부를 돌려준다. 닫힌 위치는 재고를 받지 않으므로(`closed-location.ts`)
 * 재고가 있거나 앞으로 들어올 자리면 막는다. 재고 쓰기를 잠근 뒤 검사해 입고와 서로 앞지르지 않는다.
 */
export async function closableBranch(tx: Prisma.TransactionClient, locationId: number): Promise<bigint[]> {
  await tx.$executeRaw`LOCK TABLE inventory.inventory_balance IN SHARE ROW EXCLUSIVE MODE`;
  const branch = await branchIds(tx, locationId);
  await assertBranchEmpty(tx, branch);
  const defaults = [{ default_fg_location_id: { in: branch } }, { default_scrap_location_id: { in: branch } }];
  const line = await tx.production_line.findFirst({ where: { OR: defaults }, select: { line_code: true } });
  if (line !== null) throw locked(`라인 ${line.line_code} 의 기본 입고 위치라 끄거나 지울 수 없습니다 — 라인 설정을 먼저 바꿉니다.`);
  const workOrder = await tx.work_order.findFirst({
    where: { OR: [...defaults, { in_process_location_id: { in: branch } }], status_code: { notIn: ['CANCELLED', 'CLOSED'] } },
    select: { work_order_no: true },
  });
  if (workOrder !== null) throw locked(`끝나지 않은 작업지시 ${workOrder.work_order_no} 의 입고 위치라 끄거나 지울 수 없습니다.`);
  return branch;
}

/** 닫은 «뒤에» 부른다 — 재고를 받을 위치(사람이 만든 위치나 「창고 전체」)가 하나도 없으면 실적·보충·반납이 갈 곳이 없다. */
export async function assertArrivalRemains(tx: Prisma.TransactionClient, locationId: number): Promise<void> {
  const open = await tx.location.findFirst({
    where: {
      warehouse: { location: { some: { location_id: locationId } } }, is_active: true,
      OR: [{ system_role_code: null }, { system_role_code: WAREHOUSE_WHOLE }],
    },
    select: { location_id: true },
  });
  if (open === null) throw locked('창고에 재고를 받을 위치가 하나도 남지 않습니다 — 「창고 전체」를 켜거나 다른 위치를 먼저 만듭니다.');
}

export const locked = (message: string): ContractException =>
  new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
