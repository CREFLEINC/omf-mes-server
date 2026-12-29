import { OrderPlanUnconfirmService, UnconfirmBlock } from './order-plan-unconfirm.service';
import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req, Res, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { HeavyRead } from '../../common/http/heavy-read';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { ifMatchVersion, setEtag } from '../../common/optimistic-lock';
import { OPERATION_PERMISSIONS } from '../../common/permissions/operation-permissions';
import type { PagedResponse } from '../../common/pagination';
import type { CancelledWorkOrder } from '../../production/work-order/work-order-cancel.service';
import { AcknowledgeService, ProductionOrderAcknowledge } from './acknowledge.service';
import { AutoPlanResult, AutoPlanService } from './auto-plan.service';
import type { AuditEventView } from '../../audit/audit-event-view';
import { ProductionOrderAuditQuery, ProductionOrderAuditService } from './production-order-audit.service';
import { InternalProductionOrderCreate, ProductionOrderCreate, ProductionOrderCreateService } from './production-order-create.service';
import { ProductionOrderDetailQuery, ProductionOrderListQuery, ProductionOrderService } from './production-order.service';
import { ProductionOrderView } from './production-order-view';
import { ErpLinkRequest, InternalOrderLinkService } from './internal-order-link.service';
import { ResyncService } from './resync.service';

/** ERP W/O 조회 2건(PR ①) + `:acknowledge`·`:resync`(PR ④) + 테스트용 등록(P-30). */
@Controller('planning/production-orders')
export class ProductionOrderController {
  constructor(
    private readonly queries: ProductionOrderService,
    private readonly acknowledges: AcknowledgeService,
    private readonly resyncs: ResyncService,
    private readonly creates: ProductionOrderCreateService,
    private readonly autoPlans: AutoPlanService,
    private readonly idempotency: IdempotencyService,
    private readonly audits: ProductionOrderAuditService,
    private readonly internalLinks: InternalOrderLinkService,
    private readonly planUnconfirm: OrderPlanUnconfirmService,
  ) {}

  @Get()
  @Contract('GET /planning/production-orders')
  @HeavyRead()
  async list(@Req() request: Request, @Query() query: ProductionOrderListQuery): Promise<PagedResponse<ProductionOrderView>> {
    const actor = userOf(request);
    const { linkTargetFor, stockDirectRegistrationLinkFor, ...filters } = query;
    if (linkTargetFor !== undefined) {
      const candidates = await this.internalLinks.candidateWhere(linkTargetFor, actor);
      return this.queries.list({ q: filters.q, page: filters.page, size: filters.size }, actor, candidates);
    }
    if (stockDirectRegistrationLinkFor !== undefined) {
      const candidates = await this.queries.stockDirectRegistrationCandidates(stockDirectRegistrationLinkFor);
      return this.queries.list({ q: filters.q, page: filters.page, size: filters.size }, actor, candidates);
    }
    return this.queries.list(filters, actor);
  }

  /**
   * ⛔ ETag 를 안 내린다 — 201 에 선언하지 않았다(`POST /planning/production-plans` 와 같다).
   * 멱등 기록에는 오더 id 만 남기고, 응답은 매번 지금 상태로 다시 읽는다(재전송도 그렇다).
   */
  @Post()
  @Contract('POST /planning/production-orders')
  @HttpCode(HttpStatus.CREATED)
  async create(@Req() request: Request, @Body() body: ProductionOrderCreate): Promise<ProductionOrderView> {
    const appUserId = currentSession(request)?.userId;
    const created = await runIdempotent(this.idempotency, request, HttpStatus.CREATED, () => this.creates.create(body, appUserId), FAMILY_CONFLICT_CODE);
    return (await this.queries.detailOf(created.productionOrderId, {})).view;
  }

  @Post('internal')
  @Contract('POST /planning/production-orders/internal')
  @HttpCode(HttpStatus.CREATED)
  async createInternal(@Req() request: Request, @Body() body: InternalProductionOrderCreate) {
    const actor = userOf(request);
    const created = await runIdempotent(this.idempotency, request, HttpStatus.CREATED,
      (tx) => this.creates.createInternal(body, actor, tx), FAMILY_CONFLICT_CODE);
    return (await this.queries.detailOf(created.productionOrderId, {})).view;
  }

  @Post(':productionOrderId\\:unconfirm-plans')
  @Contract('POST /planning/production-orders/{productionOrderId}:unconfirm-plans')
  @HttpCode(HttpStatus.OK)
  async unconfirmPlans(@Req() request: Request, @Param('productionOrderId', ParseIntPipe) id: number, @Body() body: { reason: string }) {
    const actor = userOf(request);
    let cancelled: CancelledWorkOrder[] = [];
    const result = await runIdempotent(this.idempotency, request, HttpStatus.OK, (tx) => {
      cancelled = [];
      return this.planUnconfirm.unconfirm(tx, id, actor, body.reason, request.header('Idempotency-Key') ?? '', cancelled);
    }, FAMILY_CONFLICT_CODE);
    await this.planUnconfirm.afterCancel(cancelled, actor);
    return result;
  }

  @Get(':productionOrderId/erp-link')
  @Contract('GET /planning/production-orders/{productionOrderId}/erp-link')
  reviewErpLink(@Req() request: Request, @Param('productionOrderId', ParseIntPipe) id: number) {
    return this.internalLinks.review(id, userOf(request));
  }

  @Post(':productionOrderId/erp-link')
  @Contract('POST /planning/production-orders/{productionOrderId}/erp-link')
  @HttpCode(HttpStatus.OK)
  async connectErp(@Req() request: Request, @Param('productionOrderId', ParseIntPipe) id: number,
    @Body() body: ErpLinkRequest) {
    const actor = userOf(request);
    await this.internalLinks.connect(id, body, actor);
    return this.internalLinks.review(id, actor);
  }

  @Post(':productionOrderId/erp-link/receipts')
  @Contract('POST /planning/production-orders/{productionOrderId}/erp-link/receipts')
  @HttpCode(HttpStatus.OK)
  async sendLinkedReceipts(@Req() request: Request, @Param('productionOrderId', ParseIntPipe) id: number,
    @Body() body: { workOrderIds: number[] }) {
    const actor = userOf(request);
    await this.internalLinks.queueReceipts(id, body.workOrderIds, actor);
    return this.internalLinks.review(id, actor);
  }

  @Get(':productionOrderId')
  @Contract('GET /planning/production-orders/{productionOrderId}')
  async detail(
    @Req() request: Request,
    @Param('productionOrderId', ParseIntPipe) productionOrderId: number,
    @Query() query: ProductionOrderDetailQuery,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ProductionOrderView & { canUnconfirmPlans: boolean; unconfirmPlansBlock: UnconfirmBlock | null }> {
    const { view, versionNo } = await this.queries.detail(productionOrderId, query, userOf(request));
    setEtag(response, versionNo);
    const permissions = currentSession(request)?.permissions ?? [];
    const permitted = OPERATION_PERMISSIONS['POST /planning/production-orders/{productionOrderId}:unconfirm-plans']
      .some((permission) => permissions.includes(permission));
    const unconfirmPlansBlock = view.unconfirmPlansBlock ?? (permitted ? null : { code: 'PERMISSION_DENIED', message: '편성 수정 권한이 없습니다.' });
    return { ...view, canUnconfirmPlans: unconfirmPlansBlock === null, unconfirmPlansBlock };
  }

  /** 이 ERP W/O 의 감사 기록 — 범위 밖·없는 ERP W/O 는 404. */
  @Get(':productionOrderId/audit-events')
  @Contract('GET /planning/production-orders/{productionOrderId}/audit-events')
  async auditEvents(
    @Req() request: Request,
    @Param('productionOrderId', ParseIntPipe) productionOrderId: number,
    @Query() query: ProductionOrderAuditQuery,
  ): Promise<PagedResponse<AuditEventView>> {
    await this.queries.assertInScope(productionOrderId, userOf(request));
    return this.audits.list(productionOrderId, query);
  }

  /**
   * 판정 + W/O 조정. ⛔ ETag 를 안 내린다 — 계약이 200 에 선언하지 않았다. If-Match 는
   * **필수**라 가드가 이미 막았다. 200 본문은 상세 뷰라 확인 3칸이 방금 쓴 값으로 나온다.
   */
  @Post(':productionOrderId\\:acknowledge')
  @Contract('POST /planning/production-orders/{productionOrderId}:acknowledge')
  @HttpCode(HttpStatus.OK)
  async acknowledge(
    @Req() request: Request,
    @Param('productionOrderId', ParseIntPipe) productionOrderId: number,
    @Body() body: ProductionOrderAcknowledge,
  ): Promise<ProductionOrderView> {
    const version = versionOf(request);
    const appUserId = userOf(request);
    await this.queries.assertInScope(productionOrderId, appUserId);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, async () => {
      await this.acknowledges.acknowledge(productionOrderId, version, body, appUserId);
      return (await this.queries.detailOf(productionOrderId, {})).view;
    }, FAMILY_CONFLICT_CODE);
  }

  /** 수신 때 못 세웠거나 확정하지 못한 계획을 다시 시도한다 — 기준정보·계획 라인을 고친 뒤. */
  @Post(':productionOrderId\\:auto-plan')
  @Contract('POST /planning/production-orders/{productionOrderId}:auto-plan')
  @HttpCode(HttpStatus.OK)
  async autoPlan(
    @Req() request: Request,
    @Param('productionOrderId', ParseIntPipe) productionOrderId: number,
  ): Promise<AutoPlanResult> {
    // 일은 멱등 트랜잭션 «밖»에서 한다(등록과 같은 까닭). 다시 해도 지금 상태로 다시 판정할 뿐이라 멱등 기록은 키만 잡고,
    // 응답은 같은 키 재전송이라도 이번 판정이다 — 옛 응답을 돌려주면 방금 한 일(예: 확정)과 어긋난다.
    const appUserId = userOf(request);
    await this.queries.assertInScope(productionOrderId, appUserId);
    const result = await this.autoPlans.run(productionOrderId, appUserId);
    await runIdempotent(this.idempotency, request, HttpStatus.OK, () => Promise.resolve(undefined), FAMILY_CONFLICT_CODE);
    return result;
  }

  /** ⭐ 202 에 본문이 없다 — 계약이 content 를 주지 않았다. 결과는 연계 수신으로 온다. */
  @Post(':productionOrderId\\:resync')
  @Contract('POST /planning/production-orders/{productionOrderId}:resync')
  @HttpCode(HttpStatus.ACCEPTED)
  async resync(
    @Req() request: Request,
    @Param('productionOrderId', ParseIntPipe) productionOrderId: number,
  ): Promise<void> {
    await this.queries.assertInScope(productionOrderId, userOf(request));
    await runIdempotent(this.idempotency, request, HttpStatus.ACCEPTED, async () => {
      // 멱등키가 `message_key` 의 뒷자리다 — 가드가 형식을 이미 강제했다(§5-6 · R-11).
      await this.resyncs.resync(productionOrderId, String(request.headers['idempotency-key']));
      return undefined;
    });
  }
}

/** If-Match 가 필수라 가드가 이미 막았다 — 여기 오면 값이 있다(형제 선례). */
function versionOf(request: Request): number {
  const version = ifMatchVersion(request);
  if (version === undefined) throw new Error('If-Match 가 없는데 가드를 지났다 — 계약 선언과 가드가 어긋났다');
  return version;
}

/** `ck_production_order_ack_decision` 이 `acknowledged_by` 를 함께 요구한다 — 세션이 반드시 필요하다. */
function userOf(request: Request): number {
  const session = currentSession(request);
  if (session === undefined) throw new UnauthorizedException('로그인이 필요합니다.');
  return session.userId;
}
