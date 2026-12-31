import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { ifMatchVersion } from '../../common/optimistic-lock';
import { currentTerminal } from '../../auth/terminal-context';
import { ShipmentCompletionBody, ShipmentCompletionResult, ShipmentCompletionService } from './shipment-completion.service';
import { ShipmentRequestCompletionView } from './shipment-completion-view';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import { ShipmentLotManagementCode, ShipmentLotCodeService } from './shipment-lot-code.service';
import { ShipmentLotPick, ShipmentLotPickResult, ShipmentLotPickService } from './shipment-lot-pick.service';
import { ShipmentLotReplaceResult, ShipmentLotReplaceService } from './shipment-lot-replace.service';
import { ShipmentLotUnpick, ShipmentLotUnpickResult, ShipmentLotUnpickService } from './shipment-lot-unpick.service';
import { TerminalShipmentScope } from './shipment-request-scope';
import { ShipmentRequestLotView } from './shipment-request-view';

const PICK_LOT = 'POST /logistics/shipment-requests/{shipmentRequestId}/lines/{shipmentRequestLineId}:pick-lot';
const REPLACE = 'POST /logistics/shipment-request-lots/{shipmentRequestLotId}:replace';
const UNPICK = 'POST /logistics/shipment-request-lots/{shipmentRequestLotId}:unpick';
const MANAGEMENT_CODE = 'PUT /logistics/shipment-request-lots/{shipmentRequestLotId}/management-code';
const COMPLETE = 'POST /logistics/shipment-requests/{shipmentRequestId}:complete';

/**
 * 출하 지시서 피킹 LOT(피처 010 · omf-all-around#305) — PDA LOT 통째 피킹.
 * ⛔ 409 봉투가 계열(`ShipmentConflictResponse`)이라 `FAMILY_CONFLICT_CODE` 를 넘긴다(`family-conflict-code.spec.ts`).
 */
/** 단말 범위(공장·창고) — 피킹 줄 고르기가 이 범위 안 줄만 본다(피처 012 R-2). 세션 호출은 없다. */
function terminalScopeOf(request: Request): TerminalShipmentScope | undefined {
  const terminal = currentTerminal(request);
  return terminal === undefined ? undefined : { plantId: terminal.plantId, warehouseId: terminal.warehouseId ?? null };
}

@Controller('logistics')
export class ShipmentRequestLotController {
  constructor(
    private readonly picks: ShipmentLotPickService,
    private readonly replaces: ShipmentLotReplaceService,
    private readonly unpicks: ShipmentLotUnpickService,
    private readonly codes: ShipmentLotCodeService,
    private readonly completions: ShipmentCompletionService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('shipment-requests/:shipmentRequestId/lines/:shipmentRequestLineId\\:pick-lot')
  @Contract('POST /logistics/shipment-requests/{shipmentRequestId}/lines/{shipmentRequestLineId}:pick-lot')
  // 출하 공정 단순화(피처 010) — PDA LOT 통째 피킹. 소유는 지시서 이행 공장 = 단말 공장.
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  pickLot(
    @Req() request: Request,
    @Param('shipmentRequestId', ParseIntPipe) shipmentRequestId: number,
    @Param('shipmentRequestLineId', ParseIntPipe) shipmentRequestLineId: number,
    @Body() body: ShipmentLotPick,
  ): Promise<ShipmentLotPickResult> {
    return runCreateIdempotent(
      this.idempotency,
      request,
      HttpStatus.OK,
      (transact) => this.picks.pickLot(shipmentRequestId, shipmentRequestLineId, body, logisticsWriteActorOf(request, PICK_LOT), terminalScopeOf(request), transact),
      FAMILY_CONFLICT_CODE,
    );
  }

  /** OQC 불합격 피킹 LOT 교체(PDA [교체]) — 본문 없음. */
  @Post('shipment-request-lots/:shipmentRequestLotId\\:replace')
  @Contract('POST /logistics/shipment-request-lots/{shipmentRequestLotId}:replace')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  replace(
    @Req() request: Request,
    @Param('shipmentRequestLotId', ParseIntPipe) shipmentRequestLotId: number,
  ): Promise<ShipmentLotReplaceResult> {
    return runCreateIdempotent(
      this.idempotency,
      request,
      HttpStatus.OK,
      (transact) => this.replaces.replace(shipmentRequestLotId, logisticsWriteActorOf(request, REPLACE), transact),
      FAMILY_CONFLICT_CODE,
    );
  }

  /** 피킹 빼기(PDA [빼기] · omf-all-around#403) — 예약만 풀고 LOT 품질 상태는 그대로. 사유 필수. */
  @Post('shipment-request-lots/:shipmentRequestLotId\\:unpick')
  @Contract('POST /logistics/shipment-request-lots/{shipmentRequestLotId}:unpick')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  unpick(
    @Req() request: Request,
    @Param('shipmentRequestLotId', ParseIntPipe) shipmentRequestLotId: number,
    @Body() body: ShipmentLotUnpick,
  ): Promise<ShipmentLotUnpickResult> {
    return runCreateIdempotent(
      this.idempotency,
      request,
      HttpStatus.OK,
      (transact) => this.unpicks.unpick(shipmentRequestLotId, body, logisticsWriteActorOf(request, UNPICK), transact),
      FAMILY_CONFLICT_CODE,
    );
  }

  /** 출하 관리 코드(스캔·직접 입력) — PICKED 일 때만. */
  @Put('shipment-request-lots/:shipmentRequestLotId/management-code')
  @Contract('PUT /logistics/shipment-request-lots/{shipmentRequestLotId}/management-code')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  saveManagementCode(
    @Req() request: Request,
    @Param('shipmentRequestLotId', ParseIntPipe) shipmentRequestLotId: number,
    @Body() body: ShipmentLotManagementCode,
  ): Promise<ShipmentRequestLotView> {
    return runCreateIdempotent(
      this.idempotency,
      request,
      HttpStatus.OK,
      (transact) => this.codes.save(shipmentRequestLotId, body, logisticsWriteActorOf(request, MANAGEMENT_CODE), transact),
      FAMILY_CONFLICT_CODE,
    );
  }

  /**
   * 지시서 코드(`SHPREQ:{no}`) 해석 + 출하 완료 확인 값(POP P-04-07 · PDA 코드 보기). 단말이면 그 공장 지시서만.
   * ⛔ `shipment-requests/:id` 와 다른 경로 조각(`shipment-requests:lookup`)이라 겹치지 않는다.
   */
  @Get('shipment-requests\\:lookup')
  @Contract('GET /logistics/shipment-requests:lookup')
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalLogisticsScope)
  lookup(@Req() request: Request, @Query('code') code: string | undefined): Promise<ShipmentRequestCompletionView> {
    return this.completions.lookup(code, currentTerminal(request)?.plantId);
  }

  /** 출하 완료 — POP 전용. `If-Match` 는 확인 화면이 받은 지시서 판(선택). */
  @Post('shipment-requests/:shipmentRequestId\\:complete')
  @Contract('POST /logistics/shipment-requests/{shipmentRequestId}:complete')
  @TerminalAccess(['POP'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  complete(
    @Req() request: Request,
    @Param('shipmentRequestId', ParseIntPipe) shipmentRequestId: number,
    @Body() body: ShipmentCompletionBody,
  ): Promise<ShipmentCompletionResult> {
    return runCreateIdempotent(
      this.idempotency,
      request,
      HttpStatus.OK,
      (transact) => this.completions.complete(shipmentRequestId, body, ifMatchVersion(request), logisticsWriteActorOf(request, COMPLETE), transact),
      FAMILY_CONFLICT_CODE,
    );
  }
}
