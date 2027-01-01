import { Injectable } from '@nestjs/common';

import type { components } from '../../contracts/logistics';
import { PrismaService } from '../../prisma/prisma.service';

/** PDA 는 화면이 열려 있는 동안 3분마다 다시 보낸다 — 화면을 닫은 기기의 선택은 이 시간 뒤 사라진다. */
export const EXPIRES_MS = 10 * 60_000;

/** PDA 가 고른 구역 — 다른 PDA 에 보여 주기만 한다. 지시서(version_no) · 재고 · 피킹 수량은 건드리지 않는다. */
@Injectable()
export class PickingZoneService {
  constructor(private readonly prisma: PrismaService) {}

  async save(pickingOrderId: number, terminalId: bigint, workerId: bigint, zones: string[]): Promise<void> {
    const key = { picking_order_id: BigInt(pickingOrderId), terminal_id: terminalId };
    if (zones.length === 0) {
      await this.prisma.picking_zone_selection.deleteMany({ where: key });
      return;
    }
    const chosen = { worker_id: workerId, zones, updated_at: new Date() };
    await this.prisma.picking_zone_selection.upsert({
      where: { picking_order_id_terminal_id: key }, create: { ...key, ...chosen }, update: chosen,
    });
  }

  async list(pickingOrderId: number): Promise<components['schemas']['PickingZoneSelection'][]> {
    const rows = await this.prisma.picking_zone_selection.findMany({
      where: { picking_order_id: pickingOrderId, updated_at: { gt: new Date(Date.now() - EXPIRES_MS) } },
      select: { terminal_id: true, zones: true, worker: { select: { worker_no: true } } },
      orderBy: { terminal_id: 'asc' },
    });
    return rows.map((row) => ({ terminalId: Number(row.terminal_id), workerNo: row.worker.worker_no, zones: row.zones }));
  }
}
