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

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent, runVersioned } from '../../common/master';
import { setEtag } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import { assertTerminalQualityReadScope } from '../terminal-access/terminal-quality-read-scope';
import { DefectCodeProcessService } from './defect-code-process.service';
import { DefectCodeQuery, DefectCodeService, DefectCodeWrite } from './defect-code.service';

/** 불량코드. 화면은 `W-06-03` 「불량코드」 탭이다. */
@Controller('quality/defect-codes')
export class DefectCodeController {
  constructor(
    private readonly defectCodes: DefectCodeService,
    private readonly mappings: DefectCodeProcessService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /quality/defect-codes')
  // POP 은 P-02-14 자재 불량 등록이 고른다(장부 P-52).
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalQualityReadScope)
  list(@Query() query: DefectCodeQuery): Promise<PagedResponse<unknown>> {
    return this.defectCodes.list(query);
  }

  @Get(':defectCodeId')
  @Contract('GET /quality/defect-codes/{defectCodeId}')
  async get(
    @Param('defectCodeId', ParseIntPipe) defectCodeId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const { defectCode, editability, versionNo } = await this.defectCodes.get(defectCodeId);
    setEtag(response, versionNo);
    return { defectCode, editability };
  }

  @Post()
  @Contract('POST /quality/defect-codes')
  create(@Req() request: Request, @Body() body: DefectCodeWrite): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () =>
      this.defectCodes.create(body),
    );
  }

  @Put(':defectCodeId')
  @Contract('PUT /quality/defect-codes/{defectCodeId}')
  update(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('defectCodeId', ParseIntPipe) defectCodeId: number,
    @Body() body: DefectCodeWrite,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'defectCode', (version) =>
      this.defectCodes.update(defectCodeId, version, body),
    );
  }

  @Get(':defectCodeId/processes')
  @Contract('GET /quality/defect-codes/{defectCodeId}/processes')
  async listProcesses(@Param('defectCodeId', ParseIntPipe) defectCodeId: number): Promise<unknown> {
    return { items: await this.mappings.list(defectCodeId) };
  }

  @Post(':defectCodeId/processes')
  @Contract('POST /quality/defect-codes/{defectCodeId}/processes')
  addProcess(
    @Req() request: Request,
    @Param('defectCodeId', ParseIntPipe) defectCodeId: number,
    @Body() body: { processId: number },
  ): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () =>
      this.mappings.add(defectCodeId, body.processId, currentSession(request)?.userId),
    );
  }

  @Delete(':defectCodeId/processes/:processId')
  @Contract('DELETE /quality/defect-codes/{defectCodeId}/processes/{processId}')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeProcess(
    @Req() request: Request,
    @Param('defectCodeId', ParseIntPipe) defectCodeId: number,
    @Param('processId', ParseIntPipe) processId: number,
  ): Promise<void> {
    // ⛔ 204 다 — 본문이 없다. 멱등 기록에는 `undefined` 가 남는다.
    await runIdempotent(this.idempotency, request, HttpStatus.NO_CONTENT, async () => {
      await this.mappings.remove(defectCodeId, processId);
      return undefined;
    });
  }

  @Post(':defectCodeId\\:activate')
  @Contract('POST /quality/defect-codes/{defectCodeId}:activate')
  @HttpCode(HttpStatus.OK)
  activate(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('defectCodeId', ParseIntPipe) defectCodeId: number,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'defectCode', (version) =>
      this.defectCodes.setActive(defectCodeId, version, true),
    );
  }

  @Post(':defectCodeId\\:deactivate')
  @Contract('POST /quality/defect-codes/{defectCodeId}:deactivate')
  @HttpCode(HttpStatus.OK)
  deactivate(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('defectCodeId', ParseIntPipe) defectCodeId: number,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'defectCode', (version) =>
      this.defectCodes.setActive(defectCodeId, version, false),
    );
  }
}
