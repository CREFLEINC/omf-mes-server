import { Body, Controller, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { GoodsIssueView } from '../goods-issue/goods-issue-view';
import { logisticsAppUserId } from '../terminal-access/terminal-logistics-scope';
import { IssueRegisteredCancelService } from './issue-registered-cancel.service';

@Controller('logistics/goods-issues')
export class IssueRegisteredCancelController {
  constructor(
    private readonly cancels: IssueRegisteredCancelService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post(':goodsIssueId\\:cancel-registered')
  @Contract('POST /logistics/goods-issues/{goodsIssueId}:cancel-registered')
  @HttpCode(HttpStatus.OK)
  cancel(
    @Req() request: Request,
    @Param('goodsIssueId', ParseIntPipe) goodsIssueId: number,
    @Body() body: { versionNo: number; cancelReason: string },
  ): Promise<GoodsIssueView> {
    const appUserId = logisticsAppUserId(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, () =>
      this.cancels.cancel(BigInt(goodsIssueId), body.versionNo, body.cancelReason, appUserId),
    );
  }
}
