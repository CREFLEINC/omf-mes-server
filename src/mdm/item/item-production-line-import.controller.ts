import { Body, Controller, HttpCode, HttpStatus, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { ItemProductionLineImportService, LinkImportInput, LinkImportView } from './item-production-line-import.service';

/** 줄마다 찾기·고치기를 차례로 돈다 — 1000줄이면 기본 5초를 넘을 수 있다. */
const IMPORT_TRANSACTION = { timeout: 30_000, maxWait: 5_000 };

/** 품목-생산라인 연결 엑셀 일괄. ⛔ 컬렉션 액션(`…-imports:validate`)이라 접두어를 한 단계 위에 둔다. */
@Controller('mdm')
export class ItemProductionLineImportController {
  constructor(
    private readonly imports: ItemProductionLineImportService,
    private readonly idempotency: IdempotencyService,
  ) {}

  @Post('item-production-line-imports\\:validate')
  @Contract('POST /mdm/item-production-line-imports:validate')
  @HttpCode(HttpStatus.OK)
  validate(@Body() body: LinkImportInput): Promise<LinkImportView> {
    return this.imports.validate(body);
  }

  @Post('item-production-line-imports')
  @Contract('POST /mdm/item-production-line-imports')
  @HttpCode(HttpStatus.OK)
  create(@Req() request: Request, @Body() body: LinkImportInput): Promise<LinkImportView> {
    const session = currentSession(request);
    if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
    return runIdempotent(
      this.idempotency, request, HttpStatus.OK, (tx) => this.imports.create(body, session.userId, tx), undefined, undefined, IMPORT_TRANSACTION,
    );
  }
}
