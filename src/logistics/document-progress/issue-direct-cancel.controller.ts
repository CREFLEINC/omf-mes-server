import { Body, Controller, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { GoodsIssueCancelResult, IssueDirectCancelService } from './issue-direct-cancel.service';

const OPERATION = 'POST /logistics/goods-issues/{goodsIssueId}:cancel';

/** 출고 자원의 경로지만 취소 판정 · 역전기를 가진 이 모듈에 둔다 — 출고 도메인 service 를 거치지 않는다. */
@Controller('logistics/goods-issues')
export class IssueDirectCancelController {
  constructor(
    private readonly cancels: IssueDirectCancelService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post(':goodsIssueId\\:cancel')
  @Contract(OPERATION)
  @TerminalAccess(['MOBILE', 'POP'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  cancel(
    @Req() request: Request,
    @Param('goodsIssueId', ParseIntPipe) goodsIssueId: number,
    @Body() body: { cancelReason: string },
  ): Promise<GoodsIssueCancelResult> {
    const actor = logisticsWriteActorOf(request, OPERATION);
    // 같은 권한(M-01-08 · M-01-16)을 가진 계정이 불러도 결재 없는 취소는 열지 않는다 — 계정의 길은 취소 결재다.
    if (actor.terminalAudit === undefined) {
      throw new ContractException(HttpStatus.FORBIDDEN, [
        { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: 'PDA·창고 POP 에서만 취소할 수 있습니다. 관리웹에서는 취소 결재를 요청하세요.' },
      ]);
    }
    const terminalActor = actor.terminalAudit;
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) =>
      this.cancels.cancel(BigInt(goodsIssueId), body.cancelReason, terminalActor, transact),
    );
  }
}
