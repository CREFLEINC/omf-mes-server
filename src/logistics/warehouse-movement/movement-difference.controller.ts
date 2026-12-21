import { Body, Controller, HttpStatus, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { MovementDifferenceResolve, MovementDifferenceResolved, MovementDifferenceService } from './movement-difference.service';

/** 창고 간 수불 — 남은 이동 중 수량 처리(웹 W-02-12). */
@Controller('logistics/warehouse-movements')
export class MovementDifferenceController {
  constructor(
    private readonly differences: MovementDifferenceService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('differences\\:resolve')
  @Contract('POST /logistics/warehouse-movements/differences:resolve')
  resolve(@Req() request: Request, @Body() body: MovementDifferenceResolve): Promise<MovementDifferenceResolved> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () => this.differences.resolve(body, session.userId));
  }
}
