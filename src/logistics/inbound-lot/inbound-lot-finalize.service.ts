import { HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { ContractException, ERROR_CODE } from '../../common/errors';
import { OutboxService } from '../../core/outbox';
import { CUSTOMS_LOOKUP, CustomsClearances, CustomsLookup } from '../../integration/erp/customs-clearance';
import { PrismaService } from '../../prisma/prisma.service';
import { CustomsPrecheck, askCustoms, assertCustomsFilled } from './inbound-lot-customs';
import { enqueueInboundLotReceipt } from './inbound-lot-erp';
import { recordInboundLotEvent } from './inbound-lot-event';
import { FinalizeBlockerCode, assertVersion, finalizeFactsOf, inboundLotFinalized } from './inbound-lot-finalizable';
import { unallocatableQtyOf, unallocatedQtyByInboundLot } from './inbound-lot-return';
import { InboundLotView, loadInboundLotViews } from './inbound-lot-view';

/** 계약 `InboundLotFinalize`. */
export interface InboundLotFinalize {
  versionNo: number;
  acknowledgeUnallocated?: boolean;
}

/** 계약 `InboundLotUnallocatedConfirm` — `unallocatedQty` 는 화면에 보인 P/O 없는 수량. */
export interface InboundLotUnallocatedConfirm {
  versionNo: number;
  unallocatedQty: number;
}

interface LockedForFinalize {
  inbound_lot_no: string;
  status_code: string;
  erp_send_mode_code: string;
  version_no: number;
  inbound_receipt_line_id: bigint;
  unallocated_confirmed_qty: Prisma.Decimal | null;
}

/** 누가 — 시스템이면 사람이 없고, P/O 없는 수량은 미리 확인해 둔 것만 지나간다. */
interface Finalizer {
  appUserId: number | null;
  acknowledgeUnallocated: boolean;
}

const FINALIZED = 'FINALIZED';
const RECEIVED = 'RECEIVED';
const NEW_FLOW = 'ON_FINALIZE';
const BLOCKER_MESSAGE: Record<FinalizeBlockerCode, string> = {
  IQC_IN_PROGRESS: 'IQC 가 진행 중인 자재 관리 LOT 이 있습니다',
  DISPOSITION_IN_PROGRESS: '부적합 처분이 진행 중인 자재 관리 LOT 이 있습니다',
  RECEIPT_CANCEL_PENDING: '입고 취소 요청 중인 자재 관리 LOT 이 있습니다',
  NOT_RECEIVED: '입고·처분으로 끝나지 않은 자재 관리 LOT 이 있습니다',
};

/**
 * 최종 마감(`:finalize` · R-24) — 「마감 승인 대기」일 때만 `FINALIZED`·최종 마감 사람·시각·이벤트 `RECEIPT_FINALIZED`.
 * ERP 구매입고 묶음 하나를 같은 트랜잭션에서 적재한다(R-25 · omf-all-around#265). 새 흐름 입하 LOT 의 구매입고는 입고 때
 * 보내지 않아 여기서 한 번 보낸다.
 */
@Injectable()
export class InboundLotFinalizeService {
  private readonly clearances: CustomsClearances;

  constructor(
    private readonly outbox: OutboxService,
    private readonly prisma: PrismaService,
    @Inject(CUSTOMS_LOOKUP) lookup: CustomsLookup | null,
  ) {
    this.clearances = new CustomsClearances(prisma, lookup);
  }

  /** 최종 마감 전에(트랜잭션 밖) 외자 P/O 라인의 빈 통관번호를 ERP 에 묻는다 — 하나면 적는다(사용자 결정 2026-12-14). */
  askCustoms(inboundLotId: number): Promise<CustomsPrecheck> {
    return askCustoms(this.prisma, this.clearances, BigInt(inboundLotId));
  }

  async finalize(
    tx: Prisma.TransactionClient, inboundLotId: number, body: InboundLotFinalize, appUserId: number, customs: CustomsPrecheck,
  ): Promise<InboundLotView> {
    const id = BigInt(inboundLotId);
    const locked = await lockReceived(tx, id, body.versionNo);
    await this.finalizeLocked(tx, id, locked, customs, { appUserId, acknowledgeUnallocated: body.acknowledgeUnallocated === true });
    const [view] = await loadInboundLotViews(tx, { inbound_lot_id: id });
    return view;
  }

  /**
   * P/O 없는 수량을 확인해 둔다(client#3172) — 그 수량은 ERP 로 가지 않는다는 것을 사람이 알았다는 기록이고, 다음 회차에 시스템이 최종
   * 마감한다. 확인한 뒤 수량이 바뀌면 다시 막힌다(`finalizeLocked` 가 견준다).
   */
  async confirmUnallocated(tx: Prisma.TransactionClient, inboundLotId: number, body: InboundLotUnallocatedConfirm, appUserId: number): Promise<InboundLotView> {
    const id = BigInt(inboundLotId);
    await lockReceived(tx, id, body.versionNo);
    const remains = (await unallocatedQtyByInboundLot(tx, { inbound_lot_id: id })).get(id) ?? new Prisma.Decimal(0);
    if (!remains.equals(body.unallocatedQty)) {
      throw new ContractException(HttpStatus.CONFLICT, [{
        scope: 'screen', code: 'UNALLOCATED_CHANGED', message: `P/O 없음 수량이 ${remains.toString()} 으로 바뀌었습니다. 수량을 다시 보고 확인하세요.`,
      }], { details: { unallocatedQty: Number(remains) } });
    }
    const at = new Date();
    const by = BigInt(appUserId);
    await tx.inbound_lot.update({
      where: { inbound_lot_id: id },
      data: { unallocated_confirmed_qty: remains, unallocated_confirmed_at: at, unallocated_confirmed_by: by, version_no: { increment: 1 }, updated_by: by },
    });
    await recordInboundLotEvent(tx, id, 'UNALLOCATED_CONFIRMED', { appUserId }, { unallocatedQty: remains.toString() }, at);
    const [view] = await loadInboundLotViews(tx, { inbound_lot_id: id });
    return view;
  }

  /** 시스템이 최종 마감한다(자동 최종 마감 러너) — 다른 작업이 잡고 있거나 그사이 최종 마감됐으면 기다리지 않고 거짓. */
  async finalizeBySystem(tx: Prisma.TransactionClient, id: bigint, customs: CustomsPrecheck): Promise<boolean> {
    const [locked] = await tx.$queryRaw<LockedForFinalize[]>`
      SELECT inbound_lot_no, status_code, erp_send_mode_code, version_no, inbound_receipt_line_id, unallocated_confirmed_qty
        FROM trace.inbound_lot
       WHERE inbound_lot_id = ${id} AND status_code = ${RECEIVED} AND erp_send_mode_code = ${NEW_FLOW} FOR UPDATE SKIP LOCKED`;
    if (locked === undefined) return false;
    await this.finalizeLocked(tx, id, locked, customs, { appUserId: null, acknowledgeUnallocated: false });
    return true;
  }

  /** 잠근 `RECEIVED` 입하 LOT 하나 — 막힘을 다시 보고 최종 마감한 뒤 ERP 구매입고를 적재한다. */
  private async finalizeLocked(
    tx: Prisma.TransactionClient, id: bigint, locked: LockedForFinalize, customs: CustomsPrecheck, by: Finalizer,
  ): Promise<void> {
    // 그 LOT 들의 입고를 잡는다 — 입고 취소 요청·실행(입고 `FOR UPDATE`)과 줄을 세워 판정이 낡지 않게 한다.
    await tx.$queryRaw`
      SELECT gr.goods_receipt_id
        FROM logistics.goods_receipt gr
       WHERE gr.goods_receipt_id IN (SELECT grl.goods_receipt_id FROM logistics.goods_receipt_line grl
                                       JOIN trace.lot l ON l.lot_id = grl.lot_id WHERE l.inbound_lot_id = ${id})
       ORDER BY gr.goods_receipt_id
         FOR SHARE`;
    const state = (await finalizeFactsOf(tx, [id])).get(id)?.state;
    if (state === undefined || !state.finalizable) {
      const blockers = state?.blockers ?? [];
      if (blockers.length === 0) {
        throw new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '자재 관리 LOT 이 없는 입하 LOT 은 최종 마감할 수 없습니다.' }]);
      }
      throw new ContractException(HttpStatus.CONFLICT, blockers.map((blocker) => ({
        scope: 'screen' as const, code: blocker.code, message: `${BLOCKER_MESSAGE[blocker.code]} — ${blocker.lotNos.join(', ')}`, lotNos: blocker.lotNos,
      })), { blockers });
    }
    // 외자 P/O 라인에 통관번호가 없으면 ERP 구매입고를 보낼 수 없다 — 최종 마감에서 막고 줄마다 안내한다(사용자 결정 2026-12-14).
    await assertCustomsFilled(tx, locked.inbound_receipt_line_id, customs);
    const line = await tx.inbound_receipt_line.findUniqueOrThrow({
      where: { inbound_receipt_line_id: locked.inbound_receipt_line_id },
      select: { received_qty: true, inbound_receipt_po_allocation: { select: { purchase_order_line_id: true, allocated_qty: true } } },
    });
    const allocated = line.inbound_receipt_po_allocation.reduce((sum, row) => sum.plus(row.allocated_qty), new Prisma.Decimal(0));
    // 반품해 나간 수량 · P/O 없이 받는 교환 수량은 확인받을 「P/O 없음」이 아니다.
    const unallocated = line.received_qty.minus((await unallocatableQtyOf(tx, id)).total).minus(allocated);
    const acknowledged = by.acknowledgeUnallocated || locked.unallocated_confirmed_qty?.equals(unallocated) === true;
    if (unallocated.greaterThan(0) && !acknowledged) {
      throw new ContractException(HttpStatus.BAD_REQUEST, [{
        scope: 'screen', code: 'UNALLOCATED_REMAINS',
        message: `P/O 없음 ${unallocated.toString()} 이 남아 있습니다 — 그 수량은 ERP 로 가지 않습니다. 확인한 뒤 다시 최종 마감하세요.`,
      }], { details: { unallocatedQty: Number(unallocated) } });
    }

    const at = new Date();
    const userId = by.appUserId === null ? null : BigInt(by.appUserId);
    await tx.inbound_lot.update({
      where: { inbound_lot_id: id },
      data: { status_code: FINALIZED, finalized_at: at, finalized_by: userId, version_no: { increment: 1 }, updated_by: userId },
    });
    await recordInboundLotEvent(tx, id, 'RECEIPT_FINALIZED', by.appUserId === null ? null : { appUserId: by.appUserId }, {
      auto: by.appUserId === null,
      allocations: line.inbound_receipt_po_allocation.map((row) => ({ purchaseOrderLineId: String(row.purchase_order_line_id), qty: row.allocated_qty.toString() })),
      unallocatedQty: unallocated.toString(),
      acknowledgeUnallocated: acknowledged,
    }, at);
    await enqueueInboundLotReceipt(tx, this.outbox, { id, no: locked.inbound_lot_no });
  }
}

/** 사람이 누른 최종 마감·확인 — 잠그고 판 번호와 상태(새 흐름 · 입하 마감됨)를 본다. */
async function lockReceived(tx: Prisma.TransactionClient, id: bigint, versionNo: number): Promise<LockedForFinalize> {
  const [locked] = await tx.$queryRaw<LockedForFinalize[]>`
    SELECT inbound_lot_no, status_code, erp_send_mode_code, version_no, inbound_receipt_line_id, unallocated_confirmed_qty
      FROM trace.inbound_lot WHERE inbound_lot_id = ${id} FOR UPDATE`;
  if (locked === undefined) throw new NotFoundException('없는 입하 LOT 입니다.');
  assertVersion(locked.version_no, versionNo);
  if (locked.erp_send_mode_code !== NEW_FLOW) {
    throw new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: 'LEGACY_INBOUND_LOT', message: '이전 데이터 입하 LOT 은 최종 마감하지 않습니다.' }]);
  }
  if (locked.status_code === FINALIZED) throw inboundLotFinalized();
  if (locked.status_code !== RECEIVED) {
    throw new ContractException(HttpStatus.CONFLICT, [{ scope: 'screen', code: ERROR_CODE.STATE_LOCKED, message: '입하 마감된 입하 LOT 만 최종 마감할 수 있습니다.' }]);
  }
  return locked;
}
