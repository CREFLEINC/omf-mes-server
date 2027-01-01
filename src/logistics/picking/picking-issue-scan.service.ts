import { Injectable } from '@nestjs/common';

import type { components } from '../../contracts/logistics';
import { PrismaService } from '../../prisma/prisma.service';
import type { PickingLineView } from './picking-view';
import { EXPIRES_MS } from './picking-zone.service';

type Scan = components['schemas']['PickingIssueScan'];

/** PDA 가 출고하려고 스캔한 것 — 다른 PDA 에 보여 주기만 한다. 출고 판정은 이 기록을 보지 않는다. */
@Injectable()
export class PickingIssueScanService {
  constructor(private readonly prisma: PrismaService) {}

  async save(pickingOrderId: number, terminalId: bigint, workerId: bigint, { lots, pickingCartIds }: components['schemas']['PickingIssueScanWrite']): Promise<void> {
    const key = { picking_order_id: BigInt(pickingOrderId), terminal_id: terminalId };
    if (lots.length === 0 && pickingCartIds.length === 0) {
      await this.prisma.picking_issue_scan.deleteMany({ where: key });
      return;
    }
    const scanned = { worker_id: workerId, lots, picking_cart_ids: pickingCartIds, updated_at: new Date() };
    await this.prisma.picking_issue_scan.upsert({
      where: { picking_order_id_terminal_id: key }, create: { ...key, ...scanned }, update: scanned,
    });
  }

  async list(pickingOrderId: number): Promise<Scan[]> {
    const rows = await this.prisma.picking_issue_scan.findMany({
      where: { picking_order_id: pickingOrderId, updated_at: { gt: new Date(Date.now() - EXPIRES_MS) } },
      select: { terminal_id: true, lots: true, picking_cart_ids: true, worker: { select: { worker_no: true } } },
      orderBy: { terminal_id: 'asc' },
    });
    return rows.map((row) => ({
      terminalId: Number(row.terminal_id), workerNo: row.worker.worker_no, lots: row.lots as Scan['lots'], pickingCartIds: row.picking_cart_ids as number[],
    }));
  }
}

/** 저장한 스캔에서 아직 나가지 않은 것만 — 같은 상세의 `pickedLots` 로 본다. 대차에 실린 LOT 은 대차로만 나온다. */
export function waitingScans(saved: readonly Scan[], lines: readonly PickingLineView[]): Scan[] {
  const lotKeys = new Set<string>();
  const cartIds = new Set<number>();
  for (const line of lines) {
    for (const lot of line.pickedLots ?? []) {
      if (lot.issuedQty >= lot.qty) continue;
      if (lot.cart === null) lotKeys.add(`${line.pickingLineId}|${lot.lotId}`);
      else cartIds.add(lot.cart.pickingCartId);
    }
  }
  return saved
    .map((scan) => ({
      ...scan,
      lots: scan.lots.filter((lot) => lotKeys.has(`${lot.pickingLineId}|${lot.lotId}`)),
      pickingCartIds: scan.pickingCartIds.filter((id) => cartIds.has(id)),
    }))
    .filter((scan) => scan.lots.length > 0 || scan.pickingCartIds.length > 0);
}
