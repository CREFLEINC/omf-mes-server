import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { IdempotencyService } from '../../common/idempotency';
import { runVersioned } from '../../common/master';
import { setEtag } from '../../common/optimistic-lock';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { PickUnitRegister, PickUnitService, PickUnitView } from './pick-unit.service';

const REGISTER = 'POST /logistics/pick-units:register';

/** 피킹 단위 조회 · 등록 — PDA 피킹 화면(M-01-08)만 쓴다(사용자 승인 2026-12-30). */
@Controller('logistics')
export class PickUnitController {
  constructor(private readonly units: PickUnitService, private readonly idempotency: IdempotencyService) {}

  @Get('pick-units')
  @Contract('GET /logistics/pick-units')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  async get(@Req() request: Request, @Res({ passthrough: true }) response: Response, @Query('lotNo') lotNo: string): Promise<PickUnitView> {
    const { pickUnit, versionNo } = await this.units.get(warehouseOf(request), lotNo);
    setEtag(response, versionNo);
    return pickUnit;
  }

  @Post('pick-units\\:register')
  @HttpCode(HttpStatus.OK)
  @Contract(REGISTER)
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  register(@Req() request: Request, @Res({ passthrough: true }) response: Response, @Body() body: PickUnitRegister): Promise<PickUnitView> {
    const warehouseId = warehouseOf(request);
    const actor = logisticsWriteActorOf(request, REGISTER);
    return runVersioned<PickUnitView, 'pickUnit'>(this.idempotency, request, response, 'pickUnit', (version, tx) => this.units.register(tx, warehouseId, version, body, actor));
  }
}

function warehouseOf(request: Request): bigint {
  const warehouseId = currentTerminal(request)?.warehouseId ?? null;
  if (warehouseId !== null) return warehouseId;
  throw new ContractException(HttpStatus.UNAUTHORIZED, [
    { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '창고가 지정된 PDA 에서만 쓸 수 있습니다.' },
  ]);
}
