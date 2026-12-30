import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { NotificationEmitter } from '../notification';

type Tx = Prisma.TransactionClient;

/** 적치를 기다리는 LOT 상태 — 합격·무검사는 정상, 불합격은 불량(불량창고에 적치한다). */
const PUTTABLE = ['NORMAL', 'DEFECTIVE'];

export type PutawayPendingActor = { appUserId?: number | bigint; workerId?: bigint } | null;

/**
 * 인계 작업 「적치 대기」(피처 009 · omf-all-around#294 · research R-9) — PDA 에서 적치(=입고)할 자재 관리 LOT 이 생길 때.
 * 입하 LOT 단위로 한 번(IQC 판정 확정 · 검사 불필요·생략 품목은 입하 마감), 005 이전 흐름 IQC 단건 확정은 LOT 하나로.
 * 공장 = LOT 공장. 적치할 LOT 이 없으면(보류 확정·검사 대기 마감) 보내지 않는다. 확정 취소·마감 취소 뒤 다시 확정·마감하면
 * 다시 알린다(`repeatable`).
 * ⛔ 입고 1건 = 지시 n건 인 「적치」(PUTAWAY_REQUESTED)는 제품·반품 입고용으로 남는다.
 */
@Injectable()
export class PutawayPendingNotifier {
  constructor(private readonly emitter: NotificationEmitter) {}

  async inboundLot(tx: Tx, inboundLotId: bigint, actor: PutawayPendingActor): Promise<void> {
    await this.inboundLots(tx, [inboundLotId], actor);
  }

  /** 여러 입하 LOT — 적치할 LOT 이 없는 입하 LOT 은 빠진다. 알림 담당자가 공장마다라 공장별로 낸다. */
  async inboundLots(tx: Tx, inboundLotIds: readonly bigint[], actor: PutawayPendingActor): Promise<void> {
    if (inboundLotIds.length === 0) return;
    await this.emitter.guarded(tx, `PUTAWAY_PENDING INBOUND_LOT ${inboundLotIds.join(',').slice(0, 200)}`, async () => {
      const counts = await tx.lot.groupBy({
        by: ['inbound_lot_id'], where: { inbound_lot_id: { in: [...inboundLotIds] }, status_code: { in: PUTTABLE } }, _count: { _all: true },
      });
      if (counts.length === 0) return;
      const countOf = new Map(counts.map((row) => [row.inbound_lot_id, row._count._all]));
      const inbounds = await tx.inbound_lot.findMany({
        where: { inbound_lot_id: { in: counts.map((row) => row.inbound_lot_id as bigint) } },
        select: { inbound_lot_id: true, inbound_lot_no: true, plant_id: true, item: { select: { item_code: true, item_name: true } } },
        orderBy: { inbound_lot_id: 'asc' },
      });
      const name = await actorName(tx, actor);
      for (const plantId of new Set(inbounds.map((row) => row.plant_id))) {
        await this.emitter.emitHandoverBatch(tx, {
          alertTypeCode: 'PUTAWAY_PENDING', plantId, aggregateTypeCode: 'INBOUND_LOT', occurredAt: new Date(),
          items: inbounds.filter((row) => row.plant_id === plantId).map((row) => ({
            aggregateId: row.inbound_lot_id,
            values: {
              inbound_lot_no: row.inbound_lot_no, item: `${row.item.item_code} ${row.item.item_name}`,
              lot_count: countOf.get(row.inbound_lot_id), actor: name,
            },
          })),
        });
      }
    }, undefined);
  }

  /** 005 이전 흐름 IQC 단건 확정 — 대상 LOT 하나. 입하 LOT 번호가 없으면 LOT 번호를 싣는다. */
  async lot(tx: Tx, lotId: bigint, actor: PutawayPendingActor): Promise<void> {
    await this.emitter.guarded(tx, `PUTAWAY_PENDING LOT ${lotId}`, async () => {
      const lot = await tx.lot.findUniqueOrThrow({
        where: { lot_id: lotId },
        select: {
          lot_no: true, plant_id: true, status_code: true, item: { select: { item_code: true, item_name: true } },
          inbound_lot: { select: { inbound_lot_no: true } },
        },
      });
      if (!PUTTABLE.includes(lot.status_code)) return;
      await this.emitter.emitHandover(tx, {
        alertTypeCode: 'PUTAWAY_PENDING', plantId: lot.plant_id, aggregateTypeCode: 'LOT', aggregateId: lotId,
        occurredAt: new Date(), repeatable: true,
        values: {
          inbound_lot_no: lot.inbound_lot?.inbound_lot_no ?? lot.lot_no, item: `${lot.item.item_code} ${lot.item.item_name}`,
          lot_count: 1, actor: await actorName(tx, actor),
        },
      });
    }, undefined);
  }
}

async function actorName(tx: Tx, actor: PutawayPendingActor): Promise<string | null> {
  if (actor?.appUserId !== undefined) {
    return (await tx.app_user.findUnique({ where: { app_user_id: BigInt(actor.appUserId) }, select: { user_name: true } }))?.user_name ?? null;
  }
  if (actor?.workerId !== undefined) {
    return (await tx.worker.findUnique({ where: { worker_id: actor.workerId }, select: { worker_name: true } }))?.worker_name ?? null;
  }
  return null;
}
