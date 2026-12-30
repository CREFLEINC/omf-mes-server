import { UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

const DEFAULT_EVENT_TYPE = 'TERMINAL_WRITE';

export interface TerminalWorkerAuditActor {
  workerId: bigint;
  workerNo: string;
  terminalId: bigint;
  plantId: bigint;
  correlationId: string;
  operationKey: string;
}

export interface TerminalWorkerAuditInput {
  actor: TerminalWorkerAuditActor;
  targetTypeCode: string;
  targetId: bigint;
  eventTypeCode?: string;
  /** 바뀐 칸의 앞뒤 값 — 무엇이 얼마로 바뀌었는지까지 남길 때만 준다. */
  before?: Prisma.InputJsonObject;
  after?: Prisma.InputJsonObject;
}

/** Call after the business row is written, using the same transaction client. */
export async function recordTerminalWorkerAudit(
  tx: Prisma.TransactionClient,
  input: TerminalWorkerAuditInput,
): Promise<void> {
  assertBounded(input);
  await assertActiveActor(tx, input.actor);
  await tx.audit_event.create({ data: auditRow(input) });
}

/** 한 작업자가 한 요청으로 여러 대상을 쓴 기록 — 작업자·단말은 한 번만 확인한다. */
export async function recordTerminalWorkerAudits(
  tx: Prisma.TransactionClient,
  actor: TerminalWorkerAuditActor,
  targets: readonly Omit<TerminalWorkerAuditInput, 'actor'>[],
): Promise<void> {
  if (targets.length === 0) return;
  const inputs = targets.map((target) => ({ ...target, actor }));
  inputs.forEach(assertBounded);
  await assertActiveActor(tx, actor);
  await tx.audit_event.createMany({ data: inputs.map(auditRow) });
}

function assertBounded(input: TerminalWorkerAuditInput): void {
  const { actor, targetId, targetTypeCode } = input;
  const eventTypeCode = input.eventTypeCode ?? DEFAULT_EVENT_TYPE;
  if (actor.workerId <= 0n || actor.terminalId <= 0n || actor.plantId <= 0n || targetId <= 0n
    || !bounded(actor.workerNo, 50) || !bounded(actor.correlationId, 150)
    || !bounded(actor.operationKey, 150) || !bounded(targetTypeCode, 50)
    || !bounded(eventTypeCode, 50)) throw new UnauthorizedException('단말 작업 감사 정보가 올바르지 않습니다.');
}

async function assertActiveActor(tx: Prisma.TransactionClient, actor: TerminalWorkerAuditActor): Promise<void> {
  const [worker, terminal] = await Promise.all([
    tx.worker.findFirst({
      where: { worker_id: actor.workerId, worker_no: actor.workerNo,
        plant_id: actor.plantId, is_active: true },
      select: { worker_id: true },
    }),
    tx.terminal.findFirst({
      where: { terminal_id: actor.terminalId, plant_id: actor.plantId, is_active: true },
      select: { terminal_id: true },
    }),
  ]);
  if (!worker || !terminal) throw new UnauthorizedException('활성 동일 공장 작업자와 단말이 필요합니다.');
}

function auditRow(input: TerminalWorkerAuditInput): Prisma.audit_eventCreateManyInput {
  const { actor, targetId } = input;
  return {
    occurred_at: new Date(),
    target_type_code: input.targetTypeCode,
    target_id: targetId,
    event_type_code: input.eventTypeCode ?? DEFAULT_EVENT_TYPE,
    terminal_id: actor.terminalId,
    correlation_id: actor.correlationId,
    ...(input.before === undefined ? {} : { before_value: input.before }),
    after_value: {
      ...input.after,
      workerId: actor.workerId.toString(),
      workerNo: actor.workerNo,
      plantId: actor.plantId.toString(),
      operationKey: actor.operationKey,
      targetId: targetId.toString(),
    },
  };
}

function bounded(value: string, maxLength: number): boolean {
  return value.trim().length > 0 && value.length <= maxLength;
}
