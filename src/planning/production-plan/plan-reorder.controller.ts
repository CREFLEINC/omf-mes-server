import { Body, Controller, HttpCode, HttpStatus, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { PrismaService } from '../../prisma/prisma.service';
import { scopedPlantIds } from '../production-order/production-order-scope';
import { ProductionPlanReorder, reorderPlans } from './plan-reorder';
import { ProductionPlanView } from './production-plan-view';

@Controller('planning')
export class PlanReorderController {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('production-plans\\:reorder')
  @Contract('POST /planning/production-plans:reorder')
  @HttpCode(HttpStatus.OK)
  async reorder(@Req() request: Request, @Body() body: ProductionPlanReorder): Promise<{ items: ProductionPlanView[] }> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    const scope = await scopedPlantIds(this.prisma, session.userId);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, (tx) => reorderPlans(tx, body, scope, session.userId), FAMILY_CONFLICT_CODE);
  }
}
