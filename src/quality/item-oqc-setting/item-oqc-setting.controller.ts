import { Body, Controller, Get, HttpStatus, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { ItemOqcSettingService, ItemOqcSettingUpdate, ItemOqcSettingView } from './item-oqc-setting.service';

/** 공장별 품목 OQC 자동 의뢰 지정(사용자 결정 2026-12-21). 화면은 OQC 검사 관리(W-04-03). */
@Controller('quality/item-oqc-settings')
export class ItemOqcSettingController {
  constructor(
    private readonly settings: ItemOqcSettingService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /quality/item-oqc-settings')
  list(@Req() request: Request, @Query('plantId') plantId: number, @Query('enabled') enabled?: boolean): Promise<{ items: ItemOqcSettingView[] }> {
    return this.settings.list(Number(plantId), currentSession(request)?.scopes ?? [], enabled === undefined ? undefined : String(enabled) === 'true');
  }

  @Put()
  @Contract('PUT /quality/item-oqc-settings')
  save(@Req() request: Request, @Body() body: ItemOqcSettingUpdate): Promise<ItemOqcSettingView> {
    const session = currentSession(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, (tx) => this.settings.save(tx, body, session?.scopes ?? [], session?.userId));
  }
}
