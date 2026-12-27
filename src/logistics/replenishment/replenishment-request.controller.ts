import { Body, Controller, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { ReplenishmentRequestCreate, ReplenishmentRequestCreated, ReplenishmentRequestService } from './replenishment-request.service';

/** 생산 창고 보충 — 직접 요청(W-02-12 · 피처 004). 응답의 요청은 목록과 같은 모양이다. */
@Controller('logistics/replenishment-requests')
export class ReplenishmentRequestController {
  constructor(
    private readonly requests: ReplenishmentRequestService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  @Contract('POST /logistics/replenishment-requests')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  create(@Req() request: Request, @Body() body: ReplenishmentRequestCreate): Promise<ReplenishmentRequestCreated> {
    // 생산 창고 PDA 도 부른다 — 그때는 계정이 아니라 사번의 작업자가 요청자다(사용자 결정 2026-12-25).
    const actor = logisticsWriteActorOf(request, 'POST /logistics/replenishment-requests');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) => this.requests.create(body, actor, transact));
  }
}
