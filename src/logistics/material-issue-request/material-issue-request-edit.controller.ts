import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Put, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import {
  HistoryItem,
  MaterialIssueCloseRemaining,
  MaterialIssueRequestCancel,
  MaterialIssueRequestEditService,
  MaterialIssueRequestUpdate,
  RequestCancelActor,
} from './material-issue-request-edit.service';
import { MaterialIssueRequestDetail } from './material-issue-request-view';

/** 출고 요청 수정·취소·이력 — 화면 `W-02-11`(피처 003). 창고 보충 요청 취소는 `W-02-12`(피처 004). 저장 충돌은 본문 `versionNo` 로 가른다(계약). */
@Controller('logistics/material-issue-requests')
export class MaterialIssueRequestEditController {
  constructor(
    private readonly edits: MaterialIssueRequestEditService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Put(':materialIssueRequestId')
  @Contract('PUT /logistics/material-issue-requests/{materialIssueRequestId}')
  update(
    @Req() request: Request,
    @Param('materialIssueRequestId', ParseIntPipe) id: number,
    @Body() body: MaterialIssueRequestUpdate,
  ): Promise<MaterialIssueRequestDetail> {
    const appUserId = userOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, () => this.edits.update(id, body, appUserId));
  }

  @Post(':materialIssueRequestId\\:cancel')
  @Contract('POST /logistics/material-issue-requests/{materialIssueRequestId}:cancel')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  cancel(
    @Req() request: Request,
    @Param('materialIssueRequestId', ParseIntPipe) id: number,
    @Body() body: MaterialIssueRequestCancel,
  ): Promise<MaterialIssueRequestDetail> {
    return runIdempotent(this.idempotency, request, HttpStatus.OK, () => this.edits.cancel(id, body, cancelActorOf(request)));
  }

  @Post(':materialIssueRequestId\\:close-remaining')
  @Contract('POST /logistics/material-issue-requests/{materialIssueRequestId}:close-remaining')
  @HttpCode(HttpStatus.OK)
  closeRemaining(
    @Req() request: Request,
    @Param('materialIssueRequestId', ParseIntPipe) id: number,
    @Body() body: MaterialIssueCloseRemaining,
  ) {
    const appUserId = userOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, () => this.edits.closeRemaining(id, body, appUserId));
  }

  @Get(':materialIssueRequestId/history')
  @Contract('GET /logistics/material-issue-requests/{materialIssueRequestId}/history')
  history(@Req() request: Request, @Param('materialIssueRequestId', ParseIntPipe) id: number): Promise<{ items: HistoryItem[] }> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
    return this.edits.history(id, session.permissions);
  }
}

function cancelActorOf(request: Request): RequestCancelActor {
  const session = currentSession(request);
  if (session !== undefined) return { appUserId: session.userId, permissions: session.permissions };
  const actor = logisticsWriteActorOf(request, 'POST /logistics/material-issue-requests/{materialIssueRequestId}:cancel');
  if (actor.terminalAudit === undefined) throw new UnauthorizedException('세션이 없습니다.');
  return { worker: { workerId: actor.workerId, terminalId: actor.terminalAudit.terminalId } };
}

function userOf(request: Request): number {
  const session = currentSession(request);
  if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
  return session.userId;
}
