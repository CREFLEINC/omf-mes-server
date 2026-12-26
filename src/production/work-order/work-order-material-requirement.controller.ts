import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { PrismaService } from '../../prisma/prisma.service';
import { WorkOrderMaterialRequirementGroup, releaseMaterialPreviews } from './release-material-preview';

/** 배포 확인 화면이 고른 W/O 들의 자재 소요를 한 번에(사용자 결정 2026-12-26) — `work-orders/:workOrderId` 와 경로가 겹치지 않게 따로 둔다. */
@Controller('production/work-order-material-requirements')
export class WorkOrderMaterialRequirementController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @Contract('GET /production/work-order-material-requirements')
  list(@Query() query: { workOrderIds: number[] }): Promise<{ items: WorkOrderMaterialRequirementGroup[] }> {
    return releaseMaterialPreviews(this.prisma, query.workOrderIds);
  }
}
