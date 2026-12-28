import { Controller, Get, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { LineScheduleQuery, LineScheduleService, LineSchedules } from './line-schedule.service';

@Controller('planning/line-schedules')
export class LineScheduleController {
  constructor(private readonly schedules: LineScheduleService) {}

  @Get()
  @Contract('GET /planning/line-schedules')
  list(@Req() request: Request, @Query() query: LineScheduleQuery): Promise<LineSchedules> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    return this.schedules.read(query, session.userId);
  }
}
