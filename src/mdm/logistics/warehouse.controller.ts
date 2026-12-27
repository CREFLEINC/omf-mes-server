import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { TerminalAccess } from '../../auth/terminal-access';
import { currentTerminal } from '../../auth/terminal-context';

import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent, runVersioned } from '../../common/master';
import { setEtag } from '../../common/optimistic-lock';
import { PagedResponse } from '../../common/pagination';
import { assertTerminalMdmReadScope } from '../terminal-access/terminal-mdm-read-scope';
import { WarehouseQuery, WarehouseService } from './warehouse.service';

/** 창고 마스터. 화면은 `W-06-07`(물류 마스터)가 소유한다. */
@Controller('mdm/warehouses')
export class WarehouseController {
  constructor(
    private readonly warehouses: WarehouseService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Get()
  @Contract('GET /mdm/warehouses')
  // ⭐ POP 도 읽는다 — P-06-01(창고 적재 위치 라벨 발행)이 창고를 고르고 그 위치를 뽑는다(장부
  //    P-28). 범위 판정은 채널을 가리지 않는다: 창고 목록은 컨트롤러가 단말 공장으로 좁히고,
  //    위치 목록은 아래 case 가 `warehouseId` 를 단말 공장 창고로 묶는다.
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalMdmReadScope)
  list(@Req() request: Request, @Query() query: WarehouseQuery): Promise<PagedResponse<unknown>> {
    return this.warehouses.list(query, currentTerminal(request)?.plantId);
  }

  @Get(':warehouseId')
  @Contract('GET /mdm/warehouses/{warehouseId}')
  async get(
    @Param('warehouseId', ParseIntPipe) warehouseId: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<unknown> {
    const { warehouse, editability, versionNo } = await this.warehouses.get(warehouseId);
    // 계약이 이 자리에 ETag 를 선언했다 — 다음 쓰기의 If-Match 가 이 값을 담는다.
    setEtag(response, versionNo);
    // ⛔ 상세만 래퍼다(`WarehouseDetailResponse`). 수정·전이는 본체를 낸다.
    return { warehouse, editability };
  }

  @Post()
  @Contract('POST /mdm/warehouses')
  create(@Req() request: Request, @Body() body: WarehouseCreateBody): Promise<unknown> {
    return runIdempotent(this.idempotency, request, HttpStatus.CREATED, () =>
      this.warehouses.create(body),
    );
  }

  @Put(':warehouseId')
  @Contract('PUT /mdm/warehouses/{warehouseId}')
  update(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('warehouseId', ParseIntPipe) warehouseId: number,
    @Body() body: WarehouseUpdateBody,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'warehouse', (version) =>
      this.warehouses.update(warehouseId, version, body),
    );
  }

  @Post(':warehouseId\\:activate')
  @Contract('POST /mdm/warehouses/{warehouseId}:activate')
  @HttpCode(HttpStatus.OK)
  activate(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('warehouseId', ParseIntPipe) warehouseId: number,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'warehouse', (version) =>
      this.warehouses.setActive(warehouseId, version, true),
    );
  }

  @Post(':warehouseId\\:deactivate')
  @Contract('POST /mdm/warehouses/{warehouseId}:deactivate')
  @HttpCode(HttpStatus.OK)
  deactivate(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('warehouseId', ParseIntPipe) warehouseId: number,
  ): Promise<unknown> {
    return runVersioned(this.idempotency, request, response, 'warehouse', (version) =>
      this.warehouses.setActive(warehouseId, version, false),
    );
  }
}

interface WarehouseCreateBody {
  plantId: number;
  businessUnitId: number;
  warehouseCode: string;
  warehouseName: string;
  warehouseTypeCode: string;
  isExternal?: boolean;
  isDefect?: boolean;
  /** 창고 위치 코드 — 빼면 서버가 무작위로 채운다(omf-all-around#292). */
  locationPrefix?: string;
  replenishSourceWarehouseId?: number | null;
}

interface WarehouseUpdateBody {
  businessUnitId: number;
  warehouseCode: string;
  warehouseName: string;
  warehouseTypeCode: string;
  isExternal: boolean;
  isDefect: boolean;
  /** 등록한 뒤 바꾸지 않는다 — 빼거나 같은 값만 받는다(#292). */
  locationPrefix?: string;
  replenishSourceWarehouseId?: number | null;
}
