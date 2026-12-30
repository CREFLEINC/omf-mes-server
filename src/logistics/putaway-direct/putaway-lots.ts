import { HttpException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudits } from '../../audit/terminal-worker-audit';
import { ContractException } from '../../common/errors';
import { WAREHOUSE_WHOLE } from '../../common/master';
import { InventoryPostingService } from '../../core/inventory-posting';
import { IF_GOODS_RECEIPT, OutboxService, outboxMessageKey } from '../../core/outbox';
import { MATERIAL_RECEIPT, NEW_FLOW, erpInboundLines } from '../goods-receipt/erp-receipt';
import { inProcessWarehouseRefusal } from '../goods-receipt/in-process-source';
import { RECEIPT_STATUS_OF_LOT } from '../goods-receipt/receipt-gate';
import { NumberedReceipt, postReceiptsWithoutTask } from '../goods-receipt/receipt-posting-many';
import { LogisticsWriteActor } from '../logistics-write-actor';
import { VERDICT_MESSAGES, VerdictCode, VerdictLocation, defectRuleVerdict, designationAddable, loadVerdictLocation, locationPaths, verdictOf } from './location-verdict';
import { PendingLotFacts } from './pending-lot-query';
import { PutawayDirectQueryService } from './putaway-direct.query.service';

type Tx = Prisma.TransactionClient;

export type PutawayModeCode = 'DESIGNATED' | 'UNDESIGNATED' | 'TEMPORARY';

/** 계약 `PutawayDirectResult`. */
export interface PutawayDirectResult {
  goodsReceiptId: number; goodsReceiptNo: string; lotId: number; lotNo: string; qty: number; uomCode: string;
  warehouseId: number; warehouseName: string; locationId: number; locationCode: string; locationPath: string;
  putawayModeCode: PutawayModeCode; itemDesignationAdded: boolean;
}

/** 어디에 어떻게 — 적치는 스캔한 위치, 임시 적치는 고른 창고의 「창고 전체」. */
export type PutawayTarget = { kind: 'location'; locationId: bigint; confirmUndesignated: boolean; terminalWarehouseIds?: readonly bigint[] } | { kind: 'warehouse'; warehouseId: bigint };

export interface PutawayLotsInput {
  /** LOT → 뽑아 둔 입고 번호(채번은 트랜잭션 밖). 거절된 LOT 의 번호는 결번이 된다. */
  receiptNos: ReadonlyMap<bigint, string>;
  lotIds: readonly bigint[];
  target: PutawayTarget;
  businessDate: string;
  occurredAt: string;
  actor: LogisticsWriteActor;
  /** `null` 이면(공장을 주지 않은 세션) LOT 의 공장을 그대로 본다. */
  plantId: bigint | null;
}

/** 적치할 수 없는 LOT 은 까닭을 싣고, 나머지는 적치한다. */
export interface PutawayLotsResult {
  done: Map<bigint, PutawayDirectResult>;
  refused: Map<bigint, HttpException>;
}

export interface PutawayLotsDeps { posting: InventoryPostingService; outbox: OutboxService; queries: PutawayDirectQueryService }

interface AcceptedLot { facts: PendingLotFacts; mode: PutawayModeCode; receiptNo: string }

const SOURCE_DOCUMENT = 'INBOUND_RECEIPT';
const GOODS_RECEIPT_TARGET = 'GOODS_RECEIPT';

/**
 * 적치 지시 없는 구매 입고 적치(피처 009 research R-1·R-7·R-10) — LOT 마다 입고 1건·라인 1줄을 적치 지시 없이 전기한다. 재고는 적치 대기
 * 자리를 거치지 않고 그 위치(임시 적치면 그 창고 「창고 전체」)로 바로 들어간다. 수량은 받지 않는다 — 입고 가능 수량 전부다.
 * 한 건 적치도 한 건짜리 묶음이다. ⛔ LOT 마다 도는 질의를 넣지 않는다 — PDA 가 LOT 수백 개를 한 번에 적치한다(client 요청 2026-12-30).
 * 거절할 것은 «쓰기 전»에 다 가려낸다. 쓰다 난 오류는 던져 전부 되돌린다.
 */
export async function putawayLots(tx: Tx, deps: PutawayLotsDeps, input: PutawayLotsInput): Promise<PutawayLotsResult> {
  // 동시 적치는 LOT 잠금으로 줄을 서고, 뒤의 것은 「이미 적치」로 거절된다(FR-030). 같은 순서로 잠가야 겹치는 두 묶음이 교착하지 않는다.
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ANY(${[...input.lotIds]}::bigint[]) ORDER BY lot_id FOR NO KEY UPDATE`;
  const { pending, refused } = await deps.queries.pendingLots(input.plantId, input.lotIds, tx);
  if (pending.length === 0) return { done: new Map(), refused };
  const { location, judge } = await placeOf(tx, input.target);
  const accepted: AcceptedLot[] = [];
  for (const facts of pending) {
    const mode = judge(facts);
    if (typeof mode === 'string') accepted.push({ facts, mode, receiptNo: input.receiptNos.get(facts.lotId) as string });
    else refused.set(facts.lotId, mode);
  }
  if (location === null || accepted.length === 0) return { done: new Map(), refused };

  const added = await addDesignations(tx, accepted, location);
  const receiptIds = await postReceiptsWithoutTask(tx, deps.posting, await receiptsOf(tx, accepted, location, input), input.actor.appUserId);
  const receiptIdOf = (lot: AcceptedLot): bigint => receiptIds.get(lot.receiptNo) as bigint;
  await enqueueErpReceipts(tx, deps.outbox, accepted, location, receiptIdOf);
  if (input.actor.terminalAudit !== undefined) {
    await recordTerminalWorkerAudits(tx, input.actor.terminalAudit, [
      ...[...added].map(() => ({ targetTypeCode: 'LOCATION_ITEM', targetId: location.locationId, eventTypeCode: 'ITEM_ADDED' })),
      ...accepted.map((lot) => ({ targetTypeCode: GOODS_RECEIPT_TARGET, targetId: receiptIdOf(lot), eventTypeCode: 'CREATE' })),
    ]);
  }
  const path = (await locationPaths(tx, [location.locationId])).get(location.locationId) ?? location.locationCode;
  return {
    refused,
    done: new Map(accepted.map((lot) => [lot.facts.lotId, {
      goodsReceiptId: Number(receiptIdOf(lot)), goodsReceiptNo: lot.receiptNo, lotId: Number(lot.facts.lotId), lotNo: lot.facts.lotNo,
      qty: lot.facts.receivableQty.toNumber(), uomCode: lot.facts.uomCode, warehouseId: Number(location.warehouseId), warehouseName: location.warehouseName,
      locationId: Number(location.locationId), locationCode: location.locationCode, locationPath: path, putawayModeCode: lot.mode,
      itemDesignationAdded: lot.mode === 'UNDESIGNATED' && added.has(lot.facts.itemId),
    }])),
  };
}

type Judge = (facts: PendingLotFacts) => PutawayModeCode | ContractException;

/** 둘 자리와 LOT 마다의 판정 — 적치 방식이거나, 막히면 400(판정 코드), 미지정인데 확인이 없으면 409. */
export async function placeOf(db: Tx, target: PutawayTarget): Promise<{ location: VerdictLocation | null; judge: Judge }> {
  const location = target.kind === 'location' ? await loadVerdictLocation(db, { locationId: target.locationId }) : await wholeOf(db, target.warehouseId);
  const inProcess = location === null ? null : await inProcessWarehouseRefusal(db, location.warehouseId);
  return {
    location,
    judge: (facts) => {
      const mode = target.kind === 'location' ? locationMode(location, facts, target) : warehouseMode(location, facts);
      return typeof mode === 'string' && inProcess !== null ? inProcess : mode;
    },
  };
}

async function wholeOf(db: Tx, warehouseId: bigint): Promise<VerdictLocation | null> {
  const whole = await db.location.findFirst({ where: { warehouse_id: warehouseId, system_role_code: WAREHOUSE_WHOLE }, select: { location_id: true } });
  return whole === null ? null : loadVerdictLocation(db, { locationId: whole.location_id });
}

/** 창고 판정은 1~3·6·7 만 본다(R-7) — 위치 판정 8~10 은 없다. */
function warehouseMode(location: VerdictLocation | null, facts: PendingLotFacts): PutawayModeCode | ContractException {
  const verdict = location === null ? 'NOT_FOUND'
    : !location.isActive || !location.warehouseActive ? 'INACTIVE'
      : location.warehousePlantId !== facts.plantId ? 'OTHER_PLANT' : defectRuleVerdict(location.isDefect, facts.statusCode === 'DEFECTIVE');
  return verdict === null ? 'TEMPORARY' : rejected(verdict, 'warehouseId');
}

function locationMode(location: VerdictLocation | null, facts: PendingLotFacts, target: Extract<PutawayTarget, { kind: 'location' }>): PutawayModeCode | ContractException {
  const verdict = verdictOf(location, {
    plantId: facts.plantId, itemId: facts.itemId, defective: facts.statusCode === 'DEFECTIVE', terminalWarehouseIds: target.terminalWarehouseIds,
  });
  if (verdict === 'DESIGNATED' || (verdict === 'UNDESIGNATED' && target.confirmUndesignated)) return verdict;
  if (verdict !== 'UNDESIGNATED') return rejected(verdict, 'locationId');
  return new ContractException(HttpStatus.CONFLICT, [{ scope: 'field', field: 'confirmUndesignated', code: 'UNDESIGNATED_NEEDS_CONFIRM', message: VERDICT_MESSAGES.UNDESIGNATED }]);
}

export function rejected(verdict: VerdictCode, field: string): ContractException {
  return new ContractException(HttpStatus.BAD_REQUEST, [{ scope: 'field', field, code: verdict, message: VERDICT_MESSAGES[verdict] }]);
}

/** 미지정 위치 적치는 전기 «전»에 보관 품목을 더한다(FR-017a) — 시스템 자리·임시 적치는 더하지 않는다. 이번에 더한 품목을 돌려준다. */
async function addDesignations(tx: Tx, accepted: readonly AcceptedLot[], location: VerdictLocation): Promise<Set<bigint>> {
  const items = new Set(accepted.filter((lot) => lot.mode === 'UNDESIGNATED').map((lot) => lot.facts.itemId));
  if (items.size === 0 || !designationAddable('UNDESIGNATED', location)) return new Set();
  const rows = await tx.location_item.createManyAndReturn({
    data: [...items].map((itemId) => ({ location_id: location.locationId, item_id: itemId })), skipDuplicates: true, select: { item_id: true },
  });
  return new Set(rows.map((row) => row.item_id));
}

async function receiptsOf(tx: Tx, accepted: readonly AcceptedLot[], location: VerdictLocation, input: PutawayLotsInput): Promise<NumberedReceipt[]> {
  const { actor } = input;
  const receiptOfLine = new Map((await tx.inbound_receipt_line.findMany({
    where: { inbound_receipt_line_id: { in: [...new Set(accepted.map((lot) => lot.facts.inboundLineId as bigint))] } },
    select: { inbound_receipt_line_id: true, inbound_receipt_id: true },
  })).map((row) => [row.inbound_receipt_line_id, row.inbound_receipt_id]));
  return accepted.map(({ facts, mode, receiptNo }) => {
    const statuses = RECEIPT_STATUS_OF_LOT[facts.statusCode];
    return {
      receiptNo,
      input: {
        receiptTypeCode: MATERIAL_RECEIPT, plantId: Number(facts.plantId), warehouseId: Number(location.warehouseId),
        receiptDatetime: input.occurredAt, sourceDocumentTypeCode: SOURCE_DOCUMENT,
        sourceDocumentId: Number(receiptOfLine.get(facts.inboundLineId as bigint)), businessDate: input.businessDate,
        // 적치 기록(피처 011)이 「내 기록 / 이 단말」로 거른다 — 세션 호출은 비운다.
        putawayActor: actor.terminalAudit === undefined ? null : { workerId: actor.workerId, terminalId: actor.terminalAudit.terminalId },
        lines: [{
          inboundReceiptLineId: Number(facts.inboundLineId), itemId: Number(facts.itemId), lotId: Number(facts.lotId),
          receiptQty: facts.receivableQty.toNumber(), uomId: Number(facts.uomId),
          qualityStatusCode: statuses.quality, inventoryStatusCode: statuses.inventory,
          destinationLocationId: Number(location.locationId), putawayModeCode: mode,
        }],
      },
    };
  });
}

/** 입고 때 ERP 로 가는 것은 이전 흐름 LOT 뿐이다(새 흐름은 입하 LOT 최종 마감 때 · #265) — 남은 이전 흐름 LOT 만 하나씩 본다. */
async function enqueueErpReceipts(
  tx: Tx, outbox: OutboxService, accepted: readonly AcceptedLot[], location: VerdictLocation, receiptIdOf: (lot: AcceptedLot) => bigint,
): Promise<void> {
  if (location.isDefect) return;
  const old = accepted.filter((lot) => lot.facts.inboundLot?.erpSendModeCode !== NEW_FLOW);
  if (old.length === 0) return;
  const sent = await erpInboundLines(tx, old.map(({ facts }) => ({ lotId: facts.lotId, inboundReceiptLineId: facts.inboundLineId })));
  for (const [index, lot] of old.entries()) {
    if (sent[index] === null) continue;
    await outbox.enqueue(tx, {
      interfaceCode: IF_GOODS_RECEIPT, messageKey: outboxMessageKey(IF_GOODS_RECEIPT, lot.receiptNo),
      targetTypeCode: GOODS_RECEIPT_TARGET, targetId: receiptIdOf(lot), payload: { goodsReceiptNo: lot.receiptNo },
    });
  }
}
