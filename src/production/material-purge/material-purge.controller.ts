import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import type { PagedResponse } from '../../common/pagination';
import { assertTerminalProductionScope } from '../terminal-access/terminal-production-scope';
import { assertTerminalWorkOrderReadScope } from '../terminal-access/terminal-work-order-read-scope';
import { MaterialPurgeView } from './material-purge-view';
import { MaterialPurgeContext, MaterialPurgeCreate, MaterialPurgeListQuery, MaterialPurgeService } from './material-purge.service';

const CREATE = 'POST /production/purges';
const CANCEL = 'POST /production/purges/{purgeId}:cancel';

/** POP 퍼지(사용자 결정 2026-12-11) — 목록 · 기록 · 취소. 기록·취소는 오프라인 대상이라 멱등 키 필수. */
@Controller('production/purges')
export class MaterialPurgeController {
  constructor(
    private readonly purges: MaterialPurgeService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /production/purges')
  @TerminalAccess(['POP'], assertTerminalWorkOrderReadScope)
  list(@Query() query: MaterialPurgeListQuery): Promise<PagedResponse<MaterialPurgeView>> {
    return this.purges.list(query);
  }

  @Post()
  @Contract(CREATE)
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  create(@Req() request: Request, @Body() body: MaterialPurgeCreate): Promise<MaterialPurgeView> {
    const context = contextOf(request, CREATE);
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) => this.purges.create(body, context, transact), FAMILY_CONFLICT_CODE);
  }

  @Post(':purgeId\\:cancel')
  @HttpCode(HttpStatus.OK)
  @Contract(CANCEL)
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  cancel(@Req() request: Request, @Param('purgeId', ParseIntPipe) purgeId: number): Promise<MaterialPurgeView> {
    const context = contextOf(request, CANCEL);
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.purges.cancel(purgeId, context, transact), FAMILY_CONFLICT_CODE);
  }
}

/** 사번은 헤더(필수 판정은 서비스), 주체는 세션 — 단말이면 감사 기록에 단말·사번을 남긴다. */
function contextOf(request: Request, operationKey: string): MaterialPurgeContext {
  const workerNo = request.headers['x-worker-no'];
  const terminal = currentTerminal(request);
  const idempotencyKey = String(request.headers['idempotency-key']);
  return {
    workerNo: typeof workerNo === 'string' ? workerNo : undefined,
    idempotencyKey,
    appUserId: currentSession(request)?.userId,
    ...(terminal === undefined || typeof workerNo !== 'string' ? {} : {
      terminalAudit: { workerNo, terminalId: terminal.terminalId, plantId: terminal.plantId, correlationId: idempotencyKey, operationKey },
    }),
  };
}
