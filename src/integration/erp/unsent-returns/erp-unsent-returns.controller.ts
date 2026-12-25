import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../../common/contract';
import { PagedResponse, pageRequest } from '../../../common/pagination';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  ErpUnsentReturnFilters, ErpUnsentReturnRow, ErpUnsentReturnView, erpUnsentReturnCount, erpUnsentReturnRows, erpUnsentReturnView,
} from './erp-unsent-returns';

interface ErpUnsentReturnQuery extends ErpUnsentReturnFilters {
  page?: number;
  size?: number;
}

/** 「ERP 에 안 올린 반품 · 반송」 조회(사용자 결정 2026-12-25) — MES 만 읽는다. ERP 중계 표는 건드리지 않는다. */
@Controller('integration')
export class ErpUnsentReturnController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('erp-unsent-returns')
  @Contract('GET /integration/erp-unsent-returns')
  async list(@Query() query: ErpUnsentReturnQuery): Promise<PagedResponse<ErpUnsentReturnView>> {
    const page = pageRequest(query);
    const [rows, counted] = await Promise.all([
      this.prisma.$queryRaw<ErpUnsentReturnRow[]>(erpUnsentReturnRows(query, { skip: page.skip, take: page.take })),
      this.prisma.$queryRaw<{ total: number }[]>(erpUnsentReturnCount(query)),
    ]);
    return { items: rows.map(erpUnsentReturnView), page: { page: page.page, size: page.size, total: counted[0]?.total ?? 0 } };
  }
}
