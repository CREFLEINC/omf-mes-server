import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';

/**
 * 수불 이력 정렬(`sort`) — 영업일 · 발생 일시, 방향은 `,asc` · `,desc`(omf-all-around#379 · 머리글로 오름 · 내림을 바꾼다).
 * 열만 주거나 아예 없으면 내림차순(최신 먼저) — 종전 고정 순서다.
 *
 * ⛔ 마지막 축은 늘 거래 id 다. 같은 영업일 · 같은 시각이 여럿이면 쪽을 넘길 때 행이 겹치거나 빠진다.
 */
const SORTS = [
  'businessDate',
  'businessDate,asc',
  'businessDate,desc',
  'occurredAt',
  'occurredAt,asc',
  'occurredAt,desc',
] as const;

export interface TransactionSort {
  field: 'businessDate' | 'occurredAt';
  direction: Prisma.SortOrder;
}

export function assertTransactionSort(value: string | undefined): TransactionSort {
  if (value === undefined || value === '') return { field: 'businessDate', direction: 'desc' };
  if ((SORTS as readonly string[]).includes(value)) {
    const [field, direction] = value.split(',');
    return {
      field: field as TransactionSort['field'],
      direction: direction === 'asc' ? 'asc' : 'desc',
    };
  }
  throw new ContractException(HttpStatus.BAD_REQUEST, [
    { scope: 'field', field: 'sort', code: ERROR_CODE.INVALID, message: `${SORTS.join(' · ')} 중 하나입니다.` },
  ]);
}

export function transactionOrderBy(sort: TransactionSort): Prisma.inventory_transactionOrderByWithRelationInput[] {
  const { direction } = sort;
  return sort.field === 'occurredAt'
    ? [{ occurred_at: direction }, { inventory_transaction_id: direction }]
    : [{ business_date: direction }, { inventory_transaction_id: direction }];
}
