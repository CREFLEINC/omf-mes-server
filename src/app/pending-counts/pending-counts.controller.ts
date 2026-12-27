import { Controller, Get, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { PendingCounts, PendingCountsQuery, PendingCountsService } from './pending-counts.service';

@Controller('app/pending-counts')
export class PendingCountsController {
  constructor(private readonly pending: PendingCountsService) {}

  @Get()
  @Contract('GET /app/pending-counts')
  read(@Req() request: Request, @Query() query: PendingCountsQuery): Promise<PendingCounts> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
    return this.pending.counts(session, query);
  }
}
