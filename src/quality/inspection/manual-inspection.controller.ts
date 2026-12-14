import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { InspectionRequestDetailView, InspectionRequestService } from './inspection-request.service';
import { InspectionRequestManualCreate } from './manual-inspection-input';
import { ManualInspectionService } from './manual-inspection.service';

/**
 * 검사 수동 등록(사용자 결정 2026-12-15). 컬렉션 액션이라 접두어를 `quality` 에 둔다(`inspection-plans:readiness` 와 같은 이유).
 * 응답은 상세 조회와 같은 모양이라 커밋 뒤 상세를 다시 읽어 낸다(재전송도 지금 상세).
 */
@Controller('quality')
export class ManualInspectionController {
  constructor(private readonly manual: ManualInspectionService, private readonly requests: InspectionRequestService) {}

  @Post('inspection-requests\\:manual')
  @Contract('POST /quality/inspection-requests:manual')
  @HttpCode(HttpStatus.CREATED)
  async create(@Req() request: Request, @Body() body: InspectionRequestManualCreate): Promise<InspectionRequestDetailView> {
    const context = idempotencyContextOf(request, HttpStatus.CREATED, FAMILY_CONFLICT_CODE);
    const { inspectionRequestId } = await this.manual.create(request, context, body);
    return this.requests.detail(inspectionRequestId);
  }
}
