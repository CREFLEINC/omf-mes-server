import { Body, Controller, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../../common/contract';
import { MaterialConsumptionView } from '../../material-consumption/material-consumption-view';
import { WipInputConfirmCreate, WipInputConfirmService } from './wip-input-confirm.service';

/** 관리자 반제품 투입 확인(피처 018 contracts §3) — 관리웹 W-02-05 최종 마감 구역의 반제품 대조 줄. 단말은 부를 수 없다. */
@Controller('production/work-orders')
export class WipInputConfirmController {
  constructor(private readonly confirms: WipInputConfirmService) {}

  @Post(':workOrderId/wip-inputs')
  @Contract('POST /production/work-orders/{workOrderId}/wip-inputs')
  create(@Req() request: Request, @Param('workOrderId', ParseIntPipe) workOrderId: number, @Body() body: WipInputConfirmCreate): Promise<MaterialConsumptionView> {
    return this.confirms.create(request, workOrderId, body);
  }
}
