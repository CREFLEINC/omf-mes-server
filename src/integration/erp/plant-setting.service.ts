import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE, ErrorItem } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { MESSAGE_STATUS } from '../message/integration-message.service';

/** 계약 `ErpPlantSetting`. */
export interface PlantSettingView {
  plantId: number;
  plantCode: string;
  plantName: string;
  receiveEnabled: boolean;
  sendEnabled: boolean;
  heldMessageCount: number;
}

export interface PlantSettingUpdate {
  plantId: number;
  receiveEnabled: boolean;
  sendEnabled: boolean;
}

export interface PlantSettingList {
  serverReceiveEnabled: boolean;
  serverSendEnabled: boolean;
  items: PlantSettingView[];
}

/**
 * 공장별 ERP 받기 · 보내기(사용자 결정 2026-12-17). 줄이 없는 공장은 둘 다 켜짐이다 — 새 공장이 조용히 멈춰 있지 않게.
 * 서버 전체 설정(`ERP_SYNC_ENABLED` · `ERP_SEND_ENABLED`)이 꺼져 있으면 실행기가 아예 돌지 않는다.
 */
@Injectable()
export class ErpPlantSettingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async list(tx: Prisma.TransactionClient = this.prisma): Promise<PlantSettingList> {
    const plants = await tx.plant.findMany({
      select: { plant_id: true, plant_code: true, plant_name: true, erp_plant_setting: true },
      orderBy: { plant_code: 'asc' },
    });
    const held = await tx.$queryRaw<{ plant_code: string; count: bigint }[]>`
      SELECT code AS plant_code, count(*) AS count
        FROM integration.integration_message m CROSS JOIN LATERAL unnest(m.held_plant_codes) AS code
       WHERE m.status_code = ${MESSAGE_STATUS.PENDING} AND m.held_plant_codes <> '{}'
       GROUP BY code`;
    const counts = new Map(held.map((row) => [row.plant_code, Number(row.count)]));
    return {
      serverReceiveEnabled: this.config.get<string>('ERP_SYNC_ENABLED') === 'true',
      serverSendEnabled: this.config.get<string>('ERP_SEND_ENABLED') === 'true',
      items: plants.map((plant) => ({
        plantId: Number(plant.plant_id),
        plantCode: plant.plant_code,
        plantName: plant.plant_name,
        receiveEnabled: plant.erp_plant_setting?.receive_enabled ?? true,
        sendEnabled: plant.erp_plant_setting?.send_enabled ?? true,
        heldMessageCount: counts.get(plant.plant_code) ?? 0,
      })),
    };
  }

  /** 보낸 공장만 바꾼다. */
  async save(tx: Prisma.TransactionClient, items: readonly PlantSettingUpdate[], actorId?: number): Promise<PlantSettingList> {
    const codes = await this.plantCodes(tx, items);
    for (const item of items) {
      const values = { receive_enabled: item.receiveEnabled, send_enabled: item.sendEnabled, updated_by: actorId ?? null };
      await tx.erp_plant_setting.upsert({
        where: { plant_id: item.plantId },
        create: { plant_id: item.plantId, ...values },
        update: { ...values, updated_at: new Date(), version_no: { increment: 1 } },
      });
      if (!item.sendEnabled) continue;
      // 다시 켠 공장의 표시는 바로 지운다 — 서버 전체 보내기가 꺼져 있으면 실행기가 지우지 못해 「이 공장 때문에 대기」로 남는다.
      const code = codes.get(item.plantId) as string;
      await tx.$executeRaw`
        UPDATE integration.integration_message SET held_plant_codes = array_remove(held_plant_codes, ${code}::varchar)
         WHERE status_code = ${MESSAGE_STATUS.PENDING} AND ${code} = ANY(held_plant_codes)`;
    }
    return this.list(tx);
  }

  private async plantCodes(tx: Prisma.TransactionClient, items: readonly PlantSettingUpdate[]): Promise<Map<number, string>> {
    const plants = await tx.plant.findMany({
      where: { plant_id: { in: items.map((item) => item.plantId) } },
      select: { plant_id: true, plant_code: true },
    });
    const codes = new Map(plants.map((plant) => [Number(plant.plant_id), plant.plant_code]));
    const errors = items.flatMap(({ plantId }, index): ErrorItem[] => {
      const error = { scope: 'field' as const, field: `items[${index}].plantId` };
      if (!codes.has(plantId)) return [{ ...error, code: ERROR_CODE.INVALID, message: '없는 공장입니다.' }];
      return items.findIndex((item) => item.plantId === plantId) < index
        ? [{ ...error, code: ERROR_CODE.UNIQUE_VIOLATION, uniqueScope: ['plantId'], message: '같은 공장을 두 번 보냈습니다.' }]
        : [];
    });
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);
    return codes;
  }
}
