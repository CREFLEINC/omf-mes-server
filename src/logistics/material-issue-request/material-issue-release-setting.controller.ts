import { Body, Controller, Get, HttpStatus, Param, ParseIntPipe, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf } from '../../common/master';
import { userOf } from '../replenishment/replenishment-item.controller';
import { MaterialIssueReleaseSettingService, MaterialIssueReleaseSettingUpdate } from './material-issue-release-setting.service';

/** 「지금 배포」는 밀린 대기 요청을 한 건씩 배포한다 — 며칠 밀린 공장이면 기본 5초를 넘는다. */
const RELEASE_NOW_TRANSACTION = { timeout: 120_000, maxWait: 5_000 };

/** 출고 요청 0시 자동 배포 켜고 끄기(W-02-12 · 사용자 결정 2026-12-10). */
@Controller('logistics/material-issue-release-settings')
export class MaterialIssueReleaseSettingController {
  constructor(
    private readonly settings: MaterialIssueReleaseSettingService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /logistics/material-issue-release-settings')
  get(@Query('plantId', ParseIntPipe) plantId: number) {
    return this.settings.get(plantId);
  }

  @Put('plants/:plantId')
  @Contract('PUT /logistics/material-issue-release-settings/plants/{plantId}')
  async update(@Req() request: Request, @Param('plantId', ParseIntPipe) plantId: number, @Body() body: MaterialIssueReleaseSettingUpdate) {
    const appUserId = userOf(request);
    const outcome = await this.idempotency.run(
      idempotencyContextOf(request, HttpStatus.OK),
      (tx) => this.settings.update(tx, plantId, body, appUserId),
      RELEASE_NOW_TRANSACTION,
    );
    return outcome.body;
  }
}
