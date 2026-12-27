import { Body, Controller, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { StockTransferDetail } from '../stock-transfer/stock-transfer-view';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { LocationMoveCreate, LocationMoveService } from './location-move.service';

/** 같은 창고 안 위치 이동 — 화면 `M-01-10`(창고 이동과 같다). 세션 또는 MOBILE 단말(사번)이 부른다. */
@Controller('logistics/location-moves')
export class LocationMoveController {
  constructor(
    private readonly moves: LocationMoveService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post()
  @Contract('POST /logistics/location-moves')
  // 같은 창고 안 위치 이동(M-01-10) — PDA 는 «자기에게 지정된 창고» 안에서만 옮긴다(사용자 결정 2026-12-09).
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  create(@Req() request: Request, @Body() body: LocationMoveCreate): Promise<StockTransferDetail> {
    const actor = logisticsWriteActorOf(request, 'POST /logistics/location-moves');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) => this.moves.create(body, actor, transact));
  }
}
