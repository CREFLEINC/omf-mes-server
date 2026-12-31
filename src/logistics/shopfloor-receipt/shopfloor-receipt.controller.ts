import { TerminalAccess } from '../../auth/terminal-access';
import { logisticsWriteActorOf } from '../logistics-write-actor';
import { currentTerminal } from '../../auth/terminal-context';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';

import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { PagedResponse } from '../../common/pagination';
import { assertTerminalLogisticsScope } from '../terminal-access/terminal-logistics-scope';
import {
  ShopfloorReceiptQuery,
  ShopfloorReceiptQueryService,
} from './shopfloor-receipt-query.service';
import { ShopfloorReceiptCancel, ShopfloorReceiptCancelService } from './shopfloor-receipt-cancel.service';
import { ShopfloorReceiptDetail, ShopfloorReceiptView } from './shopfloor-receipt-view';
import { ShopfloorReceiptCreate, ShopfloorReceiptService } from './shopfloor-receipt.service';

/**
 * 생산창고 입고 조회 2건 + 등록 1건. 소유 화면 조회는 `P-02-03`(I-9.md R-12) · 등록은
 * `M-01-09`(`derived-permissions.ts:186`).
 * ⛔ 조회 둘은 ETag 를 안 내린다 — 계약이 응답 헤더를 선언하지 않는다(I-9.md §1-1).
 * 403 도 미선언이라 권한 표를 손대지 않는다 — `derived-permissions.ts:70·71` 에 이미
 * `P-02-03` 이 등재돼 있으나 가드는 계약이 403 을 선언한 자리에서만 본다.
 */
@Controller('logistics/shopfloor-receipts')
export class ShopfloorReceiptController {
  constructor(
    private readonly queries: ShopfloorReceiptQueryService,
    private readonly receipts: ShopfloorReceiptService,
    private readonly cancels: ShopfloorReceiptCancelService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /logistics/shopfloor-receipts')
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalLogisticsScope)
  list(@Req() request: Request, @Query() query: ShopfloorReceiptQuery): Promise<PagedResponse<ShopfloorReceiptView>> {
    return this.queries.list(query, currentTerminal(request)?.plantId);
  }

  @Get(':shopfloorReceiptId')
  @Contract('GET /logistics/shopfloor-receipts/{shopfloorReceiptId}')
  @TerminalAccess(['POP'], assertTerminalLogisticsScope)
  get(
    @Param('shopfloorReceiptId', ParseIntPipe) shopfloorReceiptId: number,
  ): Promise<ShopfloorReceiptDetail> {
    return this.queries.get(shopfloorReceiptId);
  }

  /**
   * 등록. ⛔ **ETag 를 안 내린다** — 계약 201 에 `headers` 가 없어 `runVersioned` 를 쓸 수
   * 없다(`material-issue-request.controller.ts:64-67` 그대로). `If-Match` 는 「선택」이라
   * **받되 무시한다** — 신규 생성이라 대조할 `version_no` 가 아직 없다. 400 도 내지 않는다.
   * `X-Worker-No` 는 계약 검증 가드가 안 보는 헤더라 서비스가 손으로 본다(`picking.controller.ts:70-74`
   * 모양).
   */
  @Post()
  @Contract('POST /logistics/shopfloor-receipts')
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  create(
    @Req() request: Request,
    @Body() body: ShopfloorReceiptCreate,
  ): Promise<ShopfloorReceiptDetail> {
    const actor = logisticsWriteActorOf(request, 'POST /logistics/shopfloor-receipts');
    const workerNo = request.headers['x-worker-no'];
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) =>
      this.receipts.create(body, actor, typeof workerNo === 'string' ? workerNo : undefined, transact),
    );
  }

  /** 수령 취소(W-02-12 · 받은 창고의 PDA) — 버전은 본문 `versionNo` 로 본다. */
  @Post(':shopfloorReceiptId\\:cancel')
  @Contract('POST /logistics/shopfloor-receipts/{shopfloorReceiptId}:cancel')
  // 잘못 확정한 수령을 받은 창고의 PDA 가 결재 없이 취소한다(사용자 결정 2026-12-25 · PDA 출고 취소와 같은 기준).
  @TerminalAccess(['MOBILE'], assertTerminalLogisticsScope)
  @HttpCode(HttpStatus.OK)
  cancel(
    @Req() request: Request,
    @Param('shopfloorReceiptId', ParseIntPipe) shopfloorReceiptId: number,
    @Body() body: ShopfloorReceiptCancel,
  ): Promise<ShopfloorReceiptDetail> {
    const actor = logisticsWriteActorOf(request, 'POST /logistics/shopfloor-receipts/{shopfloorReceiptId}:cancel');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.cancels.cancel(shopfloorReceiptId, body, actor, transact));
  }
}
