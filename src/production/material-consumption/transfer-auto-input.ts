import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { recordTerminalWorkerAudit } from '../../audit/terminal-worker-audit';
import { CONSUMPTION_TYPE_CANCEL } from '../../core/lot/counted-consumption';
import { NumberingService } from '../../core/numbering';
import { localDate } from '../../planning/production-plan/plan-window';
import { PrismaService } from '../../prisma/prisma.service';
import { WORKER_ROLE } from '../work-session/crew';
import { ADJUSTMENT_KIND, remainingQty } from '../work-order/close-adjustment/close-adjustment-rules';
import { ConflictException, ERROR_CODE } from '../../common/errors';
import { loadIssuedLots } from '../work-order/issued-lots';
import { INPUT_LOT_SELECT, INPUT_WORK_ORDER_SELECT, inputLotError, judgeInputItem } from './input-judgment';
import { CONSUMPTION_STATUS, CONSUMPTION_TYPE_DEFAULT } from './material-consumption.constants';
import { assertRegrindInputRoom } from './regrind-input';

/**
 * 이관 받은 LOT 자동 투입(사용자 결정 2026-12-17) — 앞 W/O 에서 이관 받은 자재는 받는 W/O 에서 다시 스캔하지 않는다.
 * 받는 W/O 의 작업 시작 때, 또는 이미 열린 세션이 있는 W/O 로 이관하는 순간 이관 양 그대로 투입으로 적는다. 그 전에 다시 넘기거나
 * 반납·폐기했으면 남은 양만 적는다.
 * 스캔 투입과 같은 기록(`NORMAL`)이라 작업자가 [투입 취소]할 수 있고, 취소하면 이관도 취소할 수 있다.
 * 스캔 투입과 같은 판정(자재 명세·재생재 상한)을 타고, 걸리는 LOT 은 건너뛴다 — 작업 시작·이관을 막지 않고 스캔으로 넘긴다.
 */
export const TRANSFER_INPUT_PATH = 'TRANSFER';
const NUMBERING_DOCUMENT = 'MATERIAL_CONSUMPTION';
const logger = new Logger('TransferAutoInput');

type Db = Prisma.TransactionClient;

export interface TransferCandidate { lotId: bigint; itemId: bigint; qty: Prisma.Decimal; uomId: bigint }

interface PlannedInput extends TransferCandidate { bomComponentId: bigint | null; consumptionNo: string }

/**
 * 트랜잭션 밖에서 판정과 채번을 끝낸 것 — 안에서는 다시 확인하고 적기만 한다(채번은 `$transaction` 밖 · `numbering.service.ts`).
 * `considered` 는 판정한 LOT 전부(건너뛴 것 포함) — 작업 시작이 그사이 새로 들어온 이관을 알아챈다.
 */
export interface TransferInputPlan { workOrderId: bigint; processId: bigint | null; considered: Set<bigint>; lines: PlannedInput[] }

export const TRANSFERS_CHANGED = '그사이 이관 받은 자재가 바뀌었습니다. 다시 시도하세요.';

export interface TransferInputActor {
  workerId: bigint | null;
  appUserId: number | undefined;
  /** 멱등 키 바탕 — 줄마다 `<키>:transfer:<LOT>` 로 적는다. */
  idempotencyKey: string;
  /** 단말이 한 일이면 감사 기록에 단말·사번을 남긴다. */
  terminalAudit?: { workerNo: string; terminalId: bigint; plantId: bigint; correlationId: string; operationKey: string };
}

/** 이 W/O 가 이관 받아 아직 가지고 있고 투입하지 않은 LOT 과 그 양 — 살아 있는 투입이 있는 LOT 은 뺀다. */
export async function pendingTransfers(db: Db, workOrderId: bigint): Promise<TransferCandidate[]> {
  const received = await db.work_order_close_adjustment.findMany({
    // 투입 스캔이 바꿔 준 봉지는 아직 안 쓴 자재다 — 작업 시작이 투입으로 적지 않는다.
    where: { to_work_order_id: workOrderId, kind_code: ADJUSTMENT_KIND.TRANSFER, cancelled_at: null, auto_consumption_id: null },
    orderBy: { work_order_close_adjustment_id: 'asc' },
    select: { lot_id: true, item_id: true, qty: true, uom_id: true },
  });
  if (received.length === 0) return [];
  const inputs = await db.material_consumption.findMany({
    where: { work_order_id: workOrderId, lot_id: { in: received.map((row) => row.lot_id) }, ...LIVE_INPUT },
    select: { lot_id: true },
  });
  const done = new Set(inputs.map((row) => row.lot_id));
  const pending = new Map<bigint, TransferCandidate>();
  for (const row of received) {
    if (done.has(row.lot_id) || row.qty === null || row.uom_id === null) continue;
    pending.set(row.lot_id, { lotId: row.lot_id, itemId: row.item_id, qty: row.qty.plus(pending.get(row.lot_id)?.qty ?? 0), uomId: row.uom_id });
  }
  if (pending.size === 0) return [];
  const left = new Map((await loadIssuedLots(db, workOrderId)).lots.map((lot) => [lot.lotId, remainingQty(lot.tally)]));
  return [...pending.values()].map((row) => ({ ...row, qty: Prisma.Decimal.min(row.qty, left.get(row.lotId) ?? 0) })).filter((row) => row.qty.greaterThan(0));
}

const LIVE_INPUT = { status_code: CONSUMPTION_STATUS, NOT: { consumption_type_code: CONSUMPTION_TYPE_CANCEL } } satisfies Prisma.material_consumptionWhereInput;

/**
 * 스캔 투입과 같은 판정(자재 명세·재생재 상한)으로 걸러 번호를 받는다. 투입할 것이 없으면 번호를 뽑지 않는다.
 * 받은 이관인지는 트랜잭션 안에서 본다 — 이관하는 순간의 자동 투입은 이관 줄이 아직 없다.
 */
export async function planTransferInputs(
  prisma: PrismaService, numbering: NumberingService, workOrderId: bigint, candidates: TransferCandidate[], occurredAt: Date,
): Promise<TransferInputPlan> {
  const considered = new Set(candidates.map((candidate) => candidate.lotId));
  const none: TransferInputPlan = { workOrderId, processId: null, considered, lines: [] };
  if (candidates.length === 0) return none;
  const workOrder = await prisma.work_order.findUnique({ where: { work_order_id: workOrderId }, select: INPUT_WORK_ORDER_SELECT });
  // 「자재 투입 스캔」을 끈 공정은 최종 마감이 출고·받은 이관으로 매칭한다 — 투입을 적지 않는다.
  if (workOrder === null || !workOrder.routing_operation.material_input_managed || workOrder.production_plan === null) return none;
  const plan = workOrder.production_plan;
  const today = localDate(occurredAt, plan.production_order.plant.timezone_code);
  const lines: Omit<PlannedInput, 'consumptionNo'>[] = [];
  for (const candidate of candidates) {
    try {
      const lot = await prisma.lot.findUnique({ where: { lot_id: candidate.lotId }, select: INPUT_LOT_SELECT });
      const lotError = inputLotError(lot, candidate.itemId);
      if (lot === null || lotError !== null) throw new Error(lotError?.message ?? '없는 LOT');
      const { component } = await judgeInputItem(prisma, workOrder, lot);
      if (component?.virginItemId !== undefined) {
        await assertRegrindInputRoom(prisma, {
          workOrderId: Number(workOrderId), itemId: Number(candidate.itemId), uomId: Number(candidate.uomId), inputQty: candidate.qty.toNumber(),
        }, workOrder, component.virginItemId, today);
      }
      lines.push({ ...candidate, bomComponentId: component?.bomComponentId ?? null });
    } catch (error) {
      logger.warn(`이관 LOT ${candidate.lotId} 자동 투입 건너뜀(W/O ${workOrderId}) — ${messageOf(error)}`);
    }
  }
  if (lines.length === 0) return none;
  const numbers = await numbering.nextMany(NUMBERING_DOCUMENT, plan.production_order.plant_id, occurredAt.toISOString().slice(0, 10), lines.length);
  return { ...none, processId: workOrder.routing_operation.process_id, lines: lines.map((line, index) => ({ ...line, consumptionNo: numbers[index] })) };
}

/**
 * 트랜잭션 안 — LOT 들을 `FOR SHARE` 로 잡아(이관·이관 취소와 줄 세우기) 다시 읽고, 지금 남은 양으로 적는다.
 * 그사이 취소·투입되거나 다 넘긴 줄은 건너뛴다(번호는 결번). `strict` 면 판정 뒤 새로 들어온 이관이 있을 때 409 — 작업 시작이 놓치지 않게.
 * 적은 투입 id 를 돌려준다.
 */
export async function recordTransferInputs(
  tx: Db, plan: TransferInputPlan, sessionId: bigint, occurredAt: Date, actor: TransferInputActor, strict = false,
): Promise<bigint[]> {
  await tx.$queryRaw`SELECT lot_id FROM trace.lot WHERE lot_id = ANY(${plan.lines.map((line) => line.lotId)}::bigint[]) ORDER BY lot_id FOR SHARE`;
  const pending = new Map((await pendingTransfers(tx, plan.workOrderId)).map((row) => [row.lotId, row.qty]));
  if (strict && [...pending.keys()].some((lotId) => !plan.considered.has(lotId))) {
    throw new ConflictException('user', TRANSFERS_CHANGED, { code: ERROR_CODE.STATE_LOCKED });
  }
  const created: bigint[] = [];
  for (const line of plan.lines) {
    const qty = pending.get(line.lotId);
    if (qty === undefined) continue;
    const row = await tx.material_consumption.create({
      data: {
        consumption_no: line.consumptionNo,
        work_order_id: plan.workOrderId,
        work_session_id: sessionId,
        bom_component_id: line.bomComponentId,
        item_id: line.itemId,
        lot_id: line.lotId,
        consumption_type_code: CONSUMPTION_TYPE_DEFAULT,
        actual_use_process_id: plan.processId,
        input_qty: qty,
        uom_id: line.uomId,
        occurred_at: occurredAt,
        worker_id: actor.workerId,
        status_code: CONSUMPTION_STATUS,
        idempotency_key: `${actor.idempotencyKey}:transfer:${String(line.lotId)}`,
        input_path_code: TRANSFER_INPUT_PATH,
        created_by: actor.appUserId,
      },
      select: { material_consumption_id: true },
    });
    created.push(row.material_consumption_id);
    if (actor.terminalAudit !== undefined && actor.workerId !== null) {
      await recordTerminalWorkerAudit(tx, {
        actor: { ...actor.terminalAudit, workerId: actor.workerId },
        targetTypeCode: 'MATERIAL_CONSUMPTION', targetId: row.material_consumption_id, eventTypeCode: 'CREATED',
      });
    }
  }
  return created;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** 이관하는 순간의 자동 투입 계획 — 받는 W/O 에 열린 세션이 있을 때만 판정·채번한다. `sessionOpen` 은 트랜잭션 안에서 다시 견준다. */
export interface ReceiverInputPlan { sessionOpen: boolean; plan: TransferInputPlan }

export async function planReceiverInput(
  prisma: PrismaService, numbering: NumberingService, toWorkOrderId: bigint, candidate: TransferCandidate,
): Promise<ReceiverInputPlan> {
  const sessionOpen = (await prisma.work_session.count({ where: { work_order_id: toWorkOrderId, ended_at: null } })) > 0;
  const plan = sessionOpen
    ? await planTransferInputs(prisma, numbering, toWorkOrderId, [candidate], new Date())
    : { workOrderId: toWorkOrderId, processId: null, considered: new Set([candidate.lotId]), lines: [] };
  return { sessionOpen, plan };
}

/**
 * 트랜잭션 안 — 받는 W/O 의 열린 세션에 붙인다. 판정 때 없던 세션이 그사이 열렸으면 409(그 시작은 이 이관을 못 봤다).
 * 그사이 세션이 닫혔으면 적지 않는다 — 다음 작업 시작이 적는다.
 * 관리웹 계정이 이관하면 작업자가 없다 — 받는 세션의 주 작업자로 적는다(투입 기록은 작업자가 있어야 한다 · `ck_material_consumption_actor`).
 */
export async function recordReceiverInput(
  tx: Db, receiver: ReceiverInputPlan, actor: Omit<TransferInputActor, 'workerId'> & { workerId?: bigint },
): Promise<void> {
  const session = await tx.work_session.findFirst({ where: { work_order_id: receiver.plan.workOrderId, ended_at: null }, select: { work_session_id: true } });
  if (session === null) return;
  if (!receiver.sessionOpen) throw new ConflictException('user', RECEIVER_STARTED, { code: ERROR_CODE.STATE_LOCKED });
  const main = actor.workerId ?? (await tx.work_session_worker.findFirst({
    where: { work_session_id: session.work_session_id, worker_role_code: WORKER_ROLE.MAIN }, orderBy: { work_session_worker_id: 'asc' }, select: { worker_id: true },
  }))?.worker_id ?? null;
  if (main === null) return;
  await recordTransferInputs(tx, receiver.plan, session.work_session_id, new Date(), { ...actor, workerId: main });
}

export const RECEIVER_STARTED = '그사이 받는 작업지시가 시작됐습니다. 다시 시도하세요.';
