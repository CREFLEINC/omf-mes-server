import { TerminalAccess } from '../../auth/terminal-access';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { InboundVarianceView } from './inbound-variance-view';
import { InboundVarianceCreateInput, InboundVarianceService } from './inbound-variance.service';

/** 입하 차이 조회·등록 — 경로 축이 입하가 아니라 `inbound-receipt-lines` 다(계약). */
@Controller('logistics/inbound-receipt-lines')
export class InboundVarianceController {
  constructor(
    private readonly variances: InboundVarianceService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get(':inboundReceiptLineId/variances')
  @Contract('GET /logistics/inbound-receipt-lines/{inboundReceiptLineId}/variances')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  async list(
    @Param('inboundReceiptLineId', ParseIntPipe) inboundReceiptLineId: number,
  ): Promise<{ items: InboundVarianceView[] }> {
    return { items: await this.variances.list(inboundReceiptLineId) };
  }

  @Post(':inboundReceiptLineId/variances')
  @Contract('POST /logistics/inbound-receipt-lines/{inboundReceiptLineId}/variances')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  create(
    @Req() request: Request,
    @Param('inboundReceiptLineId', ParseIntPipe) inboundReceiptLineId: number,
    @Body() body: InboundVarianceCreateInput,
  ): Promise<InboundVarianceView> {
    // ⛔ ETag 가 없다 — 「한 번 등록하면 고칠 수 없다」라 대조할 버전 자체가 없다(계약).
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) =>
      this.variances.create(inboundReceiptLineId, body,
        logisticsWriteActorOf(request, 'POST /logistics/inbound-receipt-lines/{inboundReceiptLineId}/variances'), transact),
    );
  }
}
