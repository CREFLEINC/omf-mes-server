import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { ConflictException, ContractException, ERROR_CODE, ErrorItem, field, one } from '../../common/errors';
import { WriteTransaction, optional, resolveWorkerId } from '../../common/master';
import { InventoryPostingService } from '../../core/inventory-posting';
import { CONSUMPTION_CANCELLED, CONSUMPTION_TYPE_CANCEL } from '../../core/lot/counted-consumption';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { IN_PROCESS_AUTO_CONSUMPTION } from '../production-result/in-process-auto-deduction';
import { heldQty, reflectedReturn } from '../work-order/close-adjustment/close-adjustment-rules';
import { assertNotFinalized } from '../work-order/final-close-guard';
import { inProcessInputLines } from '../work-order/in-process-inputs';
import { loadIssuedLots } from '../work-order/issued-lots';
import { restoreInProcessInput } from './in-process-input';
import { MaterialConsumptionView, materialConsumptionView } from './material-consumption-view';
import { MaterialConsumptionContext } from './material-consumption.service';
import { CONSUMPTION_STATUS, CONSUMPTION_TYPE_BACKFLUSH } from './material-consumption.constants';

/** 취소 사유 — 기타는 내용(remarks)이 필수다(omf-all-around#479). */
export const CANCEL_REASON_CODES = ['WRONG_LOT', 'WRONG_QTY', 'OTHER'] as const;

export const CANCEL_MESSAGES = {
  CANCEL_RECORD: '취소 기록은 취소할 수 없습니다.',
  ALREADY_CANCELLED: '이미 취소된 투입입니다.',
  NO_OPEN_SESSION: '작업이 진행 중일 때만 투입을 취소할 수 있습니다.',
  SERVER_MADE: '실적에 맞춰 서버가 뺀 투입은 취소할 수 없습니다.',
  LOT_RETURNED: '이 LOT 의 남은 수량을 되돌린 소모 조정이 있어 취소할 수 없습니다 — 그 조정을 먼저 취소하세요.',
  LOT_TRANSFERRED: '다른 W/O로 이관한 자재입니다. 이관을 먼저 취소하세요.',
} as const;

/** 계약 `MaterialConsumptionCancel`. */
export interface MaterialConsumptionCancel {
  reasonCode: string;
  remarks?: string | null;
  occurredAt: string;
}

const NUMBERING_DOCUMENT = 'MATERIAL_CONSUMPTION';

/**
 * 실적이 만든 투입 — 취소해도 다음 실적(자동 차감)이 같은 양을 다시 빼거나, 함께 만든 출고 원장(백플러시)이 남는다.
 * 실적 뒤 취소를 막던 때는 실적과 같은 시각이라 늘 막혔다(사용자 결정 2026-12-16 로 그 조건을 걷었다).
 */
const SERVER_MADE_TYPES: readonly string[] = [IN_PROCESS_AUTO_CONSUMPTION, CONSUMPTION_TYPE_BACKFLUSH];

/**
 * 투입 취소(omf-all-around#479 · omf-mes-server#828). 원 투입은 값을 그대로 두고 상태만 `CANCELLED` 로 바꾸고,
 * 같은 표에 취소 기록(`CANCEL`, 원 투입을 `corrects_consumption_id` 로 가리킴)을 덧붙인다. 집계는 둘 다 뺀다(`counted-consumption.ts`).
 * 투입은 계보를 만들지 않는다 — 계보는 최종 마감이 만들므로 그 전이면 실적 뒤에도 취소한다(사용자 결정 2026-12-16). 재고는 재공에서 바로 뺀 투입만 건드렸으므로
 * 그 투입을 취소하면 뺀 재고를 재공의 같은 자리로 되돌린다(`in-process-input.ts`). 그 밖의 투입은 되돌릴 원장이 없다.
 */
@Injectable()
export class MaterialConsumptionCancelService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly numbering: NumberingService,
    private readonly posting: InventoryPostingService,
  ) {}

  async cancel(
    id: number, body: MaterialConsumptionCancel, context: MaterialConsumptionContext, transact: WriteTransaction<MaterialConsumptionView>,
  ): Promise<MaterialConsumptionView> {
    const workerId = await resolveWorkerId(this.prisma, context.workerNo);
    const errors: ErrorItem[] = [];
    if (!(CANCEL_REASON_CODES as readonly string[]).includes(body.reasonCode)) {
      errors.push(field('reasonCode', ERROR_CODE.INVALID, '취소 사유를 고르세요.'));
    }
    if (body.reasonCode === 'OTHER' && !body.remarks?.trim()) {
      errors.push(field('remarks', ERROR_CODE.REQUIRED, '기타 사유의 내용을 입력하세요.'));
    }
    if (errors.length > 0) throw new ContractException(HttpStatus.BAD_REQUEST, errors);

    const original = await this.prisma.material_consumption.findUnique({
      where: { material_consumption_id: BigInt(id) },
      include: { work_order: { select: { production_plan: { select: { production_order: { select: { plant_id: true } } } } } } },
    });
    if (original === null) throw new NotFoundException('없는 자재 투입입니다.');
    if (original.consumption_type_code === CONSUMPTION_TYPE_CANCEL) {
      throw one(field('materialConsumptionId', ERROR_CODE.INVALID, CANCEL_MESSAGES.CANCEL_RECORD));
    }
    if (SERVER_MADE_TYPES.includes(original.consumption_type_code)) {
      throw one(field('materialConsumptionId', ERROR_CODE.INVALID, CANCEL_MESSAGES.SERVER_MADE));
    }
    const occurredAt = new Date(body.occurredAt);
    const plantId = original.work_order.production_plan?.production_order.plant_id ?? null;
    // 채번은 트랜잭션 밖(투입 등록과 같다 — 안에서 부르면 커넥션을 둘 쥔다). 결번은 허용한다.
    const consumptionNo = await this.numbering.next(NUMBERING_DOCUMENT, plantId, occurredAt.toISOString().slice(0, 10));

    return transact(async (tx) => {
      // W/O 를 FOR SHARE 로 잡는다 — 최종 마감은 FOR UPDATE 라 줄을 선다.
      await assertNotFinalized(tx, original.work_order_id, 'CANCEL_INPUT');
      await assertCancellable(tx, original);
      await assertMovesCovered(tx, original);
      const updated = await tx.material_consumption.updateMany({
        where: { material_consumption_id: original.material_consumption_id, status_code: CONSUMPTION_STATUS },
        data: { status_code: CONSUMPTION_CANCELLED, updated_at: new Date(), updated_by: context.appUserId ?? null, version_no: { increment: 1 } },
      });
      if (updated.count === 0) throw new ConflictException('user', CANCEL_MESSAGES.ALREADY_CANCELLED, { code: ERROR_CODE.ALREADY_CANCELLED });
      await restoreInProcessInput(tx, this.posting, { materialConsumptionId: original.material_consumption_id, occurredAt, appUserId: context.appUserId });
      await tx.material_consumption.create({
        data: {
          consumption_no: consumptionNo,
          work_order_id: original.work_order_id,
          work_session_id: original.work_session_id,
          shopfloor_receipt_line_id: original.shopfloor_receipt_line_id,
          bom_component_id: original.bom_component_id,
          item_id: original.item_id,
          lot_id: original.lot_id,
          consumption_type_code: CONSUMPTION_TYPE_CANCEL,
          corrects_consumption_id: original.material_consumption_id,
          change_reason_code: body.reasonCode,
          actual_use_process_id: original.actual_use_process_id,
          input_qty: original.input_qty,
          uom_id: original.uom_id,
          occurred_at: occurredAt,
          worker_id: workerId,
          ...optional('terminal_id', context.terminalAudit?.terminalId),
          status_code: CONSUMPTION_STATUS,
          idempotency_key: context.idempotencyKey,
          ...optional('remarks', body.remarks?.trim() || undefined),
          created_by: context.appUserId,
        },
      });
      if (context.terminalAudit !== undefined) await recordTerminalWorkerAudit(tx, {
        actor: { ...context.terminalAudit, workerId },
        targetTypeCode: 'MATERIAL_CONSUMPTION', targetId: original.material_consumption_id,
        eventTypeCode: 'CANCELLED',
      });
      const row = await tx.material_consumption.findUniqueOrThrow({ where: { material_consumption_id: original.material_consumption_id } });
      return materialConsumptionView(row);
    });
  }
}

/** 작업이 진행 중이어야 한다(열린 작업 세션). */
async function assertCancellable(
  tx: Prisma.TransactionClient,
  original: { work_order_id: bigint; status_code: string },
): Promise<void> {
  if (original.status_code === CONSUMPTION_CANCELLED) {
    throw new ConflictException('user', CANCEL_MESSAGES.ALREADY_CANCELLED, { code: ERROR_CODE.ALREADY_CANCELLED });
  }
  const openSessions = await tx.work_session.count({ where: { work_order_id: original.work_order_id, ended_at: null } });
  if (openSessions === 0) throw one(field('materialConsumptionId', ERROR_CODE.STATE_LOCKED, CANCEL_MESSAGES.NO_OPEN_SESSION));
}

/**
 * 재공에서 바로 뺀 투입을 취소하면 그 양이 재공으로 돌아온다 — 그 가운데 이미 되돌리거나 다른 W/O 로 이관하거나 버린 양이 있으면
 * 같은 재고가 두 곳에 생긴다. 취소한 뒤 W/O 가 가질 양이 그 LOT 에서 내보낸 양보다 적으면 막는다.
 * LOT 을 잠가 같은 LOT 의 되돌림·이관 등록과 줄을 세운다.
 */
async function assertMovesCovered(
  tx: Prisma.TransactionClient, original: { material_consumption_id: bigint; work_order_id: bigint; lot_id: bigint },
): Promise<void> {
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ${original.lot_id} FOR NO KEY UPDATE`;
  const input = (await inProcessInputLines(tx, original.work_order_id)).find((row) => row.goodsIssueLineId === original.material_consumption_id);
  const tally = (await loadIssuedLots(tx, original.work_order_id)).lots.find((row) => row.lotId === original.lot_id)?.tally;
  if (input === undefined || tally === undefined) return;
  const left = heldQty(tally).minus(input.qty).minus(reflectedReturn(tally)).minus(tally.scrapped).minus(tally.purged ?? 0);
  if (!left.isNegative()) return;
  const message = tally.transferredOut.greaterThan(0) ? CANCEL_MESSAGES.LOT_TRANSFERRED : CANCEL_MESSAGES.LOT_RETURNED;
  throw new ConflictException('user', message, { code: ERROR_CODE.STATE_LOCKED });
}
