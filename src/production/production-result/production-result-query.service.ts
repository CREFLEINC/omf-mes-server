import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { PagedResponse, pageRequest, pagedResponse } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { ACTIVE_RESULT_WHERE } from '../work-order/work-order-progress';
import { ProductionResultView, loadLotAllocations, productionResultView } from './production-result-view';
import { loadDefects } from './result-defect';
import { loadAllocations } from './worker-allocation';

/** 계약 질의 전건 — 필수는 하나도 없다. 형·기본값은 `@Contract` 가드가 이미 맞춰 둔다. */
export interface ProductionResultListQuery {
  /** 정정 체인의 끝(아무도 정정하지 않은 실적)만 — POP 정정 화면이 W/O 실적을 끝까지 읽지 않게. */
  latestOnly?: boolean | string;
  workOrderId?: number;
  workSessionId?: number;
  shiftId?: number;
  equipmentId?: number;
  occurredFrom?: string;
  occurredTo?: string;
  page?: number;
  size?: number;
}

/**
 * 정렬 키가 계약에 **없다** ⇒ 서버가 고정한다. 동률은 PK 로 닫아 쪽 경계가 흔들리지 않게
 * 한다(형제 `buildOrderBy` 선례). 정렬 질의를 안 받으므로 400 갈래가 없다.
 */
export const PRODUCTION_RESULT_ORDER_BY: Prisma.production_resultOrderByWithRelationInput[] = [
  { occurred_at: 'desc' },
  { production_result_id: 'desc' },
];

/**
 * 질의 6개 → Prisma where(순수 함수). 값이 없는 질의는 **키를 안 넣는다**.
 * ⛔ 기간을 강제하지 않는다 — 계약이 `occurredFrom`·`occurredTo` 를 required 로 적지 않았다
 *    (감사 조회가 아니다). 둘 다 비면 `occurred_at` 조건 자체가 없다.
 * `occurredTo` 는 반열림(`lt`) — 이 쌍의 description 은 비어 있으나 공유계약 L-3(date-time 축은
 *    From 이상 · To 미만 · 「그날까지」는 익일 00:00)이 정본이고 형제 목록 6곳이 같다.
 * ⛔ 기본은 정정본을 거르지 않는다 — 원본·정정본이 목록에 «둘 다» 보여야 한다(§7-1). `latestOnly` 면 누계와 같은
 *    잎 규칙(`ACTIVE_RESULT_WHERE`)으로 정정된 실적을 뺀다.
 */
export function buildProductionResultWhere(query: ProductionResultListQuery): Prisma.production_resultWhereInput {
  const occurredAt = {
    ...(query.occurredFrom === undefined ? {} : { gte: new Date(query.occurredFrom) }),
    ...(query.occurredTo === undefined ? {} : { lt: new Date(query.occurredTo) }),
  };
  const latestOnly = query.latestOnly === true || query.latestOnly === 'true';
  return {
    ...(latestOnly ? ACTIVE_RESULT_WHERE : {}),
    ...(query.workOrderId === undefined ? {} : { work_order_id: query.workOrderId }),
    ...(query.workSessionId === undefined ? {} : { work_session_id: query.workSessionId }),
    ...(query.shiftId === undefined ? {} : { shift_id: query.shiftId }),
    ...(query.equipmentId === undefined ? {} : { equipment_id: query.equipmentId }),
    ...(Object.keys(occurredAt).length === 0 ? {} : { occurred_at: occurredAt }),
  };
}

/** 조회 2건 — 목록 GET · 단건 GET(I-7 PR ①). ⛔ ETag 를 싣지 않는다(계약 미선언). */
@Injectable()
export class ProductionResultQueryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ProductionResultListQuery): Promise<PagedResponse<ProductionResultView>> {
    const page = pageRequest(query);
    const where = buildProductionResultWhere(query);
    const [rows, total] = await Promise.all([
      this.prisma.production_result.findMany({ where, orderBy: PRODUCTION_RESULT_ORDER_BY, skip: page.skip, take: page.take }),
      this.prisma.production_result.count({ where }),
    ]);
    const ids = rows.map((row) => row.production_result_id);
    const [allocations, defects, lots] = await Promise.all([
      loadAllocations(this.prisma, ids), loadDefects(this.prisma, ids), loadLotAllocations(this.prisma, ids),
    ]);
    const views = rows.map((row) => productionResultView(
      row, allocations.get(row.production_result_id) ?? [], defects.get(row.production_result_id) ?? [], lots.get(row.production_result_id) ?? [],
    ));
    return pagedResponse(views, total, page);
  }

  async detail(productionResultId: number): Promise<ProductionResultView> {
    const row = await this.prisma.production_result.findUnique({
      where: { production_result_id: BigInt(productionResultId) },
    });
    if (row === null) throw new NotFoundException('없는 생산 실적입니다.');
    const ids = [row.production_result_id];
    const [allocations, defects, lots] = await Promise.all([
      loadAllocations(this.prisma, ids), loadDefects(this.prisma, ids), loadLotAllocations(this.prisma, ids),
    ]);
    return productionResultView(
      row, allocations.get(row.production_result_id) ?? [], defects.get(row.production_result_id) ?? [], lots.get(row.production_result_id) ?? [],
    );
  }
}
