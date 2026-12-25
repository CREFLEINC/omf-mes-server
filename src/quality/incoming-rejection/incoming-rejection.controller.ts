import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { PagedResponse, pageRequest } from '../../common/pagination';
import { PrismaService } from '../../prisma/prisma.service';
import { IncomingRejectionFilters, incomingRejectionCountQuery, incomingRejectionRowsQuery } from './incoming-rejection-query';
import { IncomingRejectionRow, IncomingRejectionView, incomingRejectionView } from './incoming-rejection-view';

interface IncomingRejectionListQuery extends IncomingRejectionFilters {
  page?: number;
  size?: number;
}

/** 「불합격 처리 이력」 조회(사용자 결정 2026-12-25) — 쓰기는 없다. */
@Controller('quality')
export class IncomingRejectionController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('incoming-rejections')
  @Contract('GET /quality/incoming-rejections')
  async list(@Query() query: IncomingRejectionListQuery): Promise<PagedResponse<IncomingRejectionView>> {
    const page = pageRequest(query);
    const rowsQuery = incomingRejectionRowsQuery(query, { skip: page.skip, take: page.take });
    const countQuery = incomingRejectionCountQuery(query);
    const [rows, countRows] = await Promise.all([
      this.prisma.$queryRawUnsafe<IncomingRejectionRow[]>(rowsQuery.sql, ...rowsQuery.params),
      this.prisma.$queryRawUnsafe<{ total: number }[]>(countQuery.sql, ...countQuery.params),
    ]);
    return { items: rows.map(incomingRejectionView), page: { page: page.page, size: page.size, total: countRows[0]?.total ?? 0 } };
  }
}
