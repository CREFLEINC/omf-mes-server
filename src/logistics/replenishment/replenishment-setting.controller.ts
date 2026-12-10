import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { idempotencyContextOf, runIdempotent } from '../../common/master';
import { userOf } from './replenishment-item.controller';
import { ReplenishmentRunService, ReplenishmentRunView } from './replenishment-run.service';
import { ReplenishmentAutoUpdate, ReplenishmentSettingService, ReplenishmentWarehouseSettingUpdate } from './replenishment-setting.service';

/** 지금 실행은 창고 하나지만 관리 품목·출고 자재 창고가 많으면 기본 5초를 넘을 수 있다. */
const RUN_NOW_TRANSACTION = { timeout: 30_000, maxWait: 5_000 };

/** 생산 창고 보충 — 자동 보충 실행 시각(W-02-12 · 피처 004). 공장 기본 시각은 운영 정책 경로로 저장한다. */
@Controller('logistics/replenishment-settings')
export class ReplenishmentSettingController {
  constructor(
    private readonly settings: ReplenishmentSettingService,
    private readonly runs: ReplenishmentRunService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /logistics/replenishment-settings')
  get(@Query('plantId', ParseIntPipe) plantId: number) {
    return this.settings.get(plantId);
  }

  @Get('warehouses/:warehouseId/history')
  @Contract('GET /logistics/replenishment-settings/warehouses/{warehouseId}/history')
  history(@Param('warehouseId', ParseIntPipe) warehouseId: number, @Query() query: { page?: unknown; size?: unknown }) {
    return this.runs.history(warehouseId, query);
  }

  @Put('warehouses/:warehouseId')
  @Contract('PUT /logistics/replenishment-settings/warehouses/{warehouseId}')
  update(
    @Req() request: Request,
    @Param('warehouseId', ParseIntPipe) warehouseId: number,
    @Body() body: ReplenishmentWarehouseSettingUpdate,
  ) {
    const appUserId = userOf(request);
    return runIdempotent(this.idempotency, request, HttpStatus.OK, (tx) => this.settings.update(tx, warehouseId, body, appUserId));
  }

  /** 정해진 시각 실행 켜고 끄기 — 「지금 한 번 실행하고 내일부터」는 지금 실행과 같은 시간을 쓴다. */
  @Put('warehouses/:warehouseId/auto')
  @Contract('PUT /logistics/replenishment-settings/warehouses/{warehouseId}/auto')
  async setAuto(@Req() request: Request, @Param('warehouseId', ParseIntPipe) warehouseId: number, @Body() body: ReplenishmentAutoUpdate) {
    const appUserId = userOf(request);
    const outcome = await this.idempotency.run(
      idempotencyContextOf(request, HttpStatus.OK),
      (tx) => this.settings.setAuto(tx, warehouseId, body, appUserId),
      RUN_NOW_TRANSACTION,
    );
    return outcome.body;
  }

  /**
   * 지금 실행 — 실행은 자기 트랜잭션들로 돈다(채번은 밖 · 실패 기록은 따로 · 실적 등록과 같은 가름). 멱등 기록은 응답만 담아
   * 같은 키 재전송은 다시 돌지 않고 처음 기록을 돌려준다.
   */
  @Post('warehouses/:warehouseId\\:run')
  @HttpCode(HttpStatus.OK)
  @Contract('POST /logistics/replenishment-settings/warehouses/{warehouseId}:run')
  async runNow(@Req() request: Request, @Param('warehouseId', ParseIntPipe) warehouseId: number): Promise<ReplenishmentRunView> {
    const appUserId = userOf(request);
    const outcome = await this.idempotency.run(
      idempotencyContextOf(request, HttpStatus.OK),
      () => this.runs.runNow(warehouseId, appUserId),
      RUN_NOW_TRANSACTION,
    );
    return outcome.body;
  }
}
