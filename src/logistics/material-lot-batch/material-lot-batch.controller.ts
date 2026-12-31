import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runCreateIdempotent } from '../../common/master';
import { PagedResponse } from '../../common/pagination';
import type { MaterialLotBatchActor } from '../../core/lot';
import { assertTerminalMaterialLotScope, materialLotWriteActorOf } from '../terminal-access/terminal-material-lot-scope';
import {
  MaterialLotBatchQuery,
  MaterialLotBatchQueryService,
  MaterialLotBatchRowView,
  WaitingMaterialLotGroupView,
  WaitingMaterialLotQuery,
} from './material-lot-batch-query.service';
import { MaterialLotBatchCreate, MaterialLotBatchCreated, MaterialLotBatchService } from './material-lot-batch.service';
import { MaterialLotDivide, MaterialLotDivideService } from './material-lot-divide.service';
import { MaterialLotPairQuery, MaterialLotPairService } from './material-lot-pair.service';
import { MaterialLotPurchaseOrderQuery, MaterialLotPurchaseOrderService } from './material-lot-purchase-order.service';
import { MaterialLotRevise, MaterialLotReviseService } from './material-lot-revise.service';
import { MaterialLotTabQuery, MaterialLotTabRowView, MaterialLotTabService } from './material-lot-tab.service';

/** 자재 관리 LOT 발행(POP P-01-01 · 웹 W-01-14) — 피처 005 §1. */
@Controller('logistics')
export class MaterialLotBatchController {
  constructor(
    private readonly batches: MaterialLotBatchService,
    private readonly queries: MaterialLotBatchQueryService,
    private readonly idempotency: IdempotencyService,
    private readonly tabs: MaterialLotTabService,
    private readonly pairList: MaterialLotPairService,
    private readonly revisions: MaterialLotReviseService,
    private readonly purchaseOrderList: MaterialLotPurchaseOrderService,
    private readonly divisions: MaterialLotDivideService,
  ) {}

  @Post('material-lot-batches')
  @Contract('POST /logistics/material-lot-batches')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  create(@Req() request: Request, @Body() body: MaterialLotBatchCreate): Promise<MaterialLotBatchCreated> {
    const actor = materialLotWriteActorOf(request, 'POST /logistics/material-lot-batches');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.CREATED, (transact) => this.batches.create(body, actor, transact));
  }

  @Get('material-lot-batches')
  @Contract('GET /logistics/material-lot-batches')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  list(@Req() request: Request, @Query() query: MaterialLotBatchQuery): Promise<PagedResponse<MaterialLotBatchRowView>> {
    return this.queries.list({ ...query, plantId: plantOf(request, query.plantId) });
  }

  @Get('waiting-material-lots')
  @Contract('GET /logistics/waiting-material-lots')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  waiting(@Req() request: Request, @Query() query: WaitingMaterialLotQuery): Promise<{ items: WaitingMaterialLotGroupView[] }> {
    return this.queries.waiting({ ...query, plantId: plantOf(request, query.plantId) });
  }

  /** 왼쪽 공급사·품목(피처 014 FR-010·011) — 만들지 않는다. */
  @Get('material-lot-pairs')
  @Contract('GET /logistics/material-lot-pairs')
  // 피처 014 — 조회가 P/O 몫을 만들지만 GET 이라 작업자·멱등 키 없이 부른다(공장 범위만).
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  pairs(@Req() request: Request, @Query() query: MaterialLotPairQuery) {
    return this.pairList.pairs({
      ...query, plantId: plantOf(request, query.plantId), supplierId: query.supplierId === undefined ? undefined : Number(query.supplierId),
    }, terminalWarehouseOf(request));
  }

  /** POP 첫째 칸 공급사(세 칸 맞춤 — pairs 조합 셋을 공급사로 묶음) — 만들지 않는다. */
  @Get('material-lot-suppliers')
  @Contract('GET /logistics/material-lot-suppliers')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  suppliers(@Req() request: Request, @Query() query: Omit<MaterialLotPairQuery, 'supplierId'>) {
    return this.pairList.suppliers({ ...query, plantId: plantOf(request, query.plantId) }, terminalWarehouseOf(request));
  }

  /** POP 공급사·P/O 표(사용자 2026-11-30) — 만들지 않는다. */
  @Get('material-lot-purchase-orders')
  @Contract('GET /logistics/material-lot-purchase-orders')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  purchaseOrders(@Req() request: Request, @Query() query: MaterialLotPurchaseOrderQuery) {
    return this.purchaseOrderList.purchaseOrders({
      ...query, plantId: plantOf(request, query.plantId), supplierId: query.supplierId === undefined ? undefined : Number(query.supplierId),
    }, terminalWarehouseOf(request));
  }

  /** POP 발주 품목 표 — 그 P/O 의 남은 라인 전부. 만들지 않는다. */
  @Get('material-lot-purchase-order-lines')
  @Contract('GET /logistics/material-lot-purchase-order-lines')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  purchaseOrderLines(@Req() request: Request, @Query() query: { plantId: number; purchaseOrderId: number }) {
    return this.purchaseOrderList.purchaseOrderLines(
      { plantId: plantOf(request, query.plantId), purchaseOrderId: Number(query.purchaseOrderId) }, terminalWarehouseOf(request),
    );
  }

  /** 오른쪽 탭 — 「미출력」은 그 쪽까지 모자란 P/O 몫을 만든다(같은 요청 반복 = 같은 결과). */
  @Get('material-lots')
  @Contract('GET /logistics/material-lots')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  lots(@Req() request: Request, @Query() query: MaterialLotTabQuery) {
    return this.tabs.lots({
      ...query, plantId: plantOf(request, query.plantId), supplierId: Number(query.supplierId), itemId: Number(query.itemId),
      purchaseOrderLineId: query.purchaseOrderLineId === undefined ? undefined : Number(query.purchaseOrderLineId),
    }, readActorOf(request), terminalWarehouseOf(request));
  }

  @Get('material-lots/lookup')
  @Contract('GET /logistics/material-lots/lookup')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  lookup(@Req() request: Request, @Query() query: { plantId: number; lotNo: string }) {
    return this.pairList.lookup(plantOf(request, query.plantId), query.lotNo);
  }

  /** 출력 전 수정(피처 014 FR-016·017) — 수량이 바뀌면 번호를 다시 받는다. */
  @Post('material-lots/:lotId\\:revise')
  @HttpCode(HttpStatus.OK)
  @Contract('POST /logistics/material-lots/{lotId}:revise')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  revise(@Req() request: Request, @Param('lotId', ParseIntPipe) lotId: number, @Body() body: MaterialLotRevise): Promise<MaterialLotTabRowView> {
    const actor = materialLotWriteActorOf(request, 'POST /logistics/material-lots/{lotId}:revise');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.revisions.revise(lotId, body, actor, transact));
  }

  /** 대기 LOT 나누기(사용자 2026-12-02) — 포장 단위로 나눈다. 원래 LOT 이 첫 조각이다. */
  @Post('material-lots/:lotId\\:divide')
  @HttpCode(HttpStatus.OK)
  @Contract('POST /logistics/material-lots/{lotId}:divide')
  @TerminalAccess(['POP'], assertTerminalMaterialLotScope)
  divide(@Req() request: Request, @Param('lotId', ParseIntPipe) lotId: number, @Body() body: MaterialLotDivide): Promise<{ items: MaterialLotTabRowView[] }> {
    const actor = materialLotWriteActorOf(request, 'POST /logistics/material-lots/{lotId}:divide');
    return runCreateIdempotent(this.idempotency, request, HttpStatus.OK, (transact) => this.divisions.divide(lotId, body, actor, transact));
  }
}

/** 조회가 만든다(피처 014) — 단말이면 POP(작업자 없음), 계정이면 WEB. */
function readActorOf(request: Request): MaterialLotBatchActor {
  if (currentTerminal(request) !== undefined) return { channel: 'POP', workerId: null, terminalAudit: null };
  const session = currentSession(request);
  if (!session) throw new UnauthorizedException('세션이 필요합니다.');
  return { channel: 'WEB', appUserId: session.userId };
}

/** 단말은 자기 공장만 — 범위 검사가 다른 공장 `plantId` 를 이미 막았다. */
function plantOf(request: Request, plantId: number): number {
  const terminal = currentTerminal(request);
  return terminal === undefined ? Number(plantId) : Number(terminal.plantId);
}

/** POP 단말의 창고 — 관리웹 세션·창고 없는 단말은 null(공장 전체). */
function terminalWarehouseOf(request: Request): bigint | null {
  return currentTerminal(request)?.warehouseId ?? null;
}
