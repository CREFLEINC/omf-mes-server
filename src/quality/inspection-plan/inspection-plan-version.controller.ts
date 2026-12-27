import {
  Body,
  Controller,
  Delete,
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
import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent, runVersioned } from '../../common/master';
import { setEtag } from '../../common/optimistic-lock';
import { assertTerminalQualityReadScope, currentTerminalQualityReadScope } from '../terminal-access/terminal-quality-read-scope';
import {
  InspectionPlanVersionService,
  ItemSpecUpsert,
  VersionCreate,
  VersionWrite,
} from './inspection-plan-version.service';

/** 검사기준 버전. 화면은 `W-06-02` 의 버전 목록·상세·항목 격자다. */
@Controller('quality/inspection-plan-versions')
export class InspectionPlanVersionController {
  constructor(
    private readonly versions: InspectionPlanVersionService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /quality/inspection-plan-versions')
  async list(@Query('inspectionPlanId', ParseIntPipe) inspectionPlanId: number): Promise<unknown> {
    return { items: await this.versions.list(inspectionPlanId) };
  }

  @Get(':inspectionPlanVersionId')
  @Contract('GET /quality/inspection-plan-versions/{inspectionPlanVersionId}')
  @TerminalAccess(['POP'], assertTerminalQualityReadScope)
  async get(
    @Req() request: Request,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const { versionNo, ...detail } = await this.versions.get(versionId, currentTerminalQualityReadScope(request));
    setEtag(response, versionNo);
    return detail;
  }

  @Post()
  @Contract('POST /quality/inspection-plan-versions')
  create(@Req() request: Request, @Body() body: VersionCreate): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () =>
      this.versions.create(body, {}, actorOf(request)),
    );
  }

  @Put(':inspectionPlanVersionId')
  @Contract('PUT /quality/inspection-plan-versions/{inspectionPlanVersionId}')
  update(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
    @Body() body: VersionWrite,
  ): Promise<unknown> {
    return runVersioned(
      this.idempotency,
      request,
      response,
      'inspectionPlanVersion',
      (version) => this.versions.update(versionId, version, body, {}, actorOf(request)),
    );
  }

  @Delete(':inspectionPlanVersionId')
  @Contract('DELETE /quality/inspection-plan-versions/{inspectionPlanVersionId}')
  @HttpCode(HttpStatus.NO_CONTENT)
  async discard(
    @Req() request: Request,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
  ): Promise<void> {
    await runIdempotent(this.idempotency, request, HttpStatus.NO_CONTENT, async () => {
      await this.versions.discard(versionId, actorOf(request));
      return undefined;
    });
  }

  @Get(':inspectionPlanVersionId/items')
  @Contract('GET /quality/inspection-plan-versions/{inspectionPlanVersionId}/items')
  @TerminalAccess(['POP'], assertTerminalQualityReadScope)
  async listItems(
    @Req() request: Request,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
  ): Promise<unknown> {
    return { items: await this.versions.withXrf(await this.versions.listItems(versionId, currentTerminalQualityReadScope(request))) };
  }

  @Put(':inspectionPlanVersionId/items')
  @Contract('PUT /quality/inspection-plan-versions/{inspectionPlanVersionId}/items')
  async replaceItems(
    @Req() request: Request,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
    @Body() body: { items: ItemSpecUpsert[] },
  ): Promise<unknown> {
    // ⚠ 「컬렉션 전체 치환이라 IfMatchVersion 을 쓰지 않는다 — 409 는 없다」(계약).
    return runIdempotent(this.idempotency, request, HttpStatus.OK, async () => ({
      items: await this.versions.withXrf(await this.versions.replaceItems(versionId, body.items, actorOf(request))),
    }));
  }

  @Post(':inspectionPlanVersionId\\:confirm')
  @Contract('POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:confirm')
  @HttpCode(HttpStatus.OK)
  confirm(
    @Req() request: Request,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
  ): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.OK, async () =>
      this.header(await this.versions.confirm(versionId, actorOf(request))),
    );
  }

  @Post(':inspectionPlanVersionId\\:obsolete')
  @Contract('POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:obsolete')
  @HttpCode(HttpStatus.OK)
  obsolete(
    @Req() request: Request,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
  ): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.OK, async () =>
      this.header(await this.versions.obsolete(versionId, actorOf(request))),
    );
  }

  /** 사용 중지 → 확정(재사용 · omf-all-around#258). */
  @Post(':inspectionPlanVersionId\\:reactivate')
  @Contract('POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:reactivate')
  @HttpCode(HttpStatus.OK)
  reactivate(
    @Req() request: Request,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
  ): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.OK, async () =>
      this.header(await this.versions.reactivate(versionId, actorOf(request))),
    );
  }

  @Post(':inspectionPlanVersionId\\:new-revision')
  @Contract('POST /quality/inspection-plan-versions/{inspectionPlanVersionId}:new-revision')
  @HttpCode(HttpStatus.CREATED)
  newRevision(
    @Req() request: Request,
    @Param('inspectionPlanVersionId', ParseIntPipe) versionId: number,
  ): Promise<unknown> {
    // ⛔ 201 이다 — 새 버전이 «생긴다». 멱등 재전송이 같은 버전을 돌려줘야 한다.
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, async () =>
      this.header(await this.versions.newRevision(versionId, actorOf(request))),
    );
  }

  /** 전이·발행은 헤더만 낸다 — 「응답은 헤더(버전)만 반환한다」(계약). */
  private async header(versionId: number): Promise<unknown> {
    const { inspectionPlanVersion } = await this.versions.get(versionId);
    return inspectionPlanVersion;
  }
}

/** 변경 이력의 처리자 — 세션 사용자(#196). 세션이 없으면 null 로 남긴다. */
function actorOf(request: Request): number | null {
  return currentSession(request)?.userId ?? null;
}
