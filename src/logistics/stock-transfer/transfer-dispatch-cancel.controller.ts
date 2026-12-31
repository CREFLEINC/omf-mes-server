import { Body, Controller, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { StockTransferView } from './stock-transfer-view';
import { TransferDispatchCancelService } from './transfer-dispatch-cancel.service';

const OPERATION = 'POST /logistics/stock-transfers/{stockTransferId}:cancel';

@Controller('logistics/stock-transfers')
export class TransferDispatchCancelController {
  constructor(
    private readonly cancels: TransferDispatchCancelService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post(':stockTransferId\\:cancel')
  @Contract(OPERATION)
  // 받기 전에 잘못 보낸 이동을 보낸 창고의 PDA 가 결재 없이 취소한다(사용자 결정 2026-12-25 · PDA 출고 취소와 같은 기준).
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  cancel(
    @Req() request: Request,
    @Param('stockTransferId', ParseIntPipe) stockTransferId: number,
    @Body() body: { versionNo: number; cancelReason: string },
  ): Promise<StockTransferView> {
    const actor = logisticsWriteActorOf(request, OPERATION);
    // 같은 권한(M-01-10)을 가진 계정이 불러도 열지 않는다 — 물건이 있는 창고의 작업자가 취소한다.
    if (actor.terminalAudit === undefined) {
      throw new ContractException(HttpStatus.FORBIDDEN, [
        { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: 'PDA 에서만 반출을 취소할 수 있습니다.' },
      ]);
    }
    const terminalActor = actor.terminalAudit;
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) =>
      this.cancels.cancel(BigInt(stockTransferId), body.versionNo, body.cancelReason, terminalActor, transact),
    );
  }
}
