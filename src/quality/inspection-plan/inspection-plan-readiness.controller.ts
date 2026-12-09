import { Controller, Get, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { Contract } from '../../common/contract';
import { InspectionPlanReadiness, inspectionPlanReadiness } from '../../core/quality/inspection-plan-version';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * 출하작업지시 편성 전 「OQC 검사 생략」 안내(사용자 결정 2026-12-09). 권한은 W-04-01 — 검사기준 화면 권한이 없는
 * 영업·출하 담당이 부른다. 컬렉션 액션이라 접두어를 `quality` 에 둔다(`inspection-plans:import` 와 같은 이유).
 */
@Controller('quality')
export class InspectionPlanReadinessController {
  constructor(private readonly prisma: PrismaService) {}

  /** 형·개수·날짜 형식·유형(OQC)은 가드가 계약대로 본 값이다. */
  @Get('inspection-plans\\:readiness')
  @Contract('GET /quality/inspection-plans:readiness')
  async list(
    @Query('inspectionTypeCode') inspectionTypeCode: string,
    @Query('itemIds') itemIds: number[],
    @Query('effectiveDate') effectiveDate: string,
  ): Promise<{ items: { itemId: number; readinessCode: InspectionPlanReadiness }[] }> {
    const tx = this.prisma as unknown as Prisma.TransactionClient;
    const items = [];
    // 차례로 묻는다 — 200개를 한꺼번에 띄우면 커넥션 풀을 혼자 다 잡는다.
    for (const itemId of new Set(itemIds)) {
      items.push({ itemId, readinessCode: await inspectionPlanReadiness(tx, inspectionTypeCode, itemId, effectiveDate) });
    }
    return { items };
  }
}
