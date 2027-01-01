import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { messageLocale } from '../../common/errors';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { WriteTransaction, runCreateIdempotent, runIdempotent } from '../../common/master';
import { ifMatchVersion, setEtag } from '../../common/optimistic-lock';
import { PrismaService } from '../../prisma/prisma.service';
import { InputCheckResult, checkInput } from '../material-consumption/input-check';
import { assertTerminalProductionScope } from '../terminal-access/terminal-production-scope';
import { assertTerminalWorkOrderReadScope } from '../terminal-access/terminal-work-order-read-scope';
import { WorkOrderClose } from './close-rules';
import { WorkOrderMaterialRequirement, releaseMaterialPreview } from './release-material-preview';
import { ResourceRecommendations, recommendResources } from './resource-recommendation';
import { ResultCheck, checkResult } from './result-check';
import { ValidationReport, validateWorkOrder } from './validation';
import { CancelledWorkOrder, WorkOrderCancel, WorkOrderCancelService } from './work-order-cancel.service';
import { WorkOrderCloseActor, WorkOrderCloseService } from './work-order-close.service';
import { WorkOrderDailyResultsService } from './work-order-daily-results.service';
import { WorkOrderWorkLogService } from './work-order-work-log.service';
import { finalClosePreview } from './final-close-preview';
import { WipCandidateQuery, wipCandidates } from './wip-candidates';
import { WorkOrderFinalizeService } from './work-order-finalize.service';
import { LotResize, LotResizeContext, LotResizeResult, WorkOrderLotResizeService } from './work-order-lot-resize.service';
import { WorkOrderListQuery } from './work-order-list-where';
import { WorkOrderDetailQuery, WorkOrderListResponse, WorkOrderQueryService } from './work-order-query.service';
import { WorkOrderResourcePlanCreate, WorkOrderResourcePlanService } from './work-order-resource-plan.service';
import { WorkOrderRelease, WorkOrderReleaseService } from './work-order-release.service';
import {
  WorkOrderHold,
  WorkOrderResume,
  WorkOrderTransitionService,
} from './work-order-transition.service';
import { WorkOrderCreate, WorkOrderUpdate, WorkOrderWriteService } from './work-order-write.service';
import { WorkOrderResourcePlanView, WorkOrderView } from './work-order-view';
import { WorkOrderWatch, watchWorkOrder } from './work-order-watch';

/**
 * W/O 조회 + 발행·수정·중단·재개 + 4M 계획 배정 쓰기·유효성 점검(I-6 PR ①·③·④) +
 * 확정·배포(⑤b) + 마감·취소(⑥b).
 * 질의·본문의 형·enum 검증은 계약 검증 가드(`@Contract`)가 이미 한다 — 여기서 다시
 * 검사하지 않는다.
 * ⛔ 권한 가드는 계약이 403 을 «선언한» 자리에서만 본다 — `validation`·`POST`·`PUT`·
 * `:hold`·`:resume` 다섯이고 그 매핑은 `derived-permissions.ts` 에 이미 있다(추가 0건 ·
 * `plan.md` §5 규칙 1).
 */
@Controller('production/work-orders')
export class WorkOrderController {
  constructor(
    private readonly queries: WorkOrderQueryService,
    private readonly writes: WorkOrderWriteService,
    private readonly transitions: WorkOrderTransitionService,
    private readonly releases: WorkOrderReleaseService,
    private readonly closes: WorkOrderCloseService,
    private readonly finalizes: WorkOrderFinalizeService,
    private readonly cancels: WorkOrderCancelService,
    private readonly resourcePlans: WorkOrderResourcePlanService,
    private readonly lotSizes: WorkOrderLotResizeService,
    private readonly dailyResults: WorkOrderDailyResultsService,
    private readonly workLogs: WorkOrderWorkLogService,
    private readonly idempotency: IdempotencyService,
    // 점검은 서비스 클래스를 안 세운다 — `validation.ts` 의 함수가 정본이고 ② 목록도 그것을 부른다.
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @Contract('GET /production/work-orders')
  @TerminalAccess(['POP', 'MOBILE', 'TRACKING_SYSTEM'], assertTerminalWorkOrderReadScope)
  list(@Req() request: Request, @Query() query: WorkOrderListQuery): Promise<WorkOrderListResponse> {
    return this.queries.list(query, currentTerminal(request));
  }

  @Get(':workOrderId')
  @Contract('GET /production/work-orders/{workOrderId}')
  // MOBILE — PDA 자재 투입의 금형 스캔(사용자 결정 2026-12-26)이 같은 설비 앞 작업 금형(`previousMoldId`)을 읽는다.
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalWorkOrderReadScope)
  async detail(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Query() query: WorkOrderDetailQuery,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WorkOrderView> {
    const { view, versionNo } = await this.queries.detail(workOrderId, query);
    setEtag(response, versionNo);
    // ⛔ 304 로 답하지 않는다 — 진행 누계는 실적을 세어 내므로 version_no(ETag)가 그대로여도 바뀐다.
    //    이미 캐시를 가진 POP 이 If-None-Match 로 물으면 Express 가 304 를 내 옛 양품(1,000/2,500)으로 미달 마감 창이 떴다(현장 2026-12-21 POP-ASM-002).
    response.setHeader('Cache-Control', 'private, no-store');
    delete request.headers['if-none-match'];
    return view;
  }

  @Get(':workOrderId/watch')
  @Contract('GET /production/work-orders/{workOrderId}/watch')
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalWorkOrderReadScope)
  @Header('Cache-Control', 'private, no-store')
  watch(@Param('workOrderId', ParseIntPipe) workOrderId: number): Promise<WorkOrderWatch> {
    return watchWorkOrder(this.prisma, workOrderId);
  }

  @Get(':workOrderId/daily-results')
  @Contract('GET /production/work-orders/{workOrderId}/daily-results')
  dailyResultsOf(@Param('workOrderId', ParseIntPipe) workOrderId: number) {
    return this.dailyResults.dailyResults(workOrderId);
  }

  @Get(':workOrderId/work-log')
  @Contract('GET /production/work-orders/{workOrderId}/work-log')
  // 작업 기록 — POP 「작업 이력」(P-02-17)만 읽는다. 이력 범위의 W/O 만 연다.
  @TerminalAccess(['POP'], assertTerminalWorkOrderReadScope)
  workLogOf(@Param('workOrderId', ParseIntPipe) workOrderId: number) {
    return this.workLogs.workLog(workOrderId);
  }

  /** ⭐ 201 에 ETag 를 싣는다 — 발행 직후 `:release`·`PUT` 이 그 토큰을 그대로 쓴다(계약). */
  @Post()
  @Contract('POST /production/work-orders')
  async create(
    @Req() request: Request,
    @Body() body: WorkOrderCreate,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WorkOrderView> {
    const created = await runCreateIdempotent<Awaited<ReturnType<WorkOrderQueryService['detail']>>>(
      this.idempotency, request, HttpStatus.CREATED,
      (transact) => this.writes.create(body, currentSession(request)?.userId, (write) =>
        transact(async (tx) => this.queries.detail(await write(tx), {}, tx))),
      FAMILY_CONFLICT_CODE,
    );
    setEtag(response, created.versionNo);
    return created.view;
  }

  @Put(':workOrderId')
  @Contract('PUT /production/work-orders/{workOrderId}')
  update(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Body() body: WorkOrderUpdate,
  ): Promise<WorkOrderView> {
    // ⛔ `runVersioned` 를 못 쓴다 — 계약이 200 에 ETag 를 선언하지 않아 새 토큰을 내릴
    //    자리가 없다. 다음 If-Match 는 본문의 `versionNo` 가 준다(R-22).
    const version = versionOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, async () => {
      await this.writes.update(workOrderId, version, body, currentSession(request)?.userId);
      return (await this.queries.detail(workOrderId, {})).view;
    }, FAMILY_CONFLICT_CODE);
  }

  /**
   * 확정·배포. ⛔ ETag 를 안 싣는다 — 계약이 200 에 선언하지 않았다(`PUT` 과 같은 자리).
   * If-Match 는 **필수**라 가드가 이미 막았다.
   */
  @Post(':workOrderId\\:release')
  @Contract('POST /production/work-orders/{workOrderId}:release')
  @HttpCode(HttpStatus.OK)
  release(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Body() body: WorkOrderRelease,
  ): Promise<WorkOrderView> {
    const version = versionOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, async () => {
      const waiting = await this.releases.release(workOrderId, version, body, userOf(request), String(request.headers['idempotency-key']));
      // 생산 창고 공장이면 창고별 요청 요약·미배정 자재를 함께 싣는다(피처 003). 지금 방식 공장은 그대로다.
      return { ...(await this.queries.detail(workOrderId, {})).view, ...(waiting ?? {}) };
    }, FAMILY_CONFLICT_CODE);
  }

  /** If-Match 가 **선택**이다(오프라인 대상 · C-9) — 없으면 `undefined` 로 내려보낸다. */
  @Post(':workOrderId\\:hold')
  @Contract('POST /production/work-orders/{workOrderId}:hold')
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  // 계약 응답이 200 이다 — Nest 의 `@Post` 기본값 201 을 되돌린다.
  @HttpCode(HttpStatus.OK)
  hold(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Body() body: WorkOrderHold,
  ): Promise<WorkOrderView> {
    return runCreateIdempotent<WorkOrderView>(this.idempotency, request, HttpStatus.OK, (transact) => this.writeThenDetail(workOrderId, transact, (write) =>
      this.transitions.hold(workOrderId, ifMatchVersion(request), body, currentSession(request)?.userId, write)), FAMILY_CONFLICT_CODE);
  }

  @Post(':workOrderId\\:resume')
  @Contract('POST /production/work-orders/{workOrderId}:resume')
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  @HttpCode(HttpStatus.OK)
  resume(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    // 본문은 받되 저장할 칸이 없다 — 계약이 `occurredAt` 을 required 로 적었다(문의 035).
    @Body() _body: WorkOrderResume,
  ): Promise<WorkOrderView> {
    return runCreateIdempotent<WorkOrderView>(this.idempotency, request, HttpStatus.OK, (transact) => this.writeThenDetail(workOrderId, transact, (write) =>
      this.transitions.resume(workOrderId, ifMatchVersion(request), currentSession(request)?.userId, write)), FAMILY_CONFLICT_CODE);
  }

  /**
   * 마감. If-Match 는 **필수**라 가드가 이미 막았고, ETag 는 안 싣는다(계약 미선언).
   * 200 본문은 상세 뷰라 `erpMessageQueued` 가 방금 적재한 아웃박스 행에서 파생된다.
   */
  @Post(':workOrderId\\:close')
  @Contract('POST /production/work-orders/{workOrderId}:close')
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  @HttpCode(HttpStatus.OK)
  close(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Body() body: WorkOrderClose,
  ): Promise<WorkOrderView> {
    const version = versionOf(request);
    return runCreateIdempotent<WorkOrderView>(this.idempotency, request, HttpStatus.OK, (transact) => this.writeThenDetail(workOrderId, transact, (write) =>
      this.closes.close(workOrderId, version, body, closeActor(request), write)), FAMILY_CONFLICT_CODE);
  }

  /** 쓰기와 상세 읽기를 멱등 기록과 한 트랜잭션에 둔다 — 상세가 곧 재전송이 받을 응답이다. */
  private async writeThenDetail(
    workOrderId: number, transact: WriteTransaction<WorkOrderView>, run: (write: WriteTransaction<void>) => Promise<void>,
  ): Promise<WorkOrderView> {
    let view: WorkOrderView | undefined;
    await run(async (work, options) => {
      view = await transact(async (tx) => {
        await work(tx);
        return (await this.queries.detail(workOrderId, {}, tx)).view;
      }, options);
    });
    return view as WorkOrderView;
  }

  /**
   * 최종 마감(피처 017) — 관리웹 계정만(`W-02-05-FINAL`). 마감 안 된 W/O 면 같은 트랜잭션에서 마감을 먼저 한다.
   * 200 본문은 상세 뷰에 만든 매칭 줄 수(`matchedRelationCount`)를 더한 것이다.
   */
  @Post(':workOrderId\\:finalize')
  @Contract('POST /production/work-orders/{workOrderId}:finalize')
  @HttpCode(HttpStatus.OK)
  finalize(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Body() body: WorkOrderClose,
  ) {
    const version = versionOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, async () => {
      const matchedRelationCount = await this.finalizes.finalize(workOrderId, version, body, userOf(request));
      return { ...(await this.queries.detail(workOrderId, {})).view, matchedRelationCount };
    }, FAMILY_CONFLICT_CODE);
  }

  /** 최종 마감 화면의 안내 — 품목마다 출고·투입 스캔·반납·쓴 양·소요량·남은 양(피처 017 FR-009). 저장하지 않는다. */
  @Get(':workOrderId/final-close-preview')
  @Contract('GET /production/work-orders/{workOrderId}/final-close-preview')
  finalClosePreviewOf(@Param('workOrderId', ParseIntPipe) workOrderId: number) {
    return finalClosePreview(this.prisma, workOrderId);
  }

  /** 반제품 후보(피처 018 FR-009b) — POP 「반제품 목록에서 고르기」·관리웹 「반제품 투입 확인」이 같은 조건·정렬·셈을 본다. */
  @Get(':workOrderId/wip-candidates')
  @Contract('GET /production/work-orders/{workOrderId}/wip-candidates')
  // 반제품 후보(피처 018 FR-009b) — P-02-03 「반제품 목록에서 고르기」. 그 W/O 공정 매핑의 「자재 투입」(투입 POST 와 같은 플래그).
  @TerminalAccess(['POP'], assertTerminalWorkOrderReadScope)
  wipCandidatesOf(@Param('workOrderId', ParseIntPipe) workOrderId: number, @Query() query: WipCandidateQuery) {
    return wipCandidates(this.prisma, workOrderId, query);
  }

  /** 투입 미리 판정(사용자 결정 2026-12-16) — POP 이 스캔 직후 부른다. 투입 등록과 같은 판정이고 저장하지 않는다. */
  @Get(':workOrderId/input-check')
  @Contract('GET /production/work-orders/{workOrderId}/input-check')
  // 투입 미리 판정(사용자 결정 2026-12-16) — P-02-03 이 스캔 직후 부른다. 범위는 투입 POST 와 같다(W/O 공정의 「자재 투입」 · 단말 공장 LOT).
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalWorkOrderReadScope)
  inputCheck(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Query('lotId', ParseIntPipe) lotId: number,
    @Headers('accept-language') acceptLanguage?: string,
  ): Promise<InputCheckResult> {
    // PDA 가 부르면 등록과 같은 PDA 조건(작업 중인 W/O · 지정 창고의 봉지)까지 본다(사용자 결정 2026-12-26).
    const terminal = currentTerminal(request);
    const mobile = terminal?.terminalTypeCode === 'MOBILE' ? { warehouseIds: terminal.assignedWarehouseIds ?? [] } : undefined;
    return checkInput(this.prisma, BigInt(workOrderId), BigInt(lotId), messageLocale(acceptLanguage), mobile);
  }

  /** 실적 저장 전 확인(사용자 결정 2026-12-21 · 반제품 2026-12-22) — POP 이 실적·정정 저장 직전에 부른다. 저장하지 않는다. */
  @Get(':workOrderId/result-check')
  @Contract('GET /production/work-orders/{workOrderId}/result-check')
  // 실적 저장 전 초과 확인(사용자 결정 2026-12-21) — P-02-04 가 실적·정정 저장 직전에 부른다. 실적 목록과 같은 「실적 입력」 축.
  @TerminalAccess(['POP'], assertTerminalWorkOrderReadScope)
  resultCheck(
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Query('goodQty') goodQty: string,
    @Query('defectQty') defectQty?: string,
    @Query('productionResultId', new ParseIntPipe({ optional: true })) productionResultId?: number,
    @Query('purpose') purpose?: 'START',
  ): Promise<ResultCheck> {
    return checkResult(
      this.prisma, BigInt(workOrderId), { goodQty: Number(goodQty), defectQty: Number(defectQty ?? 0) },
      productionResultId === undefined ? undefined : BigInt(productionResultId), purpose,
    );
  }

  @Post(':workOrderId\\:cancel')
  @Contract('POST /production/work-orders/{workOrderId}:cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Body() body: WorkOrderCancel,
  ): Promise<WorkOrderView> {
    const version = versionOf(request);
    const actor = currentSession(request)?.userId;
    let cancelled: CancelledWorkOrder[] = [];
    const view = await runIdempotent(this.idempotency, request, HttpStatus.OK, async () => {
      cancelled = [await this.cancels.cancel(workOrderId, version, body, actor)];
      return (await this.queries.detail(workOrderId, {})).view;
    }, FAMILY_CONFLICT_CODE);
    await this.cancels.afterCancel(cancelled, actor ?? null);
    return view;
  }

  /** LOT 크기 바꾸기 — 포장 기준이 바뀌면 POP 실적 화면에서 부른다. */
  @Post(':workOrderId/lots\\:resize')
  @Contract('POST /production/work-orders/{workOrderId}/lots:resize')
  @TerminalAccess(['POP'], assertTerminalProductionScope)
  @HttpCode(HttpStatus.OK)
  resizeLots(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Body() body: LotResize,
  ): Promise<LotResizeResult> {
    const context = lotContext(request, 'POST /production/work-orders/{workOrderId}/lots:resize');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.lotSizes.resize(workOrderId, body, context, transact), FAMILY_CONFLICT_CODE);
  }

  @Get(':workOrderId/resource-plans')
  @Contract('GET /production/work-orders/{workOrderId}/resource-plans')
  async resourcePlanList(@Param('workOrderId', ParseIntPipe) workOrderId: number): Promise<{ items: WorkOrderResourcePlanView[] }> {
    return { items: await this.queries.resourcePlans(workOrderId) };
  }

  @Post(':workOrderId/resource-plans')
  @Contract('POST /production/work-orders/{workOrderId}/resource-plans')
  addResourcePlan(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Body() body: WorkOrderResourcePlanCreate,
  ): Promise<WorkOrderResourcePlanView> {
    // ⛔ ETag 를 안 싣는다 — 계약이 201 에 선언하지 않았다.
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () =>
      this.resourcePlans.add(workOrderId, body, currentSession(request)?.userId),
    );
  }

  @Delete(':workOrderId/resource-plans/:workOrderResourcePlanId')
  @Contract('DELETE /production/work-orders/{workOrderId}/resource-plans/{workOrderResourcePlanId}')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeResourcePlan(
    @Req() request: Request,
    @Param('workOrderId', ParseIntPipe) workOrderId: number,
    @Param('workOrderResourcePlanId', ParseIntPipe) workOrderResourcePlanId: number,
  ): Promise<void> {
    await runIdempotent(this.idempotency, request, HttpStatus.NO_CONTENT, async () => {
      await this.resourcePlans.remove(workOrderId, workOrderResourcePlanId);
      return undefined;
    });
  }

  /** 배포 확인 화면의 자재 소요 표 — 배포와 같은 함수로 재고 단위까지 낸다. 저장하지 않는다. */
  @Get(':workOrderId/material-requirements')
  @Contract('GET /production/work-orders/{workOrderId}/material-requirements')
  materialRequirements(@Param('workOrderId', ParseIntPipe) workOrderId: number): Promise<{ items: WorkOrderMaterialRequirement[] }> {
    return releaseMaterialPreview(this.prisma, workOrderId);
  }

  @Get(':workOrderId/validation')
  @Contract('GET /production/work-orders/{workOrderId}/validation')
  validation(@Param('workOrderId', ParseIntPipe) workOrderId: number): Promise<ValidationReport> {
    return validateWorkOrder(this.prisma, workOrderId);
  }

  @Get(':workOrderId/resource-recommendations')
  @Contract('GET /production/work-orders/{workOrderId}/resource-recommendations')
  resourceRecommendations(@Param('workOrderId', ParseIntPipe) workOrderId: number): Promise<ResourceRecommendations> {
    return recommendResources(this.prisma, workOrderId);
  }
}

/** `PUT` 은 If-Match 가 필수라 가드가 이미 막았다 — 여기 오면 값이 있다(형제 선례). */
function versionOf(request: Request): number {
  const version = ifMatchVersion(request);
  if (version === undefined) {
    throw new Error('If-Match 가 없는데 가드를 지났다 — 계약 선언과 가드가 어긋났다');
  }
  return version;
}

/** 관리웹은 계정, POP 은 단말 작업자 — 단말 요청에는 계정이 없다(`terminal-production-scope.ts` 가 사번을 이미 확인했다). */
function closeActor(request: Request): WorkOrderCloseActor {
  const session = currentSession(request);
  if (session !== undefined) return { appUserId: session.userId };
  const workerNo = request.headers['x-worker-no'];
  return { workerNo: typeof workerNo === 'string' ? workerNo : undefined };
}

function lotContext(request: Request, operationKey: string): LotResizeContext {
  const workerNo = request.headers['x-worker-no'];
  const terminal = currentTerminal(request);
  return {
    workerNo: typeof workerNo === 'string' ? workerNo : undefined,
    appUserId: currentSession(request)?.userId,
    ...(terminal === undefined || typeof workerNo !== 'string' ? {} : { terminalAudit: {
      workerNo, terminalId: terminal.terminalId, plantId: terminal.plantId, correlationId: String(request.headers['idempotency-key']), operationKey,
    } }),
  };
}

/** 선발행 슬롯의 `created_by` 가 NOT NULL 이라 세션이 반드시 필요하다(`lot.controller.ts` 선례). */
function userOf(request: Request): number {
  const session = currentSession(request);
  if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
  return session.userId;
}
