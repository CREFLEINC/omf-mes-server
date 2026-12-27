import { Controller, Get, Query } from '@nestjs/common';

import { TerminalAccess } from '../../auth/terminal-access';
import { Contract } from '../../common/contract';
import { PrismaService } from '../../prisma/prisma.service';
import { assertTerminalMdmReadScope } from '../terminal-access/terminal-mdm-read-scope';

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
  @TerminalAccess(['POP', 'MOBILE'], assertTerminalMdmReadScope)
  async list(@Query() { itemIds = [], itemCodes = [] }: ItemTextQuery) {
    const rows = await this.prisma.item.findMany({
      where: { OR: [{ item_id: { in: itemIds } }, { item_code: { in: itemCodes } }] },
      select: {
        item_id: true, item_code: true, item_name: true, erp_spec: true, name_ko: true, name_vi: true,
        item_type_code: true, base_uom_id: true, fifo_policy_code: true, storage_condition_code: true,
        negative_stock_allowed: true, is_active: true, default_production_lot_size: true, erp_item_group_code: true,
      },
    });
    return {
      items: rows.map((row) => ({
        itemId: Number(row.item_id), itemCode: row.item_code, itemName: row.item_name, itemSpec: row.erp_spec,
        nameKo: row.name_ko, nameVi: row.name_vi, itemTypeCode: row.item_type_code, baseUomId: Number(row.base_uom_id),
        fifoPolicyCode: row.fifo_policy_code, storageConditionCode: row.storage_condition_code,
        negativeStockAllowed: row.negative_stock_allowed, isActive: row.is_active,
        defaultProductionLotSize: row.default_production_lot_size === null ? null : Number(row.default_production_lot_size),
        erpItemGroupCode: row.erp_item_group_code,
      })),
    };
  }
}
