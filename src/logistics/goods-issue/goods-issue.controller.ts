import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { currentTerminal } from '../../auth/terminal-context';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { Contract } from '../../common/contract';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf, runCreateIdempotent, runIdempotent } from '../../common/master';
import { ifMatchVersion, setEtag } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import { OPERATION_PERMISSIONS } from '../../common/permissions';
import { assertTerminalLogisticsScope, logisticsAppUserId } from '../terminal-access/terminal-logistics-scope';
import { GoodsIssueQuery, GoodsIssueQueryService } from './goods-issue-query.service';
import { GoodsIssueCreate, GoodsIssueLineCreate } from './goods-issue-rules';
import { GoodsIssueUpdateService } from './goods-issue-update.service';
import { GoodsIssueDetail, GoodsIssueLineView, GoodsIssueView } from './goods-issue-view';
import { GOODS_ISSUE_IDEMPOTENCY_OPTIONS, GoodsIssueCreated, GoodsIssueService, PostIssueRequest } from './goods-issue.service';
import { ScanPostRequest } from './issue-scan-post';

const POST_ISSUE = 'POST /logistics/goods-issues/{goodsIssueId}:post';
const SCAN_POST = 'POST /logistics/goods-issues/{goodsIssueId}:scan-post';
const RETURN_SCREEN = 'W-01-05';

/**
 * 출고 7건 전건. 화면은 `W-01-05`(반품)·`W-01-06`(기타 출고)·`P-01-02`(현장 QR)·
 * `W-04-10`(제품 폐기)가 소유한다. 계약이 조회 3건에 403 을 선언하지 않아 그 셋은
 * `manual-permissions.ts` 에 없다(I-4.md §1-2). 등록의 403 은 `derived-permissions.ts:169`,
 * `:post` 는 :170, `:request-approval` 은 :171 이 이미 갖고, 라인 치환 하나만 수동표에 있다.
 */
@Controller('logistics/goods-issues')
export class GoodsIssueController {
  constructor(
    private readonly queries: GoodsIssueQueryService,
    private readonly issues: GoodsIssueService,
    private readonly updates: GoodsIssueUpdateService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /logistics/goods-issues')
  // ⭐ POP 을 더한다 — P-01-02(출고 QR 발행)가 출고번호로 전표를 찾아 들어간다(사용자 결정 U3).
  //    공장 강제는 컨트롤러가 단말의 `plantId` 를 목록 질의에 넘겨 이미 걸린다.
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalLogisticsScope)
  list(@Req() request: Request, @Query() query: GoodsIssueQuery): Promise<PagedResponse<GoodsIssueView>> {
    const terminal = currentTerminal(request);
    return this.queries.list(query, terminal === undefined ? undefined : { plantId: terminal.plantId, warehouseId: terminal.warehouseId ?? null });
  }

  @Get(':goodsIssueId')
  @Contract('GET /logistics/goods-issues/{goodsIssueId}')
  @TerminalAccess(['POP'], assertTerminalLogisticsScope)
  async get(
    @Param('goodsIssueId', ParseIntPipe) goodsIssueId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<GoodsIssueDetail> {
    const { detail, versionNo } = await this.queries.get(goodsIssueId);
    setEtag(response, versionNo);
    return detail;
  }

  @Get(':goodsIssueId/lines')
  @Contract('GET /logistics/goods-issues/{goodsIssueId}/lines')
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalLogisticsScope)
  async lines(
    @Param('goodsIssueId', ParseIntPipe) goodsIssueId: number,
  ): Promise<{ items: GoodsIssueLineView[] }> {
    return { items: await this.queries.lines(goodsIssueId) };
  }

  /**
   * ⭐ 201 에 **ETag 를 내린다** — 입고 `POST /logistics/goods-receipts` 201 은 계약이 헤더를
   * 선언하지 않아 안 내렸다. 여기는 선언한다(I-4.md §1-1 · 입고를 베끼면 빠뜨리는 자리).
   * ⛔ If-Match 는 「선택」이라 꺼내지 않는다 — 새 자원이라 대조할 버전이 없다(§6-3).
   */
  @Post()
  @Contract('POST /logistics/goods-issues')
  @TerminalAccess(['MOBILE', 'POP'], assertTerminalLogisticsScope)
  async create(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() body: GoodsIssueCreate,
  ): Promise<GoodsIssueDetail> {
    const actor = logisticsWriteActorOf(request, 'POST /logistics/goods-issues');
    const result = await runCreateIdempotent<GoodsIssueCreated>(this.idempotency, request, HttpStatus.CREATED, (transact) =>
      this.issues.create(body, actor, transact),
    );
    setEtag(response, result.versionNo);
    return result.detail;
  }

  /** ⭐ 200 은 상세가 아니라 헤더 하나(`GoodsIssue`)다 — ETag 도 안 내린다(계약 미선언). */
  @Post(':goodsIssueId\\:post')
  @Contract(POST_ISSUE)
  // 계약 응답이 200 이다 — Nest 의 `@Post` 기본값 201 을 되돌린다.
  @HttpCode(HttpStatus.OK)
  async post(
    @Req() request: Request,
    @Param('goodsIssueId', ParseIntPipe) goodsIssueId: number,
    @Body() body: PostIssueRequest,
  ): Promise<GoodsIssueView> {
    const version = versionOf(request);
    const appUserId = userOf(request);
    if (holdsReturnScreenOnly(request) && (await this.queries.get(goodsIssueId)).detail.goodsIssue.issueTypeCode !== 'SUPPLIER_RETURN') {
      throw new ContractException(HttpStatus.FORBIDDEN, [
        { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '공급사 반품 화면 권한으로는 공급사 반품만 확정할 수 있습니다.' },
      ]);
    }
    const { body: posted } = await this.idempotency.run(
      idempotencyContextOf(request, HttpStatus.OK),
      () => this.issues.post(goodsIssueId, version, body, { appUserId }),
      GOODS_ISSUE_IDEMPOTENCY_OPTIONS,
    );
    return posted;
  }

  /** 창고 PDA 의 반출 확정 — 등록해 둔 반품 · 기타출고의 LOT 을 모두 스캔해야 재고가 빠진다. 본체는 `:post` 와 같다. */
  @Post(':goodsIssueId\\:scan-post')
  @Contract(SCAN_POST)
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  async scanPost(
    @Req() request: Request,
    @Param('goodsIssueId', ParseIntPipe) goodsIssueId: number,
    @Body() body: ScanPostRequest,
  ): Promise<GoodsIssueView> {
    const actor = logisticsWriteActorOf(request, SCAN_POST);
    // 같은 권한(M-01-08)을 가진 계정이 불러도 스캔 없는 확정은 여기로 오지 않는다 — 계정의 길은 `:post` 다.
    if (actor.terminalAudit === undefined) {
      throw new ContractException(HttpStatus.FORBIDDEN, [
        { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: 'PDA 에서만 스캔해 내보낼 수 있습니다. 관리웹에서는 확정을 누르세요.' },
      ]);
    }
    const { body: posted } = await this.idempotency.run(
      idempotencyContextOf(request, HttpStatus.OK),
      () => this.issues.post(goodsIssueId, body.versionNo, body, actor, { lotIds: body.lotIds }),
      GOODS_ISSUE_IDEMPOTENCY_OPTIONS,
    );
    return posted;
  }

  /**
   * ⭐ If-Match 는 **부모** `goods_issue.version_no` 다 — 「잠그는 단위가 부모이기
   * 때문이다」(계약 · B-1-1). ⛔ 응답에 ETag 를 안 내린다(계약이 이 경로에 헤더 미선언) —
   * 화면은 다음 토큰을 상세 GET 으로 받는다(I-4.md §6-3).
   */
  @Put(':goodsIssueId/lines')
  @Contract('PUT /logistics/goods-issues/{goodsIssueId}/lines')
  async replaceLines(
    @Req() request: Request,
    @Param('goodsIssueId', ParseIntPipe) goodsIssueId: number,
    @Body() body: { items: GoodsIssueLineCreate[] },
  ): Promise<{ items: GoodsIssueLineView[] }> {
    const version = versionOf(request);
    const appUserId = userOf(request);
    const result = await runIdempotent(this.idempotency, request, HttpStatus.OK, () =>
      this.updates.replaceLines(goodsIssueId, version, body.items, appUserId),
    );
    return { items: result.items };
  }

  /** ⭐ 202 다 — 요청을 «접수»할 뿐 결재는 결재함이 한다. 승인 유형은 서버가 낸다(본문 미수신). */
  @Post(':goodsIssueId\\:request-approval')
  @Contract('POST /logistics/goods-issues/{goodsIssueId}:request-approval')
  @HttpCode(HttpStatus.ACCEPTED)
  requestApproval(
    @Req() request: Request,
    @Param('goodsIssueId', ParseIntPipe) goodsIssueId: number,
    @Body() body: { reason: string },
  ): Promise<{ approvalRequestId: number }> {
    const version = versionOf(request);
    const appUserId = userOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.ACCEPTED, () =>
      this.updates.requestApproval(goodsIssueId, version, body.reason, appUserId),
    );
  }
}

/**
 * ⛔ 쓰기 셋은 `runVersioned` 를 못 쓴다 — 응답에 ETag 가 없어 새 토큰을 내릴 자리가 없다.
 * 대신 가드가 파싱해 둔 If-Match 값을 꺼내 서비스가 «비교만» 한다(P/O `:request-approval` 선례).
 */
function versionOf(request: Request): number {
  const version = ifMatchVersion(request);
  if (version === undefined) {
    throw new Error('If-Match 가 없는데 가드를 지났다 — 계약 선언과 가드가 어긋났다');
  }
  return version;
}

function userOf(request: Request): number {
  return logisticsAppUserId(request);
}

/**
 * 확정 권한을 공급사 반품 화면으로만 가진 계정인가 — 그 계정은 공급사 반품만 확정한다(사용자 결정 2026-12-26).
 * 유형을 가리지 않는 화면(기타 출고 · 현황 관리) 권한이 함께 있으면 아니다.
 */
function holdsReturnScreenOnly(request: Request): boolean {
  const held = currentSession(request)?.permissions ?? [];
  return !OPERATION_PERMISSIONS[POST_ISSUE].some((code) => code !== RETURN_SCREEN && held.includes(code));
}
