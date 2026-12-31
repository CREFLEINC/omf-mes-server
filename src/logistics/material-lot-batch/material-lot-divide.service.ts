import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ContractException } from '../../common/errors';
import { WriteTransaction } from '../../common/master';
import { divideMaterialLotWithin, type MaterialLotBatchActor } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { isDuplicateLotNo } from '../../trace/lot/lot-rules';
import type { MaterialLotWriteActor } from '../terminal-access/terminal-material-lot-scope';
import { MaterialLotTabService, type MaterialLotTabRowView } from './material-lot-tab.service';

/** 계약 `MaterialLotDivide` — 포장 단위(조각 하나의 수량). */
export interface MaterialLotDivide {
  lotQty: number;
}

const NUMBER_RETRY = 3;
const AUDIT_EVENT = 'MATERIAL_LOT_DIVIDED';

/**
 * 대기 자재 관리 LOT 나누기(사용자 2026-12-02 · P-01-01 · W-01-14) — 품목 LOT 기본값이 없어 P/O 라인 전체로 만든 LOT 을
 * 사람이 넣은 포장 단위로 나눈다. 나눈 사실(옛 번호·수량 → 조각 번호들)을 원래 LOT 의 감사에 남긴다 — 계정이면 `performed_by`,
 * 단말이면 단말·작업자. 새 조각의 묶음은 나눈 사람의 발행으로 남는다(`issueMaterialLotBatchWithin`).
 */
@Injectable()
export class MaterialLotDivideService {
  constructor(private readonly prisma: PrismaService, private readonly tabs: MaterialLotTabService) {}

  async divide(
    lotId: number, body: MaterialLotDivide, actor: MaterialLotWriteActor, transact: WriteTransaction<{ items: MaterialLotTabRowView[] }>,
  ): Promise<{ items: MaterialLotTabRowView[] }> {
    const lot = await this.prisma.lot.findUnique({ where: { lot_id: lotId }, select: { plant_id: true } });
    if (lot === null) throw new NotFoundException('없는 LOT 입니다.');
    const businessDate = await this.tabs.plantToday(Number(lot.plant_id));
    const batchActor: MaterialLotBatchActor = actor.appUserId !== undefined
      ? { channel: 'WEB', appUserId: actor.appUserId }
      : { channel: 'POP', workerId: actor.workerId, terminalAudit: actor.terminalAudit };
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await transact(async (tx) => {
          const divided = await divideMaterialLotWithin(tx, BigInt(lotId), { lotQty: body.lotQty, businessDate }, batchActor);
          const pieces = await tx.lot.findMany({ where: { lot_id: { in: divided.lotIds } }, select: { lot_id: true, lot_no: true } });
          const noOf = new Map(pieces.map((piece) => [piece.lot_id, piece.lot_no]));
          await tx.audit_event.create({ data: {
            occurred_at: new Date(), target_type_code: 'LOT', target_id: BigInt(lotId), event_type_code: AUDIT_EVENT,
            performed_by: actor.appUserId === undefined ? null : BigInt(actor.appUserId),
            terminal_id: actor.terminalAudit?.terminalId ?? null, correlation_id: actor.terminalAudit?.correlationId ?? null,
            before_value: { lotNo: divided.oldLotNo, qty: divided.oldQty.toNumber() },
            after_value: {
              lotQty: body.lotQty, lotNos: divided.lotIds.map((id) => noOf.get(id) ?? null), workerNo: actor.terminalAudit?.workerNo ?? null,
            } as Prisma.InputJsonValue,
          } });
          if (actor.terminalAudit !== undefined) {
            await recordTerminalWorkerAudit(tx, { actor: actor.terminalAudit, targetTypeCode: 'LOT', targetId: BigInt(lotId), eventTypeCode: AUDIT_EVENT });
          }
          return { items: await this.tabs.lotRows(divided.lotIds, tx) };
        }, { timeout: 20_000 });
      } catch (error) {
        if (!isDuplicateLotNo(error)) throw error;
        if (attempt >= NUMBER_RETRY) {
          throw new ContractException(HttpStatus.CONFLICT, [
            { scope: 'screen', code: 'LOT_NO_CONFLICT', message: 'LOT 번호를 매기지 못했습니다. 다시 시도해 주세요.' },
          ]);
        }
      }
    }
  }
}
