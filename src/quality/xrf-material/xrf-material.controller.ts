import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { ReferenceQuery, runIdempotent, runVersioned } from '../../common/master';
import { setEtag } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import { XrfMaterialService, XrfMaterialView, XrfMaterialWrite } from './xrf-material.service';

/** XRF 재질별 한도 — 화면 `W-06-27`(사용자 결정 2026-12-17). */
@Controller('quality/xrf-materials')
export class XrfMaterialController {
  constructor(
    private readonly materials: XrfMaterialService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /quality/xrf-materials')
  list(@Query() query: ReferenceQuery): Promise<PagedResponse<XrfMaterialView>> {
    return this.materials.list(query);
  }

  @Get(':xrfMaterialId')
  @Contract('GET /quality/xrf-materials/{xrfMaterialId}')
  async get(
    @Param('xrfMaterialId', ParseIntPipe) xrfMaterialId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<XrfMaterialView> {
    const { xrfMaterial, versionNo } = await this.materials.get(xrfMaterialId);
    setEtag(response, versionNo);
    return xrfMaterial;
  }

  @Post()
  @Contract('POST /quality/xrf-materials')
  create(@Req() request: Request, @Body() body: XrfMaterialWrite): Promise<XrfMaterialView> {
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () =>
      this.materials.create(body, currentSession(request)?.userId),
    );
  }

  @Put(':xrfMaterialId')
  @Contract('PUT /quality/xrf-materials/{xrfMaterialId}')
  update(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('xrfMaterialId', ParseIntPipe) xrfMaterialId: number,
    @Body() body: XrfMaterialWrite,
  ): Promise<XrfMaterialView> {
    return runVersioned<XrfMaterialView, 'xrfMaterial'>(this.idempotency, request, response, 'xrfMaterial', (version) =>
      this.materials.update(xrfMaterialId, version, body, currentSession(request)?.userId),
    );
  }

  @Post(':xrfMaterialId\\:deactivate')
  @Contract('POST /quality/xrf-materials/{xrfMaterialId}:deactivate')
  @HttpCode(HttpStatus.OK)
  deactivate(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('xrfMaterialId', ParseIntPipe) xrfMaterialId: number,
  ): Promise<XrfMaterialView> {
    return runVersioned<XrfMaterialView, 'xrfMaterial'>(this.idempotency, request, response, 'xrfMaterial', (version) =>
      this.materials.setActive(xrfMaterialId, version, false, currentSession(request)?.userId),
    );
  }

  @Post(':xrfMaterialId\\:activate')
  @Contract('POST /quality/xrf-materials/{xrfMaterialId}:activate')
  @HttpCode(HttpStatus.OK)
  activate(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('xrfMaterialId', ParseIntPipe) xrfMaterialId: number,
  ): Promise<XrfMaterialView> {
    return runVersioned<XrfMaterialView, 'xrfMaterial'>(this.idempotency, request, response, 'xrfMaterial', (version) =>
      this.materials.setActive(xrfMaterialId, version, true, currentSession(request)?.userId),
    );
  }
}
