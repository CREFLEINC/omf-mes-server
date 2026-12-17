import { Body, Controller, HttpCode, HttpStatus, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import { currentSession } from '../../auth/session-resolver.service';
import { Contract } from '../../common/contract';
import { ImportInput, ImportView, ProductionOrderImportService } from './production-order-import.service';

/** ERP W/O 엑셀 업로드(사용자 결정 2026-12-17). ⛔ 컬렉션 액션(`…-imports:validate`)이라 접두어를 한 단계 위에 둔다. */
@Controller('planning')
export class ProductionOrderImportController {
  constructor(private readonly imports: ProductionOrderImportService) {}

  @Post('production-order-imports\\:validate')
  @Contract('POST /planning/production-order-imports:validate')
  @HttpCode(HttpStatus.OK)
  validate(@Req() request: Request, @Body() body: ImportInput): Promise<ImportView> {
    return this.imports.validate(body, userOf(request));
  }
}

function userOf(request: Request): number {
  const session = currentSession(request);
  if (session === undefined) throw new UnauthorizedException('세션이 없습니다.');
  return session.userId;
}
