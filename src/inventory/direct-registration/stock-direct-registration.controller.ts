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
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { ifMatchVersion, setEtag } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import {
  StockDirectRegistrationList,
  StockDirectRegistrationQuery,
  StockDirectRegistrationQueryService,
  StockDirectRegistrationView,
} from './stock-direct-registration-query.service';
import { StockDirectRegistrationCreate } from './stock-direct-registration-rules';
import { PostRegistrationRequest, StockDirectRegistrationService } from './stock-direct-registration.service';

type Body = Omit<StockDirectRegistrationView, 'versionNo'>;

/** 재고 직접 등록(omf-all-around#376) — 관리웹 `W-01-17`. 버전은 본문이 아니라 ETag 로 내린다(공유계약 A-4). */
@Controller('inventory/stock-direct-registrations')
export class StockDirectRegistrationController {
  constructor(
    private readonly queries: StockDirectRegistrationQueryService,
    private readonly registrations: StockDirectRegistrationService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /inventory/stock-direct-registrations')
  async list(
    @Query() query: StockDirectRegistrationQuery,
  ): Promise<PagedResponse<Body> & Pick<StockDirectRegistrationList, 'statusCounts'>> {
    const result = await this.queries.list(query);
    return { ...result, items: result.items.map(withoutVersion) };
  }

  @Get(':stockDirectRegistrationId')
  @Contract('GET /inventory/stock-direct-registrations/{stockDirectRegistrationId}')
  async get(
    @Param('stockDirectRegistrationId', ParseIntPipe) id: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Body> {
    return answer(response, await this.queries.get(id));
  }

  /** [등록 · 결재 상신] — 등록 기록과 결재 요청을 한 번에 만든다. */
  @Post()
  @Contract('POST /inventory/stock-direct-registrations')
  async create(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() body: StockDirectRegistrationCreate,
  ): Promise<Body> {
    const appUserId = userOf(request);
    const result = await runIdempotent(this.idempotency, request, HttpStatus.CREATED, () =>
      this.registrations.create(body, appUserId),
    );
    return answer(response, result);
  }

  /** 반려된 등록을 고쳐 다시 상신한다. */
  @Put(':stockDirectRegistrationId')
  @Contract('PUT /inventory/stock-direct-registrations/{stockDirectRegistrationId}')
  async resubmit(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('stockDirectRegistrationId', ParseIntPipe) id: number,
    @Body() body: StockDirectRegistrationCreate,
  ): Promise<Body> {
    const version = versionOf(request);
    const appUserId = userOf(request);
    const result = await runIdempotent(this.idempotency, request, HttpStatus.OK, () =>
      this.registrations.resubmit(id, version, body, appUserId),
    );
    return answer(response, result);
  }

  /** [반영] — 승인된 등록의 LOT · 재고를 만든다. */
  @Post(':stockDirectRegistrationId\\:post')
  @Contract('POST /inventory/stock-direct-registrations/{stockDirectRegistrationId}:post')
  @HttpCode(HttpStatus.OK)
  async post(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('stockDirectRegistrationId', ParseIntPipe) id: number,
    @Body() body: PostRegistrationRequest,
  ): Promise<Body> {
    const version = versionOf(request);
    const appUserId = userOf(request);
    const result = await runIdempotent(this.idempotency, request, HttpStatus.OK, () =>
      this.registrations.post(id, version, body, appUserId),
    );
    return answer(response, result);
  }
}

function answer(response: Response, view: StockDirectRegistrationView): Body {
  setEtag(response, view.versionNo);
  return withoutVersion(view);
}

function withoutVersion(view: StockDirectRegistrationView): Body {
  const { versionNo: _versionNo, ...rest } = view;
  return rest;
}

function versionOf(request: Request): number {
  const version = ifMatchVersion(request);
  if (version === undefined) throw new Error('If-Match 가 없는데 가드를 지났다 — 계약 선언과 가드가 어긋났다');
  return version;
}

function userOf(request: Request): number {
  const session = currentSession(request);
  if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
  return session.userId;
}
