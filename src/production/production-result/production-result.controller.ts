import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { ifMatchVersion } from '../../common/optimistic-lock';
import type { PagedResponse } from '../../common/pagination';
import { assertTerminalProductionScope } from '../terminal-access/terminal-production-scope';
import { assertTerminalWorkOrderReadScope } from '../terminal-access/terminal-work-order-read-scope';
import { CorrectContext, ProductionResultCancel, ProductionResultCorrect, ProductionResultCorrectService } from './production-result-correct.service';
import { ProductionResultListQuery, ProductionResultQueryService } from './production-result-query.service';
import { ProductionResultCreate } from './production-result-rules';
import { ProductionResultService } from './production-result.service';
import { ProductionResultView, RecordedResultView } from './production-result-view';

/**
 * 생산 실적 조회 — 목록·단건(I-7 PR ①) + 등록(PR ②) + 정정(POP). 질의·본문의 형·enum 검증은 계약 검증
 * 가드(`@Contract`)가 이미 한다 — 여기서 다시 검사하지 않는다.
 * ⛔ 권한 가드는 계약이 403 을 «선언한» 자리에서만 본다 — 조회 둘은 미선언이고 등록·정정
 *    둘이 선언돼 있다(`derived-permissions.ts` — POP 실적 화면).
 * ⛔ `setEtag` 를 부르지 않는다 — 계약이 ETag 를 선언한 것이 I-7 7건 중 0건이다.
 */
@Controller('production/production-results')
export class ProductionResultController {
  constructor(
    private readonly queries: ProductionResultQueryService,
    private readonly results: ProductionResultService,
    private readonly corrections: ProductionResultCorrectService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /production/production-results')
  // POP 실적 정정(P-02-04·P-04-03)이 정정할 실적을 고른다 — 정정 POST 와 같은 플래그(「실적 입력」).
  @TerminalAccess(['POP'], assertTerminalWorkOrderReadScope)
  list(@Query() query: ProductionResultListQuery): Promise<PagedResponse<ProductionResultView>> {
    return this.queries.list(query);
  }

  @Get(':productionResultId')
  @Contract('GET /production/production-results/{productionResultId}')
  detail(@Param('productionResultId', ParseIntPipe) productionResultId: number): Promise<ProductionResultView> {
    return this.queries.detail(productionResultId);
  }

  /**
   * 실적 등록. ⛔ `runVersioned` 를 못 쓴다 — If-Match 가 **선택**이라 토큰이 없으면 저쪽이
   * 던져 500 이 된다(`master-write.ts:48-51` · I-6 §8-3 과 같은 가름). 대신 `undefined` 를
   * 그대로 내려보내 서비스가 대조를 건너뛴다.
   */
  @Post()
  @Contract('POST /production/production-results')
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  create(@Req() request: Request, @Body() body: ProductionResultCreate): Promise<RecordedResultView> {
    // ⛔ 헤더는 계약 검증 가드가 안 본다(`contract-validator.ts:206-207`) — 사번의 필수 판정은 서비스 몫이다.
    const workerNo = request.headers['x-worker-no'];
    const context = {
      workerNo: typeof workerNo === 'string' ? workerNo : undefined,
      idempotencyKey: String(request.headers['idempotency-key']),
      version: ifMatchVersion(request),
      appUserId: currentSession(request)?.userId,
    };
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) => this.results.create(body, context, transact), FAMILY_CONFLICT_CODE);
  }

  /** 정정. 새 «전표»가 서므로 201 이다. ⛔ If-Match 를 안 읽는다 — 원본을 고치지 않아 잠글 것이 없다. */
  @Post(':productionResultId\\:correct')
  @Contract('POST /production/production-results/{productionResultId}:correct')
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  correct(
    @Req() request: Request,
    @Param('productionResultId', ParseIntPipe) productionResultId: number,
    @Body() body: ProductionResultCorrect,
  ): Promise<RecordedResultView> {
    const context = correctContext(request, 'POST /production/production-results/{productionResultId}:correct');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) =>
      this.corrections.correct(productionResultId, body, context, transact), FAMILY_CONFLICT_CODE);
  }

  /** 취소(사용자 결정 2026-12-21) — 다섯 수량이 모두 0 인 정정 행이 새로 서므로 201 이다. */
  @Post(':productionResultId\\:cancel')
  @Contract('POST /production/production-results/{productionResultId}:cancel')
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  cancel(
    @Req() request: Request,
    @Param('productionResultId', ParseIntPipe) productionResultId: number,
    @Body() body: ProductionResultCancel,
  ): Promise<RecordedResultView> {
    const context = correctContext(request, 'POST /production/production-results/{productionResultId}:cancel');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) =>
      this.corrections.cancel(productionResultId, body, context, transact), FAMILY_CONFLICT_CODE);
  }
}

// ⛔ 헤더는 계약 검증 가드가 안 본다 — 사번의 필수 판정은 서비스 몫이다.
function correctContext(request: Request, operationKey: string): CorrectContext {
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
