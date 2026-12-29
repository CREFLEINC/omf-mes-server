import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { LineScheduleQuery } from '../line-schedule/line-schedule.service';
import { PartDistributeBody, PartDistributeService, PartDistribution } from './part-distribute.service';
import { PartRequirementService, PartRequirements } from './part-requirement.service';

@Controller('planning')
export class PartRequirementController {
  constructor(
    private readonly requirements: PartRequirementService,
    private readonly distributions: PartDistributeService,
  ) {}

  @Get('part-requirements')
  @Contract('GET /planning/part-requirements')
  list(@Req() request: Request, @Query() query: LineScheduleQuery): Promise<PartRequirements> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    return this.requirements.read(query, session.userId);
  }

  @Post('part-requirements\\:distribute')
  @Contract('POST /planning/part-requirements:distribute')
  @HttpCode(HttpStatus.OK)
  distribute(@Req() request: Request, @Body() body: PartDistributeBody): Promise<PartDistribution> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    return this.distributions.distribute(body, session.userId);
  }
}
