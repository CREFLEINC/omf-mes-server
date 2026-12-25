import { HttpStatus, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

import type { TerminalWorkerAuditActor } from '../audit/terminal-worker-audit';
import { ContractException, ERROR_CODE } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { currentSession } from './session-resolver.service';
import { currentTerminal, type TerminalContext } from './terminal-context';
import { assertMobileInputTerminal } from './terminal-mobile-input-scope';

type TerminalType = 'POP' | 'MOBILE';

const ISSUED_LOTS = 'GET /production/work-orders/{workOrderId}/issued-lots';
const TRANSFER_TARGETS = 'GET /production/work-orders/{workOrderId}/transfer-targets';
const CLOSE_ADJUSTMENT_CREATE = 'POST /production/work-orders/{workOrderId}/close-adjustments';
const CLOSE_ADJUSTMENT_CANCEL = 'POST /production/work-orders/{workOrderId}/close-adjustments/{adjustmentId}:cancel';
const TRANSFER_PLAN_SETTLE = 'POST /production/work-orders/{workOrderId}/transfer-plans:settle';
/** 경로에 W/O 가 있는 키 — 단말 공장의 W/O 만 연다. */
const WORK_ORDER_KEYS = new Set([ISSUED_LOTS, TRANSFER_TARGETS, CLOSE_ADJUSTMENT_CREATE, CLOSE_ADJUSTMENT_CANCEL, TRANSFER_PLAN_SETTLE]);

/**
 * 반납 입고(피처 019 · POP P-01-03 · PDA M-01-15). 공장 범위 — LOT·W/O·위치는 서비스가 단말 공장으로 좁힌다.
 * POP 은 «창고가 지정된» 단말만 연다(사용자 결정 2026-12-10 · 화면 목록의 P-01-03 과 같은 축 · 창고 종류는 가리지 않는다).
 * 받는 창고는 지금처럼 LOT 의 출고 생산창고다 — 단말 창고와 같을 필요가 없다(사용자 결정 2026-12-10 「가」). 창고 없는 POP 은
 * 403(조치를 알린다). PDA 는 단말 종류만 본다.
 * 반납 처리(피처 020 · P-02-16) 네 키는 생산 현장 화면이라 공정 매핑 「반납 가능」(`can_return_material`)으로 연다.
 * 쓰기는 활성 작업자(`X-Worker-No`)와 멱등 키가 필요하다.
 */
export const TERMINAL_MATERIAL_RETURN_OPERATIONS: Readonly<Record<string, readonly TerminalType[]>> = {
  'GET /production/material-returns/lot-lookup': ['POP', 'MOBILE'],
  'GET /production/material-returns/location-lookup': ['POP', 'MOBILE'],
  'GET /production/material-returns/work-orders': ['POP', 'MOBILE'],
  'GET /production/material-returns/work-orders/{workOrderId}/lots': ['POP', 'MOBILE'],
  'POST /production/material-returns': ['POP', 'MOBILE'],
  // 반납 처리(피처 020 · P-02-16) — 현장 반납 등록·취소는 「반납 가능」 POP 만. 출고 LOT 조회는 투입(P-02-03)도 읽는다.
  // MOBILE — PDA 자재 투입(사용자 결정 2026-12-26)이 「투입할 자재」를 읽는다. 생산 창고 PDA ∧ 단말 공장의 배포된 W/O.
  [ISSUED_LOTS]: ['POP', 'MOBILE'],
  [TRANSFER_TARGETS]: ['POP'],
  [CLOSE_ADJUSTMENT_CREATE]: ['POP'],
  [CLOSE_ADJUSTMENT_CANCEL]: ['POP'],
  // 「남은 자재」 단계 [마침] — 이관 예정 확정(C안).
  [TRANSFER_PLAN_SETTLE]: ['POP'],
};

const WORKER = Symbol('terminalMaterialReturnWorkerId');

export type MaterialReturnActor =
  | { appUserId: number; workerId?: never; terminalAudit?: never; terminalKindCode?: never }
  | { appUserId?: never; workerId: bigint; terminalAudit: TerminalWorkerAuditActor; terminalKindCode: 'POP' | 'PDA' };

/** 단말이면 범위 검사가 심은 작업자, 아니면 세션 계정. */
export function materialReturnActorOf(request: Request, operationKey: string): MaterialReturnActor {
  const terminal = currentTerminal(request);
  if (terminal !== undefined) {
    const workerId = (request as Request & { [WORKER]?: bigint })[WORKER];
    const workerNo = request.header('X-Worker-No');
    const correlationId = request.header('Idempotency-Key');
    if (workerId === undefined || !workerNo || !correlationId) throw new UnauthorizedException('단말 작업자와 멱등 키가 필요합니다.');
    return {
      workerId, terminalKindCode: terminal.terminalTypeCode === 'POP' ? 'POP' : 'PDA',
      terminalAudit: { workerId, workerNo, terminalId: terminal.terminalId, plantId: terminal.plantId, correlationId, operationKey },
    };
  }
  const session = currentSession(request);
  if (!session) throw new UnauthorizedException('세션이 필요합니다.');
  return { appUserId: session.userId };
}

export async function assertTerminalMaterialReturnScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  if (!TERMINAL_MATERIAL_RETURN_OPERATIONS[key]?.includes(terminal.terminalTypeCode as TerminalType)) throw denied();
  if (terminal.terminalTypeCode === 'MOBILE' && key === ISSUED_LOTS) await assertMobileInputTerminal(prisma, terminal);
  const workOrderId = WORK_ORDER_KEYS.has(key) ? await plantWorkOrder(prisma, request.params.workOrderId, terminal) : null;
  if (terminal.terminalTypeCode === 'POP' && !WORK_ORDER_KEYS.has(key)) {
    if ((terminal.warehouseId ?? null) === null) throw warehouseDenied();
  } else if (terminal.terminalTypeCode === 'POP') {
    const open = await canReturnMaterial(prisma, terminal);
    // 출고 LOT 조회는 그 W/O 공정 매핑의 「자재 투입」으로도 연다(P-02-03 미투입 목록 · 피처 020 FR-022).
    if (!open && !(key === ISSUED_LOTS && workOrderId !== null && await inputMapped(prisma, workOrderId, terminal))) {
      throw flagDenied('반납 처리');
    }
  }
  if (key.startsWith('GET ')) return;
  const workerNo = request.headers['x-worker-no'];
  const correlationId = request.headers['idempotency-key'];
  if (typeof workerNo !== 'string' || !workerNo.trim() || typeof correlationId !== 'string' || !correlationId.trim()) throw denied();
  const worker = await prisma.worker.findFirst({
    where: { worker_no: workerNo, plant_id: terminal.plantId, is_active: true }, select: { worker_id: true },
  });
  if (!worker) throw denied();
  Object.defineProperty(request, WORKER, { value: worker.worker_id, configurable: true });
}

/**
 * 단말 공정 매핑 「반납 가능」(`can_return_material`)이 하나라도 켜진 단말인가 — 반납 처리(P-02-16)를 연다.
 * 단말 단위 기능이다(공정마다 가르지 않는다 · 피처 020 spec FR-014). 마감 ∧ 최종 마감 전 W/O 읽기(`terminal-read-policy.ts`)와
 * W/O 목록(`workOrderListWhere`)도 같은 축으로 본다(피처 020 계약 §7).
 */
export async function canReturnMaterial(prisma: PrismaService, terminal: TerminalContext): Promise<boolean> {
  if (terminal.terminalTypeCode !== 'POP') return false;
  const row = await prisma.terminal_process.findFirst({
    where: { terminal_id: terminal.terminalId, can_return_material: true }, select: { terminal_process_id: true },
  });
  return row !== null;
}

/**
 * 반납 처리(P-02-16) 단말이 소모 조정을 등록할 수 있는 W/O 인가 — 「반납 가능」 POP ∧ 단말 공장의 배포된 W/O(출고 LOT 조회와 같다).
 * 소모 조정 목록 읽기(`terminal-read-policy.ts`)가 등록과 같은 범위를 보게 한다 — 미착수 W/O 에서 넘긴 것도 다시 읽어 취소한다.
 */
export async function returnProcessingWorkOrder(prisma: PrismaService, terminal: TerminalContext, value: unknown): Promise<boolean> {
  return (await findPlantWorkOrder(prisma, value, terminal)) !== null && await canReturnMaterial(prisma, terminal);
}

/** 반납 처리(P-02-16)가 묻는 「마감 · 최종 마감 전」 목록 — 정책(문자열)·목록 서비스(boolean)가 같이 쓴다. `statusCode=CLOSED&finalized=false` 그대로(중복 키·다른 상태는 아니다). */
export function isReturnableClosedQuery(query: { statusCode?: unknown; finalized?: unknown }): boolean {
  return query.statusCode === 'CLOSED' && (query.finalized === 'false' || query.finalized === false);
}

/**
 * 반납 처리(P-02-16)의 W/O 고르기 목록 — `fieldReturn=true` 와 함께 「마감 · 최종 마감 전」 또는 「진행 중」(`open=true` · 유형 조건 없음).
 * 「반납 가능」 단말이면 목록 서비스가 공정 매핑으로 좁히지 않는다(피처 020 계약 §7). `fieldReturn` 이 없는 목록은 017 범위 그대로다(T056).
 */
export function isFieldReturnListQuery(query: { statusCode?: unknown; finalized?: unknown; open?: unknown; workOrderTypeCode?: unknown; fieldReturn?: unknown }): boolean {
  return (query.fieldReturn === true || query.fieldReturn === 'true')
    && (isReturnableClosedQuery(query) || ((query.open === true || query.open === 'true') && query.workOrderTypeCode === undefined));
}

function denied(): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [
    { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '단말 인증 범위 밖입니다.' },
  ]);
}

/** 권한만 빠진 경우 — 관리자가 무엇을 켜야 하는지 알린다(`terminal-production-scope.ts` 의 flagDenied 와 같은 문장 틀). */
function flagDenied(work: string): ContractException {
  return new ContractException(HttpStatus.FORBIDDEN, [{
    scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED,
    message: `이 단말에는 ${work} 권한이 없습니다. 관리웹 시스템 관리 › 단말기-공정 매핑에서 이 단말 공정의 「반납 가능」을 켜세요.`,
  }]);
}

/** 반납 입고(P-01-03)는 창고 화면이다 — 창고가 없는 POP 이면 관리자가 단말에 창고를 지정해야 한다. */
function warehouseDenied(): ContractException {
  return new ContractException(HttpStatus.FORBIDDEN, [{
    scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED,
    message: '이 단말에는 반납 입고 권한이 없습니다. 관리웹 시스템 관리 › 단말 관리에서 이 단말에 창고를 지정하세요.',
  }]);
}

/** 단말 공장의 배포된 W/O — 없는 W/O 와 남의 공장 W/O 가 같은 401 이다. */
async function plantWorkOrder(prisma: PrismaService, value: unknown, terminal: TerminalContext): Promise<bigint> {
  const id = await findPlantWorkOrder(prisma, value, terminal);
  if (id === null) throw denied();
  return id;
}

async function findPlantWorkOrder(prisma: PrismaService, value: unknown, terminal: TerminalContext): Promise<bigint | null> {
  const id = typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) ? BigInt(value) : null;
  const row = id === null ? null : await prisma.work_order.findFirst({
    where: { work_order_id: id, production_line: { plant_id: terminal.plantId }, released_at: { not: null } }, select: { work_order_id: true },
  });
  return row?.work_order_id ?? null;
}

async function inputMapped(prisma: PrismaService, workOrderId: bigint, terminal: TerminalContext): Promise<boolean> {
  const row = await prisma.work_order.findFirst({
    where: { work_order_id: workOrderId, routing_operation: { process: { terminal_process: { some: { terminal_id: terminal.terminalId, can_input_material: true } } } } },
    select: { work_order_id: true },
  });
  return row !== null;
}
