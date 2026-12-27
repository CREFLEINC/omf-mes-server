import { HttpStatus } from '@nestjs/common';
import type { Request } from 'express';

import { ContractException, ERROR_CODE, MessageLocale, messageLocale } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { outOfTerminalScope, TerminalType } from './terminal-access';
import { TerminalContext } from './terminal-context';
import { canReturnMaterial, isFieldReturnListQuery, isReturnableClosedQuery, returnProcessingWorkOrder } from './terminal-material-return-scope';
import { assertMobileInputTerminal } from './terminal-mobile-input-scope';
import { flagDenied, workOrderOutOfScope } from './terminal-production-scope';
import { nonempty, positiveId, requirePlantQuery } from './terminal-query';
import { workHistoryWorkOrderWhere } from './terminal-work-history-scope';

/** POP 이 끝난(완료·마감) W/O 를 읽을 수 있는 `updatedSince` 의 한계 — 48시간(공장 하루 + 여유). */
const RECENT_FINISHED_MS = 48 * 3_600_000;

/** 단말 시계가 서버보다 조금 빠를 수 있다 — 자정 직후 「오늘 0시」가 미래로 읽혀 막히지 않게 5분을 봐준다. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** `updatedSince` 가 지금부터 `windowMs` 전까지 사이의 올바른 시각인가. 없거나 잘못되거나 (시계 차이를 넘는) 미래인 값은 아니다. */
const isRecent = (value: unknown, windowMs: number): boolean => {
  if (typeof value !== 'string' || value.trim() === '') return false;
  const at = new Date(value).getTime();
  if (!Number.isFinite(at)) return false;
  const elapsed = Date.now() - at;
  return elapsed >= -CLOCK_SKEW_MS && elapsed <= windowMs;
};

/** `statusCode` 가 끝난 상태(COMPLETED·CLOSED)만 쉼표로 나열했는가. */
const FINISHED_STATUSES: ReadonlySet<string> = new Set(['COMPLETED', 'CLOSED']);
const isFinishedStatusList = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  const codes = value.split(',').map((code) => code.trim());
  return codes.length > 0 && codes.every((code) => FINISHED_STATUSES.has(code));
};

/** Explicit terminal GETs; each additional FR-005 group is reviewed for resource scope. */
export const TERMINAL_READ_OPERATIONS: Readonly<Record<string, readonly TerminalType[]>> = {
  'GET /production/work-orders': ['POP', 'MOBILE', 'TRACKING_SYSTEM'],
  // MOBILE — PDA 자재 투입(사용자 결정 2026-12-26)이 그 W/O 의 열린 세션·투입 기록·미리 판정을 읽는다. 범위는 아래 `mobileInputWorkOrder`.
  'GET /production/work-sessions': ['POP', 'MOBILE'],
  'GET /trace/lots': ['POP', 'MOBILE'],
  // MOBILE — PDA 자재 투입의 금형 스캔(사용자 결정 2026-12-26)이 같은 설비 앞 작업 금형(`previousMoldId`)을 읽는다. 범위는 `mobileInputWorkOrder`.
  'GET /production/work-orders/{workOrderId}': ['POP', 'MOBILE'],
  'GET /production/work-orders/{workOrderId}/watch': ['POP', 'MOBILE'],
  // 작업 기록 — POP 「작업 이력」(P-02-17)만 읽는다. 이력 범위의 W/O 만 연다(아래 case).
  'GET /production/work-orders/{workOrderId}/work-log': ['POP'],
  // 「작업 이력」의 탭(사용자 결정 2026-12-09) — 그 W/O 의 반납(마감 조정)·툴 사용실적. `workHistory=true` 로만 읽는다.
  'GET /production/work-orders/{workOrderId}/close-adjustments': ['POP'],
  'GET /maintenance/tool-usages': ['POP'],
  // 반제품 후보(피처 018 FR-009b) — P-02-03 「반제품 목록에서 고르기」. 그 W/O 공정 매핑의 「자재 투입」(투입 POST 와 같은 플래그).
  'GET /production/work-orders/{workOrderId}/wip-candidates': ['POP'],
  // 투입 미리 판정(사용자 결정 2026-12-16) — P-02-03 이 스캔 직후 부른다. 범위는 투입 POST 와 같다(W/O 공정의 「자재 투입」 · 단말 공장 LOT).
  'GET /production/work-orders/{workOrderId}/input-check': ['POP', 'MOBILE'],
  // 실적 저장 전 초과 확인(사용자 결정 2026-12-21) — P-02-04 가 실적·정정 저장 직전에 부른다. 실적 목록과 같은 「실적 입력」 축.
  'GET /production/work-orders/{workOrderId}/result-check': ['POP'],
  'GET /trace/lots/{lotId}': ['POP', 'MOBILE'],
  'GET /trace/lots/{lotId}/holds': ['MOBILE'],
  'GET /trace/serial-numbers': ['POP'],
  'GET /production/material-consumptions': ['POP', 'MOBILE'],
  'GET /production/purges': ['POP'],
  // POP 실적 정정(P-02-04·P-04-03)이 정정할 실적을 고른다 — 정정 POST 와 같은 플래그(「실적 입력」).
  'GET /production/production-results': ['POP'],
};

export async function assertTerminalReadScope(
  prisma: PrismaService, request: Request, key: string, terminal: TerminalContext,
): Promise<void> {
  const query = request.query as Record<string, unknown>;
  const plantId = terminal.plantId;

  /**
   * POP 의 W/O 단위 조회 — 그 W/O 공정의 이 단말 매핑에서 작업 시작·자재 투입·실적 입력 중 하나라도 켜져 있으면 읽는다.
   * 세 화면(작업 시작·투입·실적)이 모두 이 조회로 W/O 공정을 찾으므로, 화면에 들어갈 수 있는 단말은 읽어야 한다(장부 P-113).
   * 저장은 그 일의 플래그 하나만 본다(`terminal-production-scope.ts`).
   */
  const ownWorkOrder = async (value: unknown, returnable = false): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_order.findFirst({
      where: { work_order_id: id, production_line: { plant_id: plantId },
        ...(terminal.terminalTypeCode === 'POP'
          ? { released_at: { not: null }, completed_at: null, closed_at: null,
              NOT: { status_code: 'CANCELLED' },
              routing_operation: { process: { terminal_process: { some: {
                terminal_id: terminal.terminalId,
                OR: [{ can_start_work: true }, { can_input_material: true }, { can_input_result: true }],
              } } } } } : {}) },
      select: { work_order_id: true },
    });
    if (row) return;
    // `returnable` — POP 반납 처리(P-02-16)의 W/O 단건: 「반납 가능」 단말은 공정 매핑 없이도 진행 중 W/O 와 마감(CLOSED) ∧ 최종 마감 전
    //   W/O 를 읽는다(피처 020 계약 §7). 최종 마감된 W/O·반납 권한 없는 단말은 아래 그대로 「이 W/O 는 마감됐습니다」 등.
    if (returnable && id !== null && terminal.terminalTypeCode === 'POP' && await returnableWorkOrder(prisma, terminal, id)) return;
    // POP 은 범위 밖 까닭이 W/O 상태뿐이면 그것을 알린다(저장 범위와 같은 문구) — 마감된 W/O 로 P-02-03 을 열 때 「마감됐습니다」.
    throw terminal.terminalTypeCode === 'POP' ? await workOrderOutOfScope(prisma, terminal, id) : outOfTerminalScope();
  };
  /**
   * POP 이 고른 W/O 가 취소됐는지 상세로 확인한다 — 편성 수정이 배포된 W/O 를 취소해도 POP 화면에 남아 있다(사용자 결정 2026-12-16).
   * 범위는 `ownWorkOrder` 와 같고 상태만 «배포된 적 있는 취소»다. 상세 읽기만 연다 — 쓰기와 다른 읽기는 지금처럼 「취소됐습니다」 401 이다.
   */
  const cancelledWorkOrder = async (value: unknown): Promise<boolean> => {
    const id = positiveId(value);
    if (id === null || terminal.terminalTypeCode !== 'POP') return false;
    return await prisma.work_order.count({
      where: { work_order_id: id, production_line: { plant_id: plantId }, released_at: { not: null }, status_code: 'CANCELLED',
        routing_operation: { process: { terminal_process: { some: {
          terminal_id: terminal.terminalId,
          OR: [{ can_start_work: true }, { can_input_material: true }, { can_input_result: true }],
        } } } } },
    }) > 0;
  };
  /**
   * POP 「작업 이력」(P-02-17 · 사용자 결정 2026-12-09)의 W/O 단위 읽기 — `workHistory=true` 를 붙인 조회만 마감된 W/O 까지 읽는다.
   * 붙이지 않은 조회는 `ownWorkOrder` 그대로라, 투입·실적 화면이 마감된 W/O 를 열면 지금처럼 「마감됐습니다」가 나온다.
   */
  const workHistory = terminal.terminalTypeCode === 'POP' && query.workHistory === 'true';
  const historyWorkOrder = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_order.findFirst({
      where: { work_order_id: id, ...workHistoryWorkOrderWhere(terminal) }, select: { work_order_id: true },
    });
    if (!row) throw outOfTerminalScope();
  };
  /**
   * POP 실적 목록 — W/O 하나로 묶어 읽는다. 단말 공장의 W/O 이고 그 공정 매핑의 「실적 입력」이 켜져 있어야 한다(정정 POST 와 같은 축).
   * 마감·완료 W/O 도 읽는다 — 읽기 전용이고, 정정 화면이 실적을 보이며 「마감되어 정정할 수 없습니다」를 띄운다.
   * 범위 밖 문구는 쓰기 경로와 같다 — 남의 공장·매핑 없음은 일반 문구, 취소·배포 전은 그 까닭, 플래그만 꺼졌으면 켤 곳.
   */
  const resultWorkOrder = async (value: unknown): Promise<void> => {
    if (value === undefined || value === '') {
      throw new ContractException(HttpStatus.BAD_REQUEST, [{
        scope: 'field', field: 'workOrderId', code: ERROR_CODE.REQUIRED, message: '단말은 W/O 를 골라 실적을 읽습니다 — workOrderId 가 필요합니다.',
      }]);
    }
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_order.findFirst({
      where: { work_order_id: id, production_line: { plant_id: plantId } },
      select: { status_code: true, released_at: true, routing_operation: { select: { process: { select: { terminal_process: {
        where: { terminal_id: terminal.terminalId }, select: { can_input_result: true },
      } } } } } },
    });
    const mapping = row?.routing_operation.process.terminal_process[0];
    if (!row || mapping === undefined) throw outOfTerminalScope();
    if (row.status_code === 'CANCELLED' || row.released_at === null) throw await workOrderOutOfScope(prisma, terminal, id);
    if (!mapping.can_input_result) throw flagDenied('실적 입력');
  };
  /** POP 반제품 후보 — 단말 공장의 진행 중 W/O 이고 그 공정 매핑이 「자재 투입」인 단말만(투입 POST 와 같은 축 · 피처 018 R-6). */
  const inputWorkOrder = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_order.findFirst({
      where: { work_order_id: id, production_line: { plant_id: plantId }, released_at: { not: null }, completed_at: null, closed_at: null,
        NOT: { status_code: 'CANCELLED' },
        routing_operation: { process: { terminal_process: { some: { terminal_id: terminal.terminalId, can_input_material: true } } } } },
      select: { work_order_id: true },
    });
    if (row) return;
    throw await workOrderOutOfScope(prisma, terminal, id);
  };
  const ownLot = async (value: unknown): Promise<void> => {
    const id = positiveId(value);
    const row = id === null ? null : await prisma.lot.findFirst({
      where: { lot_id: id, plant_id: plantId }, select: { lot_id: true },
    });
    if (!row) throw outOfTerminalScope();
  };
  /**
   * PDA 자재 투입의 W/O 단위 읽기(사용자 결정 2026-12-26) — 생산 창고 PDA 가 단말 공장의 진행 중 W/O 를 읽는다.
   * PDA 는 공정 배정이 없다. 상태 조건은 POP(`ownWorkOrder`)과 같고, 범위 밖 까닭이 상태뿐이면 그것을 알린다.
   */
  const mobile = terminal.terminalTypeCode === 'MOBILE';
  const mobileInputWorkOrder = async (value: unknown): Promise<void> => {
    await assertMobileInputTerminal(prisma, terminal);
    const id = positiveId(value);
    const row = id === null ? null : await prisma.work_order.findFirst({
      where: { work_order_id: id, production_line: { plant_id: plantId }, released_at: { not: null }, completed_at: null, closed_at: null,
        NOT: { status_code: 'CANCELLED' } },
      select: { work_order_id: true },
    });
    if (!row) throw await workOrderOutOfScope(prisma, terminal, id);
  };
  switch (key) {
    case 'GET /production/work-orders':
      if (terminal.terminalTypeCode === 'POP') {
        // 설비 없는 POP 도 목록을 본다(설비가 정해지지 않은 W/O 를 시작한다).
        // 재작업 실적(P-04-03)은 배포 전(PLANNED) 재작업 W/O 도 «보이기만» 한다 — 지시가 났는지 현장이 알게(장부 P-113).
        //   고르기·저장은 배포된 것만이다(실적 저장이 PLANNED 를 받지 않는다).
        const plannedRework = query.workOrderTypeCode === 'REWORK' && query.statusCode === 'PLANNED';
        // POP 홈 「오늘 작업 현황」의 완료 수(omf-all-around#291) — 끝난 W/O(완료·마감)는 «최근 갱신분»만 본다.
        //   현장의 [작업지시 마감]은 W/O 를 CLOSED 로 바로 보내므로 마감도 «끝난 것»으로 센다.
        //   지난 이력 전체를 단말이 훑지 않도록 `updatedSince` 를 48시간 안으로 묶는다.
        const recentFinished = isFinishedStatusList(query.statusCode) && isRecent(query.updatedSince, RECENT_FINISHED_MS);
        // 반납 처리(P-02-16)의 「마감 · 최종 마감 전」 — `fieldReturn=true` 를 붙인 「반납 가능」 단말만(피처 020 계약 §7).
        const returnableClosed = isReturnableClosedQuery(query) && isFieldReturnListQuery(query) && await canReturnMaterial(prisma, terminal);
        // 작업 이력(P-02-17 · 사용자 결정 2026-12-09) — 기간 안에 마감된 W/O 와 진행 중 W/O. 기간(92일 이하)·공정 매핑 범위는 목록 서비스가 건다.
        const workHistory = query.workHistory === 'true';
        if (query.open !== 'true' && !plannedRework && !recentFinished && !returnableClosed && !workHistory) throw outOfTerminalScope();
        if (query.plannedEquipmentId !== undefined) await listEquipment(prisma, terminal, query.plannedEquipmentId, messageLocale(request.headers['accept-language']));
        // 목록 서비스가 이 단말의 공정 매핑으로 좁힌다 — 재작업은 실적 입력, 그 밖은 작업 시작·자재 투입·실적 입력 중 하나라도 켠 공정이다(피처 017 T056).
        //   `fieldReturn=true` 인 반납 처리의 「진행 중」(open=true · 유형 없음)·「마감 · 최종 마감 전」은 「반납 가능」 단말이면 공장 전체다
        //   (반납은 단말 기능 · 피처 020 계약 §7). 붙이지 않은 목록은 위 범위 그대로다.
      } else if (mobile && query.open === 'true' && query.successorOfWorkOrderId === undefined) {
        // PDA 자재 투입의 W/O 고르기(사용자 결정 2026-12-26) — 생산 창고 PDA 가 공장의 열린 W/O 를 읽는다. 공정 배정은 없다.
        await assertMobileInputTerminal(prisma, terminal);
      } else if (terminal.terminalTypeCode !== 'TRACKING_SYSTEM') {
        await ownWorkOrder(query.successorOfWorkOrderId);
      }
      // TRACKING_SYSTEM 은 공장 W/O 전체를 읽는다 — 공장 범위는 목록 서비스(`workOrderListWhere`)가 모든 단말에 건다.
      break;
    case 'GET /production/work-sessions':
      await (mobile ? mobileInputWorkOrder(query.workOrderId) : ownWorkOrder(query.workOrderId));
      break;
    case 'GET /production/material-consumptions':
      if (mobile) await mobileInputWorkOrder(query.workOrderId);
      else await (workHistory ? historyWorkOrder(query.workOrderId) : ownWorkOrder(query.workOrderId));
      break;
    case 'GET /production/purges':
      await ownWorkOrder(query.workOrderId);
      break;
    case 'GET /production/production-results':
      await resultWorkOrder(query.workOrderId);
      break;
    case 'GET /production/work-orders/{workOrderId}/result-check':
      await resultWorkOrder(request.params.workOrderId);
      break;
    case 'GET /production/work-orders/{workOrderId}':
    case 'GET /production/work-orders/{workOrderId}/watch':
      if (mobile) await mobileInputWorkOrder(request.params.workOrderId);
      else if (workHistory) await historyWorkOrder(request.params.workOrderId);
      else if (!await cancelledWorkOrder(request.params.workOrderId)) await ownWorkOrder(request.params.workOrderId, true);
      break;
    case 'GET /production/work-orders/{workOrderId}/work-log':
      await historyWorkOrder(request.params.workOrderId);
      break;
    case 'GET /production/work-orders/{workOrderId}/close-adjustments':
      // 「반납 가능」 단말은 소모 조정을 등록하는 W/O 의 목록도 읽는다(이력 표시와 무관) — 이력 범위는 미착수 W/O 와 반납만 켠 단말을
      //   빼므로, 거기서 넘긴 것을 다시 읽지 못해 취소할 수 없었다(W/O 자재 넘김 · 클라이언트 요청 2026-12-10).
      if (await returnProcessingWorkOrder(prisma, terminal, request.params.workOrderId)) break;
      if (!workHistory) throw outOfTerminalScope();
      await historyWorkOrder(request.params.workOrderId);
      break;
    case 'GET /maintenance/tool-usages':
      // 다른 화면이 쓰지 않는 읽기다 — 이력 표시 없이는 열지 않는다. W/O 를 정해야 한다(없으면 공장 전체가 나온다).
      if (!workHistory) throw outOfTerminalScope();
      await historyWorkOrder(query.workOrderId);
      break;
    case 'GET /production/work-orders/{workOrderId}/wip-candidates':
      await inputWorkOrder(request.params.workOrderId);
      break;
    case 'GET /production/work-orders/{workOrderId}/input-check':
      await (mobile ? mobileInputWorkOrder(request.params.workOrderId) : inputWorkOrder(request.params.workOrderId));
      // 빠진 lotId 는 계약 검증(뒤 가드)이 400 으로 막는다.
      if (query.lotId !== undefined) await ownLot(query.lotId);
      break;
    case 'GET /trace/lots':
      if (!nonempty(query.lotNo) && !nonempty(query.q) && !nonempty(query.lotIds) && positiveId(query.itemId) === null
        && positiveId(query.workOrderId) === null) throw outOfTerminalScope();
      if (query.workOrderId !== undefined) await (workHistory ? historyWorkOrder(query.workOrderId) : ownWorkOrder(query.workOrderId));
      requirePlantQuery(request, plantId);
      break;
    case 'GET /trace/lots/{lotId}':
    case 'GET /trace/lots/{lotId}/holds':
      await ownLot(request.params.lotId);
      break;
    case 'GET /trace/serial-numbers':
      await ownLot(query.lotId);
      break;
    default:
      throw outOfTerminalScope();
  }
}

/**
 * 단말 공장의 반납 처리 대상 W/O — 진행 중(배포됨·완료·마감·취소 아님) 또는 마감(CLOSED) ∧ 최종 마감 전 — 이고, 단말이 「반납 가능」인가
 * (피처 020 계약 §7). 공정 매핑은 보지 않는다(반납은 단말 기능).
 */
async function returnableWorkOrder(prisma: PrismaService, terminal: TerminalContext, id: bigint): Promise<boolean> {
  const row = await prisma.work_order.findFirst({
    where: { work_order_id: id, production_line: { plant_id: terminal.plantId }, released_at: { not: null },
      OR: [
        { completed_at: null, closed_at: null, NOT: { status_code: 'CANCELLED' } },
        { status_code: 'CLOSED', closed_at: { not: null }, work_order_final_close: { is: null } },
      ] },
    select: { work_order_id: true },
  });
  return row !== null && await canReturnMaterial(prisma, terminal);
}

/**
 * POP W/O 목록의 설비 — 단말 공장의 설비여야 한다(옆 설비의 W/O 도 찾는다 · 장부 P-123).
 * 없는 설비는 POP 이 옛 설비 번호를 들고 있는 것이다 — 설비를 다시 넣으면 번호가 바뀐다(현장 2026-12-16 POP-INJ-028).
 * 그래서 「범위 밖」 대신 이 단말의 지금 설비와 할 일(다시 시작)을 알린다. 남의 공장 설비도 이 공장에는 없는 설비라 같은 401 이다.
 */
async function listEquipment(prisma: PrismaService, terminal: TerminalContext, value: unknown, locale: MessageLocale): Promise<void> {
  const id = positiveId(value);
  if (id === null) throw outOfTerminalScope();
  const row = await prisma.equipment.findFirst({ where: { equipment_id: id, plant_id: terminal.plantId }, select: { equipment_id: true } });
  if (row) return;
  const own = terminal.equipmentId === null ? null : await prisma.equipment.findUnique({
    where: { equipment_id: terminal.equipmentId }, select: { equipment_code: true, equipment_name: true, name_vi: true },
  });
  // 문장은 나가는 길에서 번역되지만 설비 이름은 기준정보 값이라 표로 바꿀 수 없다 — 요청 언어의 이름을 넣는다.
  const name = own === null ? null : locale === 'vi' ? own.name_vi ?? own.equipment_name : own.equipment_name;
  const message = own === null
    ? `없는 설비(#${id})로 조회했습니다. POP 을 다시 시작하세요.`
    : `없는 설비(#${id})로 조회했습니다. 이 단말의 설비는 ${name}(${own.equipment_code})입니다. POP 을 다시 시작하세요.`;
  throw new ContractException(HttpStatus.UNAUTHORIZED, [{ scope: 'screen', code: ERROR_CODE.TERMINAL_EQUIPMENT_STALE, message }]);
}
