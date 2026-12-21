import { Body, Controller, HttpCode, HttpStatus, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { FAMILY_CONFLICT_CODE, IdempotencyService } from '../../common/idempotency';
import { runIdempotent } from '../../common/master';
import { ImportInput, ImportView, ProductionOrderImportService } from './production-order-import.service';
import { ProductionOrderImportSignal } from './production-order-import-signal';

/** ERP W/O 엑셀 업로드(사용자 결정 2026-12-17). ⛔ 컬렉션 액션(`…-imports:validate`)이라 접두어를 한 단계 위에 둔다. */
@Controller('planning')
export class ProductionOrderImportController {
  constructor(
    private readonly imports: ProductionOrderImportService,
    private readonly idempotency: IdempotencyService,
    private readonly signal: ProductionOrderImportSignal,
  ) {}

  @Post('production-order-imports\\:validate')
  @Contract('POST /planning/production-order-imports:validate')
  @HttpCode(HttpStatus.OK)
  validate(@Req() request: Request, @Body() body: ImportInput): Promise<ImportView> {
    return this.imports.validate(body, userOf(request));
  }

  @Post('production-order-imports')
  @Contract('POST /planning/production-order-imports')
  @HttpCode(HttpStatus.OK)
  async create(@Req() request: Request, @Body() body: ImportInput): Promise<ImportView> {
    const actor = userOf(request);
    const view = await runIdempotent(this.idempotency, request, HttpStatus.OK, (tx) => this.imports.create(body, actor, tx), FAMILY_CONFLICT_CODE);
    // 커밋 뒤에 알린다 — 실행기가 아직 안 보이는 줄을 찾지 않게. 같은 요청 키로 다시 와도 알린다(할 일이 없으면 실행기가 그냥 끝난다).
    if (view.lines.some((line) => line.productionOrderId !== null)) this.signal.imported();
    return view;
  }
}

function userOf(request: Request): number {
  const session = currentSession(request);
  if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
  return session.userId;
}
