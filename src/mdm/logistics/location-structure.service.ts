import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { issueCode, lockWarehouse } from './location-code';
import { assertBranchEmpty, assertNoStock, branchIds, parentError } from './location-hierarchy';
import { LocationResult, LocationService } from './location.service';

export interface RackCreate {
  parentLocationId: number;
  levelCount: number;
  cellCountPerLevel: number;
}

/** 랙 하나 만들기 · 위치 지우기 — 사용자 결정 2026-10-29. */
@Injectable()
export class LocationStructureService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly locations: LocationService,
  ) {}

  /** 구역 밑에 랙 1개와 층·셀을 한 번에 만든다. 랙이 새것이라 층·셀 코드는 번호를 차례로 붙인다. */
  async createRack(input: RackCreate): Promise<LocationResult['location']> {
    // 층이 없으면 셀을 달 곳이 없다 — 셀 수를 버리지 않고 거절한다.
    if (input.levelCount === 0 && input.cellCountPerLevel > 0) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [
        { scope: 'field', field: 'cellCountPerLevel', code: ERROR_CODE.INVALID, message: '층이 없는 랙은 셀 수가 0 입니다.' },
      ]);
    }
    const zone = await this.prisma.location.findUnique({
      where: { location_id: input.parentLocationId },
      select: { warehouse_id: true, location_code: true, location_level_code: true, system_role_code: true, is_active: true, is_deleted: true },
    });
    if (zone === null || zone.is_deleted || zone.location_level_code !== 'ZONE' || zone.system_role_code !== null || !zone.is_active) {
      throw parentError('랙은 사람이 만든 켜진 구역 밑에만 만듭니다.');
    }
    await assertNoStock(this.prisma, input.parentLocationId, 'parentLocationId');
    const warehouseId = Number(zone.warehouse_id);

    const rackId = await this.prisma.$transaction(async (tx) => {
      await lockWarehouse(tx, warehouseId);
      const rackCode = await issueCode(tx, warehouseId, { locationId: input.parentLocationId, locationCode: zone.location_code }, 'RACK');
      const rack = await tx.location.create({ data: place(warehouseId, input.parentLocationId, 'RACK', rackCode) });
      for (let level = 1; level <= input.levelCount; level += 1) {
        const levelCode = `${rackCode}-L${pad(level)}`;
        const row = await tx.location.create({ data: place(warehouseId, Number(rack.location_id), 'LEVEL', levelCode) });
        await tx.location.createMany({
          data: Array.from({ length: input.cellCountPerLevel }, (_, index) =>
            place(warehouseId, Number(row.location_id), 'CELL', `${levelCode}-C${pad(index + 1)}`)),
        });
      }
      return Number(rack.location_id);
    });
    return (await this.locations.get(rackId)).location;
  }

  /** 재고가 없는 가지를 삭제 표시한다. 원장과 전표의 위치 참조는 보존한다. */
  async remove(locationId: number): Promise<void> {
    const row = await this.prisma.location.findUnique({
      where: { location_id: locationId },
      select: { system_role_code: true },
    });
    if (row === null) throw new NotFoundException('없는 위치입니다.');
    if (row.system_role_code !== null) throw locked('서버가 만든 자리는 지울 수 없습니다.');

    await this.prisma.$transaction(async (tx) => {
      // 재고 기록과 삭제가 서로 앞지르지 않도록 재고 쓰기를 잠근 뒤 검사한다.
      await tx.$executeRaw`LOCK TABLE inventory.inventory_balance IN SHARE ROW EXCLUSIVE MODE`;
      const branch = await branchIds(tx, locationId);
      await assertBranchEmpty(tx, branch);
      await tx.location.updateMany({
        where: { location_id: { in: branch } },
        data: { is_deleted: true, is_active: false, version_no: { increment: 1 } },
      });
    });
  }
}

function place(warehouseId: number, parentId: number, level: string, code: string): Prisma.locationUncheckedCreateInput {
  return {
    warehouse_id: warehouseId,
    parent_location_id: parentId,
    location_level_code: level,
    location_code: code,
    location_name: code,
  };
}

const pad = (value: number): string => String(value).padStart(2, '0');

const locked = (message: string): ContractException =>
  new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
