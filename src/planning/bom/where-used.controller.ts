import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { PrismaService } from '../../prisma/prisma.service';
import { WhereUsedQuery, WhereUsedView, whereUsed } from './where-used';

/** 자재 재고 관리(W-01-07)가 자재에서 그 자재를 쓰는 완제품 · 반제품을 고른다 — 읽기만 한다. */
@Controller('planning')
export class WhereUsedController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('boms\\:where-used')
  @Contract('GET /planning/boms:where-used')
  list(@Query() query: WhereUsedQuery): Promise<{ items: WhereUsedView[] }> {
    return whereUsed(this.prisma, query);
  }
}
