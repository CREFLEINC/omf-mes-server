import { Controller, Get, Query } from '@nestjs/common';

import { Contract } from '../../common/contract';
import { PrismaService } from '../../prisma/prisma.service';

interface ItemTextQuery {
  itemIds?: number[];
  itemCodes?: string[];
}

/** 품목명·규격 묶음 조회 — 화면이 보이는 품목들을 질의 한 번으로 받는다(사용자 결정 2026-12-26). */
@Controller('mdm/item-texts')
export class ItemTextController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @Contract('GET /mdm/item-texts')
  async list(@Query() { itemIds = [], itemCodes = [] }: ItemTextQuery) {
    const rows = await this.prisma.item.findMany({
      where: { OR: [{ item_id: { in: itemIds } }, { item_code: { in: itemCodes } }] },
      select: { item_id: true, item_code: true, item_name: true, erp_spec: true },
    });
    return {
      items: rows.map((row) => ({
        itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name, itemSpec: row.erp_spec,
      })),
    };
  }
}
