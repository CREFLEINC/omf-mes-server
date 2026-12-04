import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { runDocumentIssueWriteWithRetry } from '../../app/document-issue/document-issue-sequence';
import { DocumentIssueWriteContext } from '../../app/document-issue/document-issue-write-context';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { IdempotencyService, requestFingerprint } from '../../common/idempotency';
import {
  AdjustedLotLabelIssueBody,
  AdjustedLotLabelIssueResult,
  AdjustedLotLabelIssueService,
} from './adjusted-lot-label-issue.service';
import { AdjustedLotLabelList, AdjustedLotLabelQuery, AdjustedLotLabelQueryService } from './adjusted-lot-label-query.service';

const ISSUE = 'POST /inventory/adjusted-lot-labels/{lotId}:issue';

/**
 * 창고 POP 「수량 변경 라벨」(omf-all-around#408) — 단말 창고에서 재고 조정·실사로 수량이 바뀐 LOT 의 라벨.
 * ⛔ 창고가 지정된 POP 단말 전용이다. 창고는 단말의 것만 쓴다(질의로 받지 않는다).
 */
@Controller('inventory/adjusted-lot-labels')
export class AdjustedLotLabelController {
  constructor(
    private readonly queries: AdjustedLotLabelQueryService,
    private readonly issues: AdjustedLotLabelIssueService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /inventory/adjusted-lot-labels')
  list(@Req() request: Request, @Query() query: AdjustedLotLabelQuery): Promise<AdjustedLotLabelList> {
    const scope = warehouseScopeOf(request);
    return this.queries.list(query, scope.plantId, scope.warehouseId);
  }

  /** 발행 회차가 다른 요청과 부딪히면 트랜잭션째 다시 돈다(`runDocumentIssueWriteWithRetry`). */
  @Post(':lotId\\:issue')
  @Contract(ISSUE)
  @HttpCode(HttpStatus.CREATED)
  async issue(
    @Req() request: Request,
    @Param('lotId', ParseIntPipe) lotId: number,
    @Body() body: AdjustedLotLabelIssueBody,
  ): Promise<AdjustedLotLabelIssueResult> {
    const scope = warehouseScopeOf(request);
    const workerNo = String(request.header('X-Worker-No'));
    const key = String(request.header('Idempotency-Key'));
    const context: DocumentIssueWriteContext = {
      key,
      workerNo,
      terminalId: scope.terminalId,
      terminalAudit: { workerNo, terminalId: scope.terminalId, plantId: scope.plantId, correlationId: key, operationKey: ISSUE },
      successStatus: HttpStatus.CREATED,
      fingerprint: requestFingerprint(`${request.method} ${request.path}`, { body: request.body, terminalId: scope.terminalId.toString(), workerNo }),
    };
    return runDocumentIssueWriteWithRetry(async () => {
      const outcome = await this.idempotency.run(context, (tx) => this.issues.issueWithin(tx, lotId, body, scope, context));
      return outcome.body;
    });
  }
}

/** 단말 범위 검사(`terminal-inventory-scope`)가 창고 있는 POP 만 들였다 — 세션(관리웹) 호출은 여기서 막는다. */
function warehouseScopeOf(request: Request): { plantId: bigint; warehouseId: bigint; terminalId: bigint } {
  const terminal = currentTerminal(request);
  const warehouseId = terminal?.warehouseId ?? null;
  if (terminal === undefined || terminal.terminalTypeCode !== 'POP' || warehouseId === null)
    throw new ContractException(HttpStatus.FORBIDDEN, [
      { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '창고가 지정된 POP 단말에서만 쓸 수 있습니다.' },
    ]);
  return { plantId: terminal.plantId, warehouseId, terminalId: terminal.terminalId };
}
