import { HttpStatus } from '@nestjs/common';
import type { Request } from 'express';

import { ContractException, ERROR_CODE } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import type { TerminalContext } from './terminal-context';
import { assertMobileInputTerminal } from './terminal-mobile-input-scope';

/** POP production actions supported by an installed terminal, never administrator actions. */
export const TERMINAL_PRODUCTION_OPERATIONS: Readonly<Record<string, readonly ('POP' | 'MOBILE')[]>> = {
  'GET /production/work-sessions/{workSessionId}/events': ['POP'],
  'GET /production/work-sessions/{workSessionId}/workers': ['POP'],
  'POST /production/work-sessions/{workSessionId}/workers': ['POP'],
  'POST /production/work-sessions/{workSessionId}/workers/{workSessionWorkerId}:leave': ['POP'],
  'POST /production/precheck-decisions': ['POP'],
  'POST /production/work-sessions': ['POP'],
  'POST /production/work-orders/{workOrderId}:hold': ['POP'],
  'POST /production/work-orders/{workOrderId}:resume': ['POP'],
  'POST /production/work-orders/{workOrderId}:close': ['POP'],
  'POST /production/work-sessions/{workSessionId}/events': ['POP'],
  'POST /production/production-results': ['POP'],
  'POST /production/production-results/{productionResultId}:correct': ['POP'],
  'POST /production/production-results/{productionResultId}:cancel': ['POP'],
  'POST /trace/serial-numbers': ['POP'],
  // MOBILE — PDA 자재 투입(사용자 결정 2026-12-26). 생산 창고 PDA 가 공정 배정 없이 단말 공장의 진행 중 W/O 에 투입·취소한다.
  'POST /production/material-consumptions': ['POP', 'MOBILE'],
  'POST /production/material-consumptions/{materialConsumptionId}:cancel': ['POP', 'MOBILE'],
  'POST /production/purges': ['POP'],
  'POST /production/purges/{purgeId}:cancel': ['POP'],
  'POST /trace/lots/{lotId}:complete': ['POP'],
  'POST /production/work-sessions/{workSessionId}:end': ['POP'],
  'POST /production/work-sessions/{workSessionId}:cancel-start': ['POP'],
  // 금형 확인(사용자 결정 2026-12-26) — 금형 스캔은 투입 화면(P-02-03 · PDA 자재 투입)의 일이라 「자재 투입」 범위로 본다.
  'POST /production/work-sessions/{workSessionId}:confirm-mold': ['POP', 'MOBILE'],
};

export async function assertTerminalProductionScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  if (!(TERMINAL_PRODUCTION_OPERATIONS[key] as readonly string[] | undefined)?.includes(terminal.terminalTypeCode)) throw denied();
  const mobile = terminal.terminalTypeCode === 'MOBILE';
  if (mobile) await assertMobileInputTerminal(prisma, terminal);
  const body = object(request.body);
  /**
   * 단말 범위 안의 W/O 면 그 계획 설비를 돌려준다. 그 W/O 공정의 이 단말 매핑에서 그 일의 기능 플래그를 본다 —
   * 화면 후보(`terminal-accessible-screens.ts`)와 같은 플래그라, 화면에 들어갈 수 있으면 저장도 된다(장부 P-113).
   * 매핑이 없으면 범위 밖, 매핑은 있는데 플래그만 꺼졌으면 켤 곳을 알려 준다.
   * `closedAllowed` 면 마감된 W/O 도 범위다 — 실적 등록은 마감 거절을 서비스의 400 으로 내야 한다(401 은 인증 실패로 읽힌다).
   */
  const ownWorkOrder = async (value: unknown, flag: WorkOrderFlag, closedAllowed = false): Promise<bigint | null> => {
    const id = positiveId(value);
    const open = { completed_at: null, closed_at: null };
    const row = id === null ? null : await prisma.work_order.findFirst({
      where: { work_order_id: id, production_line: { plant_id: terminal.plantId },
        released_at: { not: null }, ...(closedAllowed ? { OR: [open, { closed_at: { not: null } }] } : open),
        NOT: { status_code: 'CANCELLED' },
      },
      select: {
        planned_equipment_id: true,
        routing_operation: { select: { process: { select: { terminal_process: {
          where: { terminal_id: terminal.terminalId }, select: { [flag]: true },
        } } } } },
      },
    });
    if (!row) throw await outOfScope(id);
    // PDA 는 공정 배정이 없다 — 단말 공장의 진행 중 W/O 면 범위다.
    if (mobile) return row.planned_equipment_id ?? null;
    const mapping = row.routing_operation.process.terminal_process[0] as Partial<Record<WorkOrderFlag, boolean>> | undefined;
    if (mapping === undefined) throw denied();
    if (mapping[flag] !== true) throw flagDenied(FLAG_NAME[flag]);
    return row.planned_equipment_id ?? null;
  };
  /**
   * 마감은 작업 시작과 다른 권한이다 — 그 W/O 공정 매핑의 「작업지시 마감」(`can_close_work_order`)으로 가른다(장부 P-108).
   * 권한만 빠진 경우는 조치를 알려 준다 — 「범위 밖」만으로는 관리자가 무엇을 켜야 할지 모른다.
   */
  const closableWorkOrder = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_order.findFirst({
      where: { work_order_id: id, production_line: { plant_id: terminal.plantId },
        released_at: { not: null }, closed_at: null, NOT: { status_code: 'CANCELLED' } },
      select: { routing_operation: { select: { process: { select: { terminal_process: {
        where: { terminal_id: terminal.terminalId }, select: { can_close_work_order: true },
      } } } } } },
    });
    if (!row) throw await outOfScope(id);
    const mapping = row.routing_operation.process.terminal_process[0];
    if (mapping === undefined) throw denied();
    if (!mapping.can_close_work_order) throw flagDenied('작업지시 마감');
  };
  /**
   * 작업 시작·작업 전 점검의 W/O 와 설비 — 칸마다 따로 가른다. 설비를 싣지 않으면 설비는 보지 않는다.
   * 단말 설비, 설비 없는 단말이면 W/O 의 계획 설비는 지금처럼 받고, 그 밖은 단말 공장의 가동 설비여야 한다 —
   * 옆 설비의 작업을 대신 시작하는 현장 흐름(장부 P-123). 없는·남의 공장·비가동·비활성 설비가 같은 401 이라 있는지 드러나지 않는다.
   */
  const startEquipment = async (workOrderId: unknown, equipmentId: unknown): Promise<void> => {
    const planned = given(workOrderId) ? await ownWorkOrder(workOrderId, 'can_start_work') : null;
    if (!given(equipmentId)) return;
    const id = positiveId(equipmentId);
    if (id !== null && id === (terminal.equipmentId ?? planned)) return;
    if (id === null || !await prisma.equipment.findFirst({
      where: { equipment_id: id, plant_id: terminal.plantId, ...NEIGHBOR_EQUIPMENT }, select: { equipment_id: true },
    })) throw scopeDenied(UNUSABLE_EQUIPMENT);
  };
  /**
   * 단말 공장의 설비 — 없는 설비와 남의 공장 설비가 같은 401 이다.
   * 실적은 이것만 본다: 실적이 싣는 설비는 그 세션이 시작 때 받은 설비라, 그 뒤 단말 설비나 W/O 계획 설비가 바뀌어도 막지 않는다.
   */
  const plantEquipment = async (equipmentId: unknown): Promise<void> => {
    const id = positiveId(equipmentId);
    if (id === null || !await prisma.equipment.findFirst({
      where: { equipment_id: id, plant_id: terminal.plantId }, select: { equipment_id: true },
    })) throw scopeDenied(FOREIGN_EQUIPMENT);
  };
  const outOfScope = (id: bigint | null): Promise<ContractException> => workOrderOutOfScope(prisma, terminal, id);
  /**
   * 세션 사건·참여자 «읽기»는 다른 단말이 연 세션도 읽는다 — 같은 W/O 를 고른 단말이 「누가 이미 작업 중인지」를 보여야 한다.
   * 기준은 W/O 단위 조회와 같다(그 W/O 공정에 작업 시작·자재 투입·실적 입력 중 하나라도 켠 매핑 · 장부 P-113). 쓰기는 자기 세션만이다.
   */
  const readableSession = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_session.findFirst({
      where: { work_session_id: id, work_order: { production_line: { plant_id: terminal.plantId },
        released_at: { not: null }, completed_at: null, closed_at: null, NOT: { status_code: 'CANCELLED' },
        routing_operation: { process: { terminal_process: { some: {
          terminal_id: terminal.terminalId,
          OR: [{ can_start_work: true }, { can_input_material: true }, { can_input_result: true }],
        } } } } } },
      select: { work_session_id: true },
    });
    if (!row) throw denied();
  };
  /**
   * 이 단말이 연 세션 — 열림 여부는 보지 않는다. 오프라인 큐에 쌓인 실적·투입은 그사이 강제 종료된 세션 id 를 실을 수 있고,
   * 그것은 그대로 받는다(유실 방지 · `production-pop-process-gate.e2e-spec.ts` 가 지킨다).
   */
  const ownSession = async (value: unknown, message?: string): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_session.findFirst({
      where: { work_session_id: id, terminal_id: terminal.terminalId,
        work_order: { production_line: { plant_id: terminal.plantId } } },
      select: { work_session_id: true },
    });
    if (!row) throw message === undefined ? denied() : scopeDenied(message);
  };
  /**
   * 세션 종료 — 이 단말이 연 세션, 또는 그 W/O 공정 매핑에서 이 단말이 「작업 완료」(`can_complete_work`)를 켠 세션이다.
   * 단말 분리(피처 017)에서는 작업 시작 단말이 세션을 열고 실적·완료 단말이 마지막 LOT 을 마감하므로, 완료 단말이 시작 단말의
   * 세션을 닫아야 W/O 마감이 막히지 않는다(omf-all-around#381). 사건 쓰기·참여자는 지금처럼 자기 세션만이다.
   * 남의 공장·없는 세션·완료 권한 없는 단말의 남의 세션은 같은 401 이다. 상태(이미 종료 등)는 서비스가 가른다.
   */
  const endableSession = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_session.findFirst({
      where: { work_session_id: id, work_order: { production_line: { plant_id: terminal.plantId } },
        OR: [
          { terminal_id: terminal.terminalId },
          { work_order: { routing_operation: { process: { terminal_process: { some: {
            terminal_id: terminal.terminalId, can_complete_work: true,
          } } } } } },
        ] },
      select: { work_session_id: true },
    });
    if (!row) throw denied();
  };
  /**
   * 투입이 싣는 세션 — 다른 단말이 연 세션이어도 본문 W/O 의 세션이고 단말 공장 안이면 받는다. 투입 단말은 작업 시작 단말과
   * 따로라(피처 017 Q1·US1-1), P-02-03 은 그 W/O 에 열린 세션이 꼭 하나면 그 세션 id 를 싣는다. 열림 여부는 `ownSession` 처럼
   * 보지 않는다(오프라인 큐). 다른 W/O 의 세션·남의 공장 세션·없는 세션은 같은 401 이다.
   * W/O 칸이 범위로 가를 수 없는 값이면 W/O 를 기준으로 삼을 수 없어 지금처럼 이 단말이 연 세션만 받는다.
   */
  const workOrderSession = async (value: unknown, workOrderId: unknown): Promise<void> => {
    if (!given(workOrderId)) return ownSession(value);
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_session.findFirst({
      where: { work_session_id: id, work_order_id: BigInt(workOrderId as number),
        work_order: { production_line: { plant_id: terminal.plantId } } },
      select: { work_session_id: true },
    });
    if (!row) throw denied();
  };
  /** 없는 금형과 남의 공장 금형이 같은 401 이다 — 남의 공장 금형이 있는지 드러나지 않는다. */
  const ownMold = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    if (id === null || !await prisma.mold.findFirst({
      where: { mold_id: id, plant_id: terminal.plantId }, select: { mold_id: true },
    })) throw scopeDenied(FOREIGN_MOLD);
  };
  /** 함께 일할 사람(시작 때의 부작업자·작업 중 참여)도 이 단말 공장의 재직 작업자여야 한다. */
  const plantWorkers = async (values: unknown[]): Promise<void> => {
    const ids = values.map(positiveId);
    if (ids.some((id) => id === null)) throw denied();
    const unique = [...new Set(ids as bigint[])];
    if (unique.length === 0) return;
    const found = await prisma.worker.count({
      where: { worker_id: { in: unique }, plant_id: terminal.plantId, is_active: true },
    });
    if (found !== unique.length) throw denied();
  };
  /**
   * 정정할 실적 — 단말 공장의 W/O 이고 그 공정 매핑에 「실적 입력」이 켜져 있어야 한다. 마감·완료는 범위로 거르지 않는다 —
   * 마감된 W/O 는 서비스가 「마감되어 정정할 수 없습니다」로 거절해야 POP 이 그 안내를 띄운다. 없는 실적·남의 공장은 같은 401 이다.
   */
  const correctableResult = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.production_result.findFirst({
      where: { production_result_id: id, work_order: { production_line: { plant_id: terminal.plantId } } },
      select: { work_order: { select: { routing_operation: { select: { process: { select: { terminal_process: {
        where: { terminal_id: terminal.terminalId }, select: { can_input_result: true },
      } } } } } } } },
    });
    if (!row) throw denied();
    const mapping = row.work_order.routing_operation.process.terminal_process[0];
    if (mapping === undefined) throw denied();
    if (!mapping.can_input_result) throw flagDenied(FLAG_NAME.can_input_result);
  };
  const ownLot = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.lot.findFirst({
      where: { lot_id: id, plant_id: terminal.plantId }, select: { lot_id: true },
    });
    if (!row) throw denied();
  };

  if (key.startsWith('POST ')) await activeWorker(prisma, request, terminal.plantId);
  switch (key) {
    case 'GET /production/work-sessions/{workSessionId}/events':
    case 'GET /production/work-sessions/{workSessionId}/workers':
      await readableSession(request.params.workSessionId);
      break;
    case 'POST /production/work-sessions/{workSessionId}/events':
    case 'POST /production/work-sessions/{workSessionId}/workers/{workSessionWorkerId}:leave':
    case 'POST /production/work-sessions/{workSessionId}:cancel-start':
      await ownSession(request.params.workSessionId);
      break;
    case 'POST /production/work-sessions/{workSessionId}:end':
      await endableSession(request.params.workSessionId);
      break;
    case 'POST /production/work-sessions/{workSessionId}:confirm-mold': {
      // 세션을 연 단말이 아니어도 된다 — 투입 단말은 작업 시작 단말과 따로다(피처 017). 없는 세션은 범위 밖이다.
      const id = positiveId(request.params.workSessionId);
      const row = id === null ? null : await prisma.work_session.findUnique({ where: { work_session_id: id }, select: { work_order_id: true } });
      if (row === null) throw denied();
      await ownWorkOrder(String(row.work_order_id), 'can_input_material');
      break;
    }
    case 'POST /production/work-sessions/{workSessionId}/workers':
      await ownSession(request.params.workSessionId);
      if (given(body.workerId)) await plantWorkers([body.workerId]);
      break;
    case 'POST /production/precheck-decisions':
      await startEquipment(body.workOrderId, body.equipmentId);
      break;
    case 'POST /production/work-sessions': {
      await startEquipment(body.workOrderId, body.equipmentId);
      await plantWorkers(array(body.workerIds).filter(given));
      if (given(body.moldId)) await ownMold(body.moldId);
      break;
    }
    case 'POST /production/work-orders/{workOrderId}:hold':
    case 'POST /production/work-orders/{workOrderId}:resume':
      await ownWorkOrder(request.params.workOrderId, 'can_start_work');
      break;
    case 'POST /production/work-orders/{workOrderId}:close':
      await closableWorkOrder(request.params.workOrderId);
      break;
    case 'POST /production/production-results':
      if (given(body.workOrderId)) await ownWorkOrder(body.workOrderId, 'can_input_result', true);
      if (given(body.equipmentId)) await plantEquipment(body.equipmentId);
      for (const allocation of array(body.lotAllocations)) {
        const lotId = object(allocation).lotId;
        if (given(lotId)) await ownLot(lotId);
      }
      if (given(body.moldId)) await ownMold(body.moldId);
      if (given(body.workSessionId)) await ownSession(body.workSessionId, FOREIGN_SESSION);
      break;
    case 'POST /production/production-results/{productionResultId}:correct':
    case 'POST /production/production-results/{productionResultId}:cancel':
      await correctableResult(request.params.productionResultId);
      if (given(body.lotId)) await ownLot(body.lotId);
      break;
    case 'POST /trace/serial-numbers':
      if (given(body.lotId)) await ownLot(body.lotId);
      break;
    case 'POST /production/material-consumptions':
      if (given(body.workOrderId)) await ownWorkOrder(body.workOrderId, 'can_input_material');
      if (given(body.lotId)) await ownLot(body.lotId);
      if (given(body.workSessionId)) await workOrderSession(body.workSessionId, body.workOrderId);
      break;
    case 'POST /production/material-consumptions/{materialConsumptionId}:cancel': {
      // 투입과 같은 「자재 투입」으로 본다 — 투입 취소를 따로 켜는 설정은 두지 않는다(사용자 결정 2026-12-08).
      // 없는 투입은 범위 밖(남의 공장 투입이 있는지 알리지 않는다).
      const id = positiveId(request.params.materialConsumptionId);
      const row = id === null ? null : await prisma.material_consumption.findUnique({ where: { material_consumption_id: id }, select: { work_order_id: true } });
      if (row === null) throw denied();
      await ownWorkOrder(String(row.work_order_id), 'can_input_material');
      break;
    }
    case 'POST /production/purges':
      // 퍼지는 생산 작업(P-02-04)의 탭이다 — 화면과 같은 「실적 입력」으로 본다(사용자 결정 2026-12-11).
      if (given(body.workOrderId)) await ownWorkOrder(body.workOrderId, 'can_input_result');
      if (given(body.lotId)) await ownLot(body.lotId);
      if (given(body.workSessionId)) await workOrderSession(body.workSessionId, body.workOrderId);
      break;
    case 'POST /production/purges/{purgeId}:cancel': {
      // 없는 퍼지는 범위 밖(남의 공장 퍼지가 있는지 알리지 않는다).
      const id = positiveId(request.params.purgeId);
      const row = id === null ? null : await prisma.material_purge.findUnique({ where: { material_purge_id: id }, select: { work_order_id: true } });
      if (row === null) throw denied();
      await ownWorkOrder(String(row.work_order_id), 'can_input_result');
      break;
    }
    case 'POST /trace/lots/{lotId}:complete':
      await ownLot(request.params.lotId);
      break;
    default:
      throw denied();
  }
}

/**
 * 범위 밖인 까닭이 W/O 상태(배포 전·완료·마감·취소)뿐이면 그 까닭과 할 일을 알린다 — 단말 공장의 W/O 이고 이 단말이
 * 그 공정에 매핑돼 있을 때만이다(남의 공장·매핑 없는 W/O 의 상태를 알려 주지 않는다). 그 밖은 「범위 밖」 그대로다.
 * PDA 는 공정 배정이 없어 단말 공장의 W/O 면 알린다(자재 투입 · 사용자 결정 2026-12-26).
 * 저장 범위와 POP 의 W/O 단위 읽기(`terminal-read-policy.ts`)가 같이 쓴다 — 마감된 W/O 로 투입 화면을 열면 W/O 조회가
 * 먼저 거절되므로, 그 자리에서도 「마감됐습니다」가 나와야 한다(피처 017 P-02-03).
 */
export async function workOrderOutOfScope(
  prisma: PrismaService, terminal: TerminalContext, id: bigint | null,
): Promise<ContractException> {
  const row = id === null ? null : await prisma.work_order.findFirst({
    where: { work_order_id: id, production_line: { plant_id: terminal.plantId },
      ...(terminal.terminalTypeCode === 'MOBILE' ? {}
        : { routing_operation: { process: { terminal_process: { some: { terminal_id: terminal.terminalId } } } } }) },
    select: { status_code: true, released_at: true, completed_at: true, closed_at: true },
  });
  const reason = row === null ? undefined
    : row.status_code === 'CANCELLED' ? '이 W/O 는 취소됐습니다 — W/O 목록을 새로 고쳐 확인하세요.'
    : row.closed_at !== null ? '이 W/O 는 마감됐습니다 — W/O 목록을 새로 고쳐 확인하세요.'
    : row.completed_at !== null ? '이 W/O 는 완료됐습니다 — W/O 목록을 새로 고쳐 확인하세요.'
    : row.released_at === null ? '이 W/O 는 배포 전입니다 — 관리웹에서 배포한 뒤 작업하세요.'
    : undefined;
  return reason === undefined ? denied() : scopeDenied(reason);
}

async function activeWorker(prisma: PrismaService, request: Request, plantId: bigint): Promise<void> {
  const workerNo = request.headers['x-worker-no'];
  if (typeof workerNo !== 'string' || !workerNo.trim() || !await prisma.worker.findFirst({
    where: { worker_no: workerNo.trim(), plant_id: plantId, is_active: true },
    select: { worker_id: true },
  })) throw denied();
}

function positiveId(value: unknown): bigint | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  const id = BigInt(text);
  return id > 0n && id < 9223372036854775808n ? id : null;
}
/**
 * 본문 id 칸을 범위로 가를 수 있는지 — 양의 정수(number)면 늘 범위를 본다. 빠졌거나 null·문자열·소수·0·음수처럼 계약상 틀린
 * 값은 «그 칸만» 범위로 가르지 않고 계약 검증(뒤 가드)·업무 검증에 넘긴다 — 범위 판정이 인증 가드 안이라 계약 검증보다 먼저
 * 돌아, 여기서 틀린 값을 범위 밖으로 보면 400 이어야 할 본문이 401 이 된다.
 * ⛔ 칸마다 따로 가른다. 한 칸이 틀렸다고 다른 칸의 범위 판정까지 건너뛰면, 범위 밖 W/O 가 있는지가 업무 검증 응답으로 드러난다.
 * ⚠ 큰 정수(int64 를 넘는 값)도 정수라 범위로 넘긴다 — `positiveId` 가 null 로 읽어 범위 밖(401)이 된다. 여기서 건너뛰면
 *   계약(본문 int64 는 범위를 보지 않는다)을 지나 DB 까지 가 500 이 난다.
 * ⚠ 건너뛴 필수 칸은 계약이 required·non-null 정수라 뒤 가드가 막는다 — `terminal-production-scope.spec.ts` 가 계약 사본으로 지킨다.
 */
function given(value: unknown): boolean { return typeof value === 'number' && Number.isInteger(value) && value > 0; }
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
/** W/O 단위 일의 기능 플래그 — 마감(`can_close_work_order`)은 미완료 조건이 달라 `closableWorkOrder` 가 따로 본다. */
type WorkOrderFlag = 'can_start_work' | 'can_input_material' | 'can_input_result';
/** 관리웹 시스템 관리 › 단말기-공정 매핑 화면의 기능 이름 — 문구가 켤 칸을 짚는다. */
const FLAG_NAME: Record<WorkOrderFlag, string> = {
  can_start_work: '작업 시작',
  can_input_material: '자재 투입',
  can_input_result: '실적 입력',
};

export function flagDenied(name: string): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [{
    scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED,
    message: `이 단말에는 이 W/O 공정의 ${name} 권한이 없습니다. 관리웹 시스템 관리 › 단말기-공정 매핑에서 해당 공정의 「${name}」을 켜세요.`,
  }]);
}

const FOREIGN_MOLD = '고른 금형이 이 단말 공장의 금형이 아닙니다. 관리웹 기준정보 관리 › 툴·금형 › 툴/금형/지그 마스터에서 금형의 공장을 확인하거나 다른 금형을 고르세요.';
const FOREIGN_SESSION = '고른 작업 세션은 이 단말이 연 세션이 아닙니다 — 이 단말의 작업 시작 화면에서 세션을 다시 연 뒤 실적을 다시 등록하세요.';
const FOREIGN_EQUIPMENT = '고른 설비가 이 단말 공장의 설비가 아닙니다. 관리웹 기준정보 관리 › 설비 › 설비·설비그룹 마스터에서 설비의 공장을 확인하거나 다른 설비를 고르세요.';
const UNUSABLE_EQUIPMENT = '고른 설비로 작업할 수 없습니다 — 이 단말 공장의 가동 중(IN_SERVICE) 설비만 실을 수 있습니다. 관리웹 기준정보 관리 › 설비 › 설비·설비그룹 마스터에서 설비의 공장·상태를 확인하거나 다른 설비를 고르세요.';
/** POP 이 보는 설비 상태 — 가동 중인 설비만 작업을 시작한다. */
export const IN_SERVICE = 'IN_SERVICE';
/** 단말·계획 설비가 아닌 설비(옆 설비)로 시작·점검할 때의 범위 — 단말이 읽는 설비 목록(가동·활성)과 같다. */
export const NEIGHBOR_EQUIPMENT = { status_code: IN_SERVICE, is_active: true } as const;

function scopeDenied(message: string): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [{ scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message }]);
}

function denied(): ContractException {
  return new ContractException(HttpStatus.UNAUTHORIZED, [
    { scope: 'screen', code: ERROR_CODE.PERMISSION_DENIED, message: '단말 인증 범위 밖입니다.' },
  ]);
}
