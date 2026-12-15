import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';

/**
 * ERP W/O 목록 정렬(`sort`) — 축은 계획 시작일 하나다. ERP W/O 는 납기 없이 계획 시작일만 와서 시작일이 먼저다(사용자 결정
 * 2026-10-20). 방향은 시작일에만 건다 — 같은 날은 늘 납기 → id 오름차순이고(사용자 요청 2026-11-27), 시작일이 없는
 * 테스트용 등록분(P-30)은 방향과 상관없이 맨 뒤다.
 */
export type ProductionOrderSort = { key: 'plannedStartDate' | 'receivedAt'; direction: 'asc' | 'desc' };

const SORTS = ['plannedStartDate', 'plannedStartDate,asc', 'plannedStartDate,desc', 'receivedAt,asc', 'receivedAt,desc'] as const;

/** 없거나 방향을 빼면 계획 시작일 asc — 지금까지의 고정 순서다. */
export function assertSort(value: string | undefined): ProductionOrderSort {
  if (value === undefined) return { key: 'plannedStartDate', direction: 'asc' };
  if ((SORTS as readonly string[]).includes(value)) {
    return {
      key: value.startsWith('receivedAt') ? 'receivedAt' : 'plannedStartDate',
      direction: value.endsWith(',desc') ? 'desc' : 'asc',
    };
  }
  throw new ContractException(HttpStatus.BAD_REQUEST, [{
    scope: 'field', field: 'sort', code: ERROR_CODE.INVALID,
    message: `${SORTS.join(' · ')} 중 하나입니다.`,
  }]);
}

/** 수신순(점검 7)은 MES 가 처음 받은 시각(`created_at`) — 같은 시각은 id 가 같은 방향으로 가른다. */
export function orderByOf(sort: ProductionOrderSort): Prisma.production_orderOrderByWithRelationInput[] {
  if (sort.key === 'receivedAt') return [{ created_at: sort.direction }, { production_order_id: sort.direction }];
  return [
    { planned_start_date: { sort: sort.direction, nulls: 'last' } },
    { due_date: { sort: 'asc', nulls: 'last' } },
    { production_order_id: 'asc' },
  ];
}

/** `orderByOf` 의 SQL 판 — `listBySql` 의 `o` 별칭에 건다. ⛔ 둘을 함께 고친다. */
export function orderSqlOf(sort: ProductionOrderSort): Prisma.Sql {
  const direction = sort.direction === 'desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  if (sort.key === 'receivedAt') return Prisma.sql`ORDER BY o.created_at ${direction}, o.production_order_id ${direction}`;
  return Prisma.sql`ORDER BY o.planned_start_date ${direction} NULLS LAST, o.due_date ASC NULLS LAST, o.production_order_id ASC`;
}
