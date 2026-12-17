import { Body, Controller, Get, HttpStatus, Put, Req } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { ErpPlantSettingService, PlantSettingList, PlantSettingUpdate } from './plant-setting.service';

/** 공장별 ERP 받기 · 보내기. 스위치는 관리웹 「ERP 연동 현황·이력」(W-06-10)에 있다. */
@Controller('integration/erp-plant-settings')
export class ErpPlantSettingController {
  constructor(
    private readonly settings: ErpPlantSettingService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /integration/erp-plant-settings')
  list(): Promise<PlantSettingList> {
    return this.settings.list();
  }

  @Put()
  @Contract('PUT /integration/erp-plant-settings')
  save(@Req() request: Request, @Body() body: { items: PlantSettingUpdate[] }): Promise<PlantSettingList> {
    return runIdempotent(this.idempotency, request, HttpStatus.OK, (tx) =>
      this.settings.save(tx, body.items, currentSession(request)?.userId),
    );
  }
}
