import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { InspectionRequestPlanService } from './inspection-request-plan.service';

@Controller('quality/inspection-requests')
export class InspectionRequestPlanController {
  constructor(private readonly plans: InspectionRequestPlanService, private readonly idempotency: IdempotencyService) {}

  @Get(':inspectionRequestId/plan-update')
  @Contract('GET /quality/inspection-requests/{inspectionRequestId}/plan-update')
  check(@Param('inspectionRequestId', ParseIntPipe) id: number) { return this.plans.check(id); }

  @Post(':inspectionRequestId\\:apply-latest-plan')
  @HttpCode(HttpStatus.OK)
  @Contract('POST /quality/inspection-requests/{inspectionRequestId}:apply-latest-plan')
  async apply(@Req() request: Request, @Param('inspectionRequestId', ParseIntPipe) id: number,
    @Body() body: { versionNo: number; inspectionPlanVersionId: number }) {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    return runIdempotent(this.idempotency, request, HttpStatus.OK, (tx) => this.plans.apply(tx, id, body, session.userId), FAMILY_CONFLICT_CODE);
  }
}
