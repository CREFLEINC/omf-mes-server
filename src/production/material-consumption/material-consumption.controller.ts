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
import {
  MaterialConsumptionListQuery,
  MaterialConsumptionQueryService,
} from './material-consumption-query.service';
import { MaterialConsumptionView } from './material-consumption-view';
import { MaterialConsumptionCancel, MaterialConsumptionCancelService } from './material-consumption-cancel.service';
import { MaterialConsumptionContext, MaterialConsumptionCreate, MaterialConsumptionService } from './material-consumption.service';

/**
 * 자재 투입 조회 2건(I-10 PR ①) + 등록(PR ②).
 * ⛔ `setEtag`·`ifMatchVersion`·`runVersioned` 를 부르지 않는다 — 계약이 I-10 6건 어디에도
 *    응답 헤더를 선언하지 않았다(I-10 §1-1).
 * ⛔ 권한 가드는 계약이 403 을 «선언한» 자리에서만 본다 — 조회 둘은 미선언이라 권한 표를
 *    손대지 않는다(`permission.guard.ts:37-41`).
 */
const CREATE = 'POST /production/material-consumptions';
const CANCEL = 'POST /production/material-consumptions/{materialConsumptionId}:cancel';

@Controller('production/material-consumptions')
export class MaterialConsumptionController {
  constructor(
    private readonly queries: MaterialConsumptionQueryService,
    private readonly consumptions: MaterialConsumptionService,
    private readonly cancels: MaterialConsumptionCancelService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /production/material-consumptions')
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalWorkOrderReadScope)
  list(@Query() query: MaterialConsumptionListQuery): Promise<PagedResponse<MaterialConsumptionView>> {
    return this.queries.list(query);
  }

  @Get(':materialConsumptionId')
  @Contract('GET /production/material-consumptions/{materialConsumptionId}')
  detail(
    @Param('materialConsumptionId', ParseIntPipe) materialConsumptionId: number,
  ): Promise<MaterialConsumptionView> {
    return this.queries.detail(materialConsumptionId);
  }

  /**
   * 투입 등록. ⛔ `runVersioned` 를 못 쓴다 — If-Match 가 **선택**이라 토큰이 없으면 저쪽이
   * 던져 500 이 된다(`master-write.ts:48-51`). 신규 생성이라 대조할 버전도 없어 **받되 버린다**.
   */
  @Post()
  @Contract(CREATE)
  // MOBILE — PDA 자재 투입(사용자 결정 2026-12-26). 생산 창고 PDA 가 공정 배정 없이 단말 공장의 진행 중 W/O 에 투입·취소한다.
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalProductionScope)
  create(@Req() request: Request, @Body() body: MaterialConsumptionCreate): Promise<MaterialConsumptionView> {
    const context = contextOf(request, CREATE);
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) => this.consumptions.create(body, context, transact), FAMILY_CONFLICT_CODE);
  }

  /** 투입 취소(#479) — 원 투입은 취소됨, 취소 기록을 덧붙인다. 오프라인 대상이라 멱등 키 필수(등록과 같다). */
  @Post(':materialConsumptionId\\:cancel')
  @HttpCode(HttpStatus.OK)
  @Contract(CANCEL)
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalProductionScope)
  cancel(
    @Req() request: Request,
    @Param('materialConsumptionId', ParseIntPipe) materialConsumptionId: number,
    @Body() body: MaterialConsumptionCancel,
  ): Promise<MaterialConsumptionView> {
    const context = contextOf(request, CANCEL);
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.cancels.cancel(materialConsumptionId, body, context, transact), FAMILY_CONFLICT_CODE);
  }
}

/** 사번은 헤더(필수 판정은 서비스), 주체는 세션 — 단말이면 감사 기록에 단말·사번을 남긴다. */
function contextOf(request: Request, operationKey: string): MaterialConsumptionContext {
  // ⛔ 헤더는 계약 검증 가드가 안 본다(`contract-validator.ts:206-207`) — 사번의 필수 판정은 서비스 몫이다.
  const workerNo = request.headers['x-worker-no'];
  const terminal = currentTerminal(request);
  return {
    workerNo: typeof workerNo === 'string' ? workerNo : undefined,
    idempotencyKey: String(request.headers['idempotency-key']),
    appUserId: currentSession(request)?.userId,
    ...(terminal === undefined || typeof workerNo !== 'string' ? {} : {
      terminalAudit: {
        workerNo, terminalId: terminal.terminalId,
        plantId: terminal.plantId,
        correlationId: String(request.headers['idempotency-key']),
        operationKey,
      },
    }),
    ...(terminal?.terminalTypeCode === 'MOBILE' ? { mobile: { warehouseIds: terminal.assignedWarehouseIds ?? [] } } : {}),
  };
}
