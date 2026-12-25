import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { LotHoldService, LotQualityStatusService, Tx } from '../../core/lot';
import { PrismaService } from '../../prisma/prisma.service';
import { HOLD_SOURCE_DOCUMENT_TYPE } from './lot-hold-rules';
import { LOT_HOLD_INCLUDE, LotHoldView, lotHoldView } from './lot-hold-view';

const CANCELLED = 'REGISTRATION_CANCELLED';
const SUSPECT = 'INSPECTION_PENDING';
const NORMAL = 'NORMAL';

/**
 * 창고 PDA 의 보류 등록 취소(사용자 결정 2026-12-25) — 잘못 건 보류를 건 작업자 본인이 닫는다.
 * 해제(`:release`)와 다르다. 해제는 LOT 을 정상이나 불량으로 «판정»하지만, 취소는 보류를 걸기 직전 상태로
 * 되돌릴 뿐이다 — 수입검사를 기다리던 LOT 이 검사 없이 정상이 되면 안 된다.
 */
@Injectable()
export class LotHoldCancelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly holds: LotHoldService,
    private readonly lots: LotQualityStatusService,
  ) {}

  cancel(lotHoldId: number, workerId: bigint): Promise<LotHoldView> {
    const holdId = BigInt(lotHoldId);
    const actor = { workerId, at: new Date() };
    return this.prisma.$transaction(async (tx) => {
      // 잠그는 것은 보류가 아니라 LOT 이다 — 해제와 같은 순서라야 교착하지 않는다.
      const found = await tx.lot_hold.findUnique({ where: { lot_hold_id: holdId }, select: { lot_id: true } });
      if (found === null) throw new NotFoundException('없는 보류입니다.');
      const locked = await this.holds.lockLotsWithin(tx, [found.lot_id]);
      const hold = await tx.lot_hold.findUniqueOrThrow({ where: { lot_hold_id: holdId } });
      if (hold.held_worker_id !== workerId) throw refused('보류를 건 작업자만 취소할 수 있습니다.');
      if (hold.released_at !== null) throw refused('이미 해제된 보류입니다.');

      const others = await tx.lot_hold.count({ where: { lot_id: hold.lot_id, released_at: null, lot_hold_id: { not: holdId } } });
      // 다른 보류가 남아 있으면 LOT 은 그 보류가 붙들고 있다 — 내 것만 닫는다.
      const restoreNormal = others === 0 && await this.wasNormalBefore(tx, holdId, locked[0]);
      await this.holds.releaseWithin(tx, locked, { lotId: hold.lot_id, lotHoldIds: [holdId] }, {
        releaseReasonCode: CANCELLED, ...(restoreNormal ? { releaseTargetLotStatusCode: NORMAL } : {}),
      }, actor);
      if (restoreNormal) {
        await this.lots.moveWithin(tx, [hold.lot_id], 'lot-hold-cancelled', {
          changedWorkerId: workerId, changedAt: actor.at,
          sourceDocumentTypeCode: HOLD_SOURCE_DOCUMENT_TYPE, sourceDocumentId: holdId, reasonCode: CANCELLED,
        });
      }
      return lotHoldView(await tx.lot_hold.findUniqueOrThrow({ where: { lot_hold_id: holdId }, include: LOT_HOLD_INCLUDE }));
    });
  }

  /**
   * 이 보류가 LOT 을 정상에서 검사 대기로 옮겼고 그 뒤로 아무도 LOT 상태를 건드리지 않았는가.
   * 마지막 상태 사건이 이 보류의 것이 아니면(검사 확정 · 다른 보류의 등록 등) 무엇으로 되돌릴지 서버가 정하지
   * 못한다 — 거절하고 품질 담당자의 해제에 맡긴다.
   */
  private async wasNormalBefore(tx: Tx, holdId: bigint, lot: { lot_id: bigint; status_code: string }): Promise<boolean> {
    const last = await tx.lot_status_event.findFirst({ where: { lot_id: lot.lot_id }, orderBy: { lot_status_event_id: 'desc' } });
    const own = last?.source_document_type_code === HOLD_SOURCE_DOCUMENT_TYPE && last.source_document_id === holdId;
    if (!own || lot.status_code !== SUSPECT) throw refused('보류한 뒤 LOT 상태가 바뀌어 취소할 수 없습니다. 품질 담당자에게 알리세요.');
    return last.previous_status_code === NORMAL;
  }
}

/** 다시 불러와도 풀리지 않는다 — 409 가 아니라 400 이다(해제의 「이미 해제된 보류」와 같다). */
function refused(message: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message }]);
}
