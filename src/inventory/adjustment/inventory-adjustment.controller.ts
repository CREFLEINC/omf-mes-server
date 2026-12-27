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
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent, runIdempotent, runVersioned } from '../../common/master';
import { ifMatchVersion, setEtag } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import { inventoryWriteActorOf } from '../inventory-write-actor';
import { assertTerminalInventoryScope } from '../terminal-access/terminal-inventory-scope';
import {
  InventoryAdjustmentQuery,
  InventoryAdjustmentQueryService,
} from './inventory-adjustment-query.service';
import {
  InventoryAdjustmentDetail,
  InventoryAdjustmentLineView,
  InventoryAdjustmentView,
} from './inventory-adjustment-view';
import {
  InventoryAdjustmentCreate,
  InventoryAdjustmentLineCreate,
} from './inventory-adjustment-rules';
import { InventoryAdjustmentUpdateService } from './inventory-adjustment-update.service';
import { InventoryAdjustmentCreated, InventoryAdjustmentService, PostAdjustmentRequest } from './inventory-adjustment.service';

/**
 * 재고 조정 7건 전부. 화면은 재고 현황 관리 `W-01-07` 이 소유한다(재고조정 `W-01-12` 탭을 합쳤다 · omf-all-around#394).
 * 계약이 조회 3건에 403 을 선언하지 않아 `manual-permissions.ts` 에 없다(I-14.md §7).
 */
@Controller('inventory/adjustments')
export class InventoryAdjustmentController {
  constructor(
    private readonly queries: InventoryAdjustmentQueryService,
    private readonly adjustments: InventoryAdjustmentService,
    private readonly updates: InventoryAdjustmentUpdateService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /inventory/adjustments')
  list(@Query() query: InventoryAdjustmentQuery): Promise<PagedResponse<InventoryAdjustmentView>> {
    return this.queries.list(query);
  }

  @Get(':inventoryAdjustmentId')
  @Contract('GET /inventory/adjustments/{inventoryAdjustmentId}')
  async get(
    @Param('inventoryAdjustmentId', ParseIntPipe) inventoryAdjustmentId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<InventoryAdjustmentDetail> {
    const { detail, versionNo } = await this.queries.get(inventoryAdjustmentId);
    setEtag(response, versionNo);
    return detail;
  }

  /**
   * 관리자 등록은 `REGISTERED`, 단말 호퍼 실측은 같은 트랜잭션에서 `POSTED`로 끝난다.
   * ⭐ 201 에 ETag 를 «내린다» — 계약이 이 자리에 헤더를 선언했다(입고 201 과 갈린다).
   * ⛔ If-Match 는 안 받는다 — 새 자원이라 대조할 버전이 없다(C-9).
   */
  @Post()
  @Contract('POST /inventory/adjustments')
  @TerminalAccess(['MOBILE'], assertTerminalInventoryScope)
  async create(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() body: InventoryAdjustmentCreate,
  ): Promise<InventoryAdjustmentDetail> {
    const result = await runCreateIdempotent<InventoryAdjustmentCreated>(this.idempotency, request, HttpStatus.CREATED, (transact) =>
      this.adjustments.create(body, inventoryWriteActorOf(request, 'POST /inventory/adjustments'), transact),
    );
    setEtag(response, result.versionNo);
    return result.detail;
  }

  /** ⛔ ETag 를 안 붙인다 — 자식 컬렉션이다(계약 미선언 · I-14.md §7). */
  @Get(':inventoryAdjustmentId/lines')
  @Contract('GET /inventory/adjustments/{inventoryAdjustmentId}/lines')
  async lines(
    @Param('inventoryAdjustmentId', ParseIntPipe) inventoryAdjustmentId: number,
  ): Promise<{ items: InventoryAdjustmentLineView[] }> {
    return { items: await this.queries.lines(inventoryAdjustmentId) };
  }

  /**
   * 라인 전량 치환. If-Match 는 «부모» `inventory_adjustment.version_no` 다(계약 · B-1-1).
   * ⭐ 200 에 ETag 를 «내린다» — 계약이 「라인을 고치면 이 헤더의 값이 오르므로 다음 상태
   * 전이(`:request-approval`·`:post`)는 이 값을 쓴다」고 적었다. 출고는 이 자리에 헤더가
   * 미선언이라 안 내렸다 — 베끼면 빠뜨린다.
   */
  @Put(':inventoryAdjustmentId/lines')
  @Contract('PUT /inventory/adjustments/{inventoryAdjustmentId}/lines')
  async replaceLines(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('inventoryAdjustmentId', ParseIntPipe) inventoryAdjustmentId: number,
    @Body() body: { items: InventoryAdjustmentLineCreate[]; itemTypeCode?: string[] },
  ): Promise<{ items: InventoryAdjustmentLineView[] }> {
    const appUserId = userOf(request);
    const items = await runVersioned<InventoryAdjustmentLineView[], 'items'>(
      this.idempotency,
      request,
      response,
      'items',
      (version) => this.updates.replaceLines(inventoryAdjustmentId, version, body.items, appUserId, body.itemTypeCode),
    );
    return { items };
  }

  /**
   * ⭐ 재고가 움직이는 순간이다. If-Match 는 `inventory_adjustment.version_no` 다.
   * ⛔ `setEtag` 를 안 부른다 — 계약이 이 200 에 헤더를 선언하지 않았다. 200 본문은 헤더
   * 하나이고 `lines` 가 없다(계약 응답 스키마 `InventoryAdjustment`).
   */
  @Post(':inventoryAdjustmentId\\:post')
  @Contract('POST /inventory/adjustments/{inventoryAdjustmentId}:post')
  // 계약 응답이 200 이다 — Nest 의 `@Post` 기본값 201 을 되돌린다.
  @HttpCode(HttpStatus.OK)
  post(
    @Req() request: Request,
    @Param('inventoryAdjustmentId', ParseIntPipe) inventoryAdjustmentId: number,
    @Body() body: PostAdjustmentRequest,
  ): Promise<InventoryAdjustmentView> {
    const version = versionOf(request);
    const appUserId = userOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, () =>
      this.adjustments.post(inventoryAdjustmentId, version, body, appUserId),
    );
  }

  /** ⭐ 202 다 — 요청을 «접수»할 뿐 결재는 결재함이 한다. 승인 유형은 서버가 낸다(본문 미수신). */
  @Post(':inventoryAdjustmentId\\:request-approval')
  @Contract('POST /inventory/adjustments/{inventoryAdjustmentId}:request-approval')
  @HttpCode(HttpStatus.ACCEPTED)
  requestApproval(
    @Req() request: Request,
    @Param('inventoryAdjustmentId', ParseIntPipe) inventoryAdjustmentId: number,
    @Body() body: { reason: string },
  ): Promise<{ approvalRequestId: number }> {
    const version = versionOf(request);
    const appUserId = userOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.ACCEPTED, () =>
      this.updates.requestApproval(inventoryAdjustmentId, version, body.reason, appUserId),
    );
  }
}

/** ⛔ 상신은 `runVersioned` 를 못 쓴다 — 202 에 ETag 가 없어 새 토큰을 내릴 자리가 없다.
 *  대신 가드가 파싱해 둔 If-Match 값을 꺼내 서비스가 «비교만» 한다(출고 선례). */
function versionOf(request: Request): number {
  const version = ifMatchVersion(request);
  if (version === undefined) {
    throw new Error('If-Match 가 없는데 가드를 지났다 — 계약 선언과 가드가 어긋났다');
  }
  return version;
}

function userOf(request: Request): number {
  const session = currentSession(request);
  if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
  return session.userId;
}
