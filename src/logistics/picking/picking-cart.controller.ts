import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import type { components } from '../../contracts/logistics';
import { PickingCartIssueService } from '../goods-issue/picking-cart-issue.service';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { PickingCartView } from './picking-cart-view';
import { ClosedCart, PickingCartService } from './picking-cart.service';

const CLOSE = 'POST /logistics/picking-carts/{pickingCartId}:close';
const ISSUE = 'POST /logistics/picking-carts:issue';

/** 피킹 대차 — PDA 피킹 · 출고 화면(M-01-08)과 창고 POP 의 라벨 스캔이 쓴다. */
@Controller('logistics')
export class PickingCartController {
  constructor(
    private readonly carts: PickingCartService, private readonly issues: PickingCartIssueService, private readonly idempotency: IdempotencyService,
  ) {}

  @Get('picking-carts/:pickingCartId')
  @Contract('GET /logistics/picking-carts/{pickingCartId}')
  @TerminalAccess(['MOBILE', 'POP'], assertTerminalLogisticsScope)
  get(@Param('pickingCartId', ParseIntPipe) pickingCartId: number): Promise<PickingCartView> {
    return this.carts.get(pickingCartId);
  }

  @Post('picking-carts/:pickingCartId\\:close')
  @HttpCode(HttpStatus.OK)
  @Contract(CLOSE)
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  close(@Req() request: Request, @Param('pickingCartId', ParseIntPipe) pickingCartId: number, @Body() body: components['schemas']['PickingCartClose']): Promise<ClosedCart> {
    const actor = logisticsWriteActorOf(request, CLOSE);
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.carts.close(pickingCartId, body, actor, transact));
  }

  @Post('picking-carts\\:issue')
  @HttpCode(HttpStatus.OK)
  @Contract(ISSUE)
  @TerminalAccess(['MOBILE', 'POP'], assertTerminalLogisticsScope)
  issue(@Req() request: Request, @Body() body: components['schemas']['PickingCartIssue']): Promise<{ items: PickingCartView[] }> {
    const actor = logisticsWriteActorOf(request, ISSUE);
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.issues.issue(body, actor, transact));
  }
}
