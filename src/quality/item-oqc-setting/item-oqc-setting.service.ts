import { ForbiddenException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import type { SessionScope } from '../../auth/session.types';
import { ContractException, ERROR_CODE } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';

/** 계약 `ItemOqcSetting`. */
export interface ItemOqcSettingView {
  plantId: number;
  itemId: number;
  itemCode: string;
  itemName: string;
  enabled: boolean;
  updatedAt: string;
}

export interface ItemOqcSettingUpdate {
  plantId: number;
  itemId: number;
  enabled: boolean;
}

const FINISHED_ITEM_TYPE = 'FINISHED';

const SELECT = { item: { select: { item_code: true, item_name: true } } } as const;

function view(row: { plant_id: bigint; item_id: bigint; enabled: boolean; updated_at: Date; item: { item_code: string; item_name: string } }): ItemOqcSettingView {
  return {
    plantId: Number(row.plant_id), itemId: Number(row.item_id), itemCode: row.item.item_code, itemName: row.item.item_name,
    enabled: row.enabled, updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * 공장별 품목 OQC 자동 의뢰 지정(사용자 결정 2026-12-21). 켠 (공장, 품목)의 생산 LOT 은 LOT 완료 때 OQC 의뢰가 선다 — 의뢰를 세우는 쪽은 다음 PR 이다.
 * 행이 없으면 꺼짐이다. 끄면 행을 지우지 않고 꺼짐으로 남긴다(누가 언제 껐는지).
 */
@Injectable()
export class ItemOqcSettingService {
  constructor(private readonly prisma: PrismaService) {}

  async list(plantId: number, scopes: readonly SessionScope[], enabled?: boolean): Promise<{ items: ItemOqcSettingView[] }> {
    await this.assertPlant(this.prisma, plantId, scopes);
    const rows = await this.prisma.item_oqc_setting.findMany({
      where: { plant_id: plantId, ...(enabled === undefined ? {} : { enabled }) },
      include: SELECT,
      orderBy: { item: { item_code: 'asc' } },
    });
    return { items: rows.map(view) };
  }

  /** 한 건 저장 — 완제품만 켤 수 있다. */
  async save(tx: Prisma.TransactionClient, body: ItemOqcSettingUpdate, scopes: readonly SessionScope[], actorId?: number): Promise<ItemOqcSettingView> {
    await this.assertPlant(tx, body.plantId, scopes);
    const item = await tx.item.findUnique({ where: { item_id: body.itemId }, select: { item_type_code: true, is_active: true } });
    if (item === null || !item.is_active) throw invalid('itemId', '없거나 사용 중지된 품목입니다.');
    if (item.item_type_code !== FINISHED_ITEM_TYPE) throw invalid('itemId', '완제품만 지정할 수 있습니다.');
    const values = { enabled: body.enabled, updated_by: actorId ?? null };
    const row = await tx.item_oqc_setting.upsert({
      where: { plant_id_item_id: { plant_id: body.plantId, item_id: body.itemId } },
      create: { plant_id: body.plantId, item_id: body.itemId, ...values },
      update: { ...values, updated_at: new Date(), version_no: { increment: 1 } },
      include: SELECT,
    });
    return view(row);
  }

  /** 없는 공장은 400, 계정 데이터 범위 밖이면 403. 범위 목록이 비었으면 제한 없음이다. */
  private async assertPlant(db: Pick<Prisma.TransactionClient, 'plant'>, plantId: number, scopes: readonly SessionScope[]): Promise<void> {
    const plant = await db.plant.findUnique({ where: { plant_id: plantId }, select: { business_unit_id: true } });
    if (plant === null) throw invalid('plantId', '없는 공장입니다.');
    const allowed = scopes.length === 0 || scopes.some((scope) => scope.plantId === plantId
      || (scope.plantId === undefined && plant.business_unit_id !== null && scope.businessUnitId === Number(plant.business_unit_id)));
    if (!allowed) throw new ForbiddenException('이 공장은 계정 데이터 범위 밖입니다.');
  }
}

function invalid(field: string, message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field, code: ERROR_CODE.INVALID, message }]);
}
