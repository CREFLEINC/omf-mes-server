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
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { ATTACHMENT_UPLOAD_OPTIONS } from '../../common/attachment-storage';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { ifMatchVersion, setEtag } from '../../common/optimistic-lock';
import { assertTerminalMaintenanceReadScope } from '../terminal-access/terminal-maintenance-read-scope';
import { assertTerminalMaintenanceScope } from '../terminal-access/terminal-maintenance-scope';
import {
  BreakdownComplete,
  BreakdownHandlingService,
  BreakdownHandlingUpdate,
} from './breakdown-handling.service';
import {
  BreakdownList,
  BreakdownQuery,
  BreakdownQueryService,
} from './breakdown-query.service';
import { BreakdownView } from './breakdown-view';
import {
  BreakdownCreate,
  BreakdownCreateService,
} from './breakdown-create.service';
import {
  breakdownManagementContext,
  breakdownWriteContext,
} from './breakdown-write-context';
import { BreakdownAttachmentService } from './breakdown-attachment.service';

@Controller('maintenance/breakdowns')
export class BreakdownController {
  constructor(
    private readonly queries: BreakdownQueryService,
    private readonly creates: BreakdownCreateService,
    private readonly handling: BreakdownHandlingService,
    private readonly idempotency: IdempotencyService,
    private readonly attachments: BreakdownAttachmentService,
  ) {}

  @Get()
  @Contract('GET /maintenance/breakdowns')
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalMaintenanceReadScope)
  list(@Query() query: BreakdownQuery): Promise<BreakdownList> {
    return this.queries.list(query);
  }

  @Get(':breakdownId')
  @Contract('GET /maintenance/breakdowns/{breakdownId}')
  async get(
    @Param('breakdownId', ParseIntPipe) breakdownId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BreakdownView> {
    const { view, versionNo } = await this.queries.get(breakdownId);
    setEtag(response, versionNo);
    return view;
  }

  @Post()
  @Contract('POST /maintenance/breakdowns')
  @TerminalAccess(['MOBILE'], assertTerminalMaintenanceScope)
  create(
    @Req() request: Request,
    @Body() body: BreakdownCreate,
  ): Promise<BreakdownView> {
    return this.creates.create(body, breakdownWriteContext(request));
  }

  @Post(':breakdownId/attachments')
  @Contract('POST /maintenance/breakdowns/{breakdownId}/attachments')
  @TerminalAccess(['MOBILE'], assertTerminalMaintenanceScope)
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(FileInterceptor('file', ATTACHMENT_UPLOAD_OPTIONS))
  uploadAttachment(
    @Req() request: Request,
    @Param('breakdownId', ParseIntPipe) breakdownId: number,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.attachments.upload(breakdownId, file, request);
  }

  @Put(':breakdownId')
  @Contract('PUT /maintenance/breakdowns/{breakdownId}')
  async update(
    @Req() request: Request,
    @Param('breakdownId', ParseIntPipe) breakdownId: number,
    @Body() body: BreakdownHandlingUpdate,
  ): Promise<BreakdownView> {
    const version = requiredVersion(request);
    const context = breakdownManagementContext(request);
    const outcome = await this.idempotency.run(context, (tx) =>
      this.handling.updateWithin(tx, breakdownId, version, body, context),
    );
    return outcome.body;
  }

  @Post(':breakdownId\\:start-handling')
  @Contract('POST /maintenance/breakdowns/{breakdownId}:start-handling')
  @HttpCode(HttpStatus.OK)
  async startHandling(
    @Req() request: Request,
    @Param('breakdownId', ParseIntPipe) breakdownId: number,
  ): Promise<BreakdownView> {
    const version = requiredVersion(request);
    const context = breakdownManagementContext(request);
    const outcome = await this.idempotency.run(context, (tx) =>
      this.handling.startWithin(tx, breakdownId, version, context),
    );
    return outcome.body;
  }

  @Post(':breakdownId\\:complete')
  @Contract('POST /maintenance/breakdowns/{breakdownId}:complete')
  @HttpCode(HttpStatus.OK)
  async complete(
    @Req() request: Request,
    @Param('breakdownId', ParseIntPipe) breakdownId: number,
    @Body() body: BreakdownComplete,
  ): Promise<BreakdownView> {
    const version = requiredVersion(request);
    const context = breakdownManagementContext(request);
    const outcome = await this.idempotency.run(context, (tx) =>
      this.handling.completeWithin(tx, breakdownId, version, body, context),
    );
    return outcome.body;
  }
}

function requiredVersion(request: Request): number {
  const version = ifMatchVersion(request);
  if (version === undefined) {
    throw new Error('If-Match 가 없는데 가드를 지났습니다.');
  }
  return version;
}
