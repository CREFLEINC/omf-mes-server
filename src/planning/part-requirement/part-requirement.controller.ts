import { Controller, Get, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { LineScheduleQuery } from '../line-schedule/line-schedule.service';
import { PartRequirementService, PartRequirements } from './part-requirement.service';

@Controller('planning/part-requirements')
export class PartRequirementController {
  constructor(private readonly requirements: PartRequirementService) {}

  @Get()
  @Contract('GET /planning/part-requirements')
  list(@Req() request: Request, @Query() query: LineScheduleQuery): Promise<PartRequirements> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    return this.requirements.read(query, session.userId);
  }
}
