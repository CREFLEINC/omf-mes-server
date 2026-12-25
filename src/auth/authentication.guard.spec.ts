import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';

import { CONTRACT_OPERATION } from '../common/contract';
import { ContractException } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { AuthenticationGuard } from './authentication.guard';
import { currentSession } from './session-resolver.service';
import { SessionResolver } from './session-resolver.service';
import { currentTerminal } from './terminal-context';
import { currentTerminalInventoryScope } from './terminal-inventory-scope';
import { TERMINAL_ACCESSIBLE_SCREENS_OPERATION, TERMINAL_REGISTRATION_OPERATION } from './terminal-registration-operation';
import { TERMINAL_READ_OPERATIONS } from './terminal-read-policy';
import { TERMINAL_QUALITY_READ_OPERATIONS } from './terminal-quality-read-scope';
import { AuthCache } from './auth-cache';

const jwt = new JwtService({ secret: 'fr004-terminal-auth-test-secret-long-enough' });

function setup(type: 'POP' | 'MOBILE' = 'MOBILE', options: { active?: boolean; version?: number; account?: boolean; plantId?: bigint } = {}) {
  const terminal = {
    terminal_id: 7n, terminal_code: 'FR004-DEVICE-01', plant_id: options.plantId ?? 3n,
    terminal_type_code: type, equipment_id: 5n,
    is_active: options.active ?? true, token_version: options.version ?? 2, token_issued_at: null, terminal_extra_warehouse: [],
  };
  const prisma = {
    terminal: { findUnique: jest.fn().mockResolvedValue(terminal) },
    work_order: { findFirst: jest.fn().mockResolvedValue({ work_order_id: 11n }), count: jest.fn().mockResolvedValue(0) },
    // 「반납 가능」 매핑은 없다(findFirst null) — 마감 ∧ 최종 마감 전 W/O 읽기(피처 020 계약 §7)는 열리지 않는다.
    terminal_process: { findMany: jest.fn().mockResolvedValue([{ process_id: 13n }]), findFirst: jest.fn().mockResolvedValue(null) },
    worker: { findFirst: jest.fn().mockResolvedValue({ worker_id: 19n }) },
    equipment: { findFirst: jest.fn().mockResolvedValue({ equipment_id: 5n }),
      findUnique: jest.fn().mockResolvedValue({ equipment_code: 'EQ-5', equipment_name: '사출기 5호기', name_vi: null }) },
    warehouse: { findFirst: jest.fn().mockResolvedValue({ warehouse_id: 29n }) },
    mold: { findFirst: jest.fn().mockResolvedValue({ mold_id: 31n }) },
    location: { findFirst: jest.fn().mockResolvedValue({ location_id: 37n }), count: jest.fn().mockResolvedValue(1) },
    lot: { findFirst: jest.fn().mockResolvedValue({ lot_id: 43n }) },
    inventory_count: { findFirst: jest.fn().mockResolvedValue({ inventory_count_id: 47n }) },
    inspection_request: { findFirst: jest.fn().mockResolvedValue({ inspection_request_id: 61n }) },
    shipment_request: { findMany: jest.fn().mockResolvedValue([]) },
    plant: { findUnique: jest.fn().mockResolvedValue({ business_unit_id: null }) },
    nonconformance: { findFirst: jest.fn().mockResolvedValue({ nonconformance_id: 67n }) },
  } as unknown as PrismaService;
  const account = { userId: 1, permissions: ['W-CO-06'] };
  const resolver = { resolve: jest.fn().mockResolvedValue(options.account ? account : null) } as unknown as SessionResolver;
  const guard = new AuthenticationGuard(new Reflector(), resolver, jwt, prisma, new AuthCache());
  const token = jwt.sign({ sub: 7, typ: 'terminal', tv: 2, terminalCode: terminal.terminal_code, plantId: 3 });
  return { guard, prisma, token };
}

function context(key: string, query: Record<string, unknown>, params: Record<string, string>, authorization?: string) {
  const headers: Record<string, string> = authorization ? { authorization } : {};
  const request = { headers, query, params, body: {},
    header: (name: string) => headers[name.toLowerCase()] } as unknown as Request;
  const handler = (): void => undefined;
  Reflect.defineMetadata(CONTRACT_OPERATION, key, handler);
  const execution = {
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { request, execution };
}

function registrationContext(authorization?: string) {
  const result = context('POST /mdm/terminals/{terminalId}:confirm-registration', {}, { terminalId: '7' }, authorization);
  Reflect.defineMetadata(TERMINAL_REGISTRATION_OPERATION, true, result.execution.getHandler());
  return result;
}

function accessibleScreensContext(authorization?: string, terminalId = '7') {
  const result = context('GET /mdm/terminals/{terminalId}/accessible-screens', {}, { terminalId }, authorization);
  Reflect.defineMetadata(TERMINAL_ACCESSIBLE_SCREENS_OPERATION, true, result.execution.getHandler());
  return result;
}

async function statusOf(promise: Promise<unknown>): Promise<number> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ContractException);
  return (error as ContractException).getStatus();
}

describe('FR-004/005 terminal bearer authentication', () => {
  it('accepts POP registration only with its current, active, same-plant bearer', async () => {
    const pop = setup('POP');
    const own = registrationContext(`Bearer ${pop.token}`);
    expect(await pop.guard.canActivate(own.execution)).toBe(true);
    expect(currentTerminal(own.request)).toMatchObject({ terminalId: 7n, plantId: 3n, terminalTypeCode: 'POP' });
    expect(await statusOf(pop.guard.canActivate(registrationContext().execution))).toBe(401);
    expect(await statusOf(setup('POP', { version: 3 }).guard.canActivate(
      registrationContext(`Bearer ${pop.token}`).execution))).toBe(401);
    expect(await statusOf(setup('POP', { active: false }).guard.canActivate(
      registrationContext(`Bearer ${pop.token}`).execution))).toBe(401);
    expect(await statusOf(setup('POP', { plantId: 4n }).guard.canActivate(
      registrationContext(`Bearer ${pop.token}`).execution))).toBe(401);
  });

  it('allows only the own current POP bearer to read accessible screens', async () => {
    const pop = setup('POP');
    const own = accessibleScreensContext(`Bearer ${pop.token}`);
    expect(await pop.guard.canActivate(own.execution)).toBe(true);
    expect(currentTerminal(own.request)).toMatchObject({ terminalId: 7n, plantId: 3n, terminalTypeCode: 'POP' });
    expect(await statusOf(pop.guard.canActivate(accessibleScreensContext().execution))).toBe(401);
    expect(await statusOf(pop.guard.canActivate(accessibleScreensContext(`Bearer ${pop.token}`, '8').execution))).toBe(401);
    expect(await statusOf(setup('MOBILE').guard.canActivate(
      accessibleScreensContext(`Bearer ${setup('MOBILE').token}`).execution))).toBe(401);
    expect(await statusOf(setup('POP', { version: 3 }).guard.canActivate(
      accessibleScreensContext(`Bearer ${pop.token}`).execution))).toBe(401);
    expect(await statusOf(setup('POP', { active: false }).guard.canActivate(
      accessibleScreensContext(`Bearer ${pop.token}`).execution))).toBe(401);
    expect(await statusOf(setup('POP', { plantId: 4n }).guard.canActivate(
      accessibleScreensContext(`Bearer ${pop.token}`).execution))).toBe(401);
  });

  // 품질 +2 — POP 시리얼 OQC 스캔·의뢰의 시리얼 판정(omf-all-around#68 · 장부 P-101): 44 → 46.
  // +1 — PDA 제품 입고·적치의 위치 지정 품목(omf-all-around#293): 46 → 47.
  // +1 — POP 반제품 후보(피처 018 · omf-all-around#365): 47 → 48.
  // +1 — POP 실적 정정 화면의 실적 목록(GET /production/production-results).
  it('keeps the 57 reviewed generic and quality read keys disjoint', () => {
    const generic = Object.keys(TERMINAL_READ_OPERATIONS);
    const quality = Object.keys(TERMINAL_QUALITY_READ_OPERATIONS);
    // POP 「작업 이력」의 탭 둘(반납 · 툴 사용실적 · 사용자 결정 2026-12-09): 36 → 38.
    // POP 교대 목록(교대 시작 뒤 작업자 확인 · 사용자 결정 2026-12-10): 38 → 39.
    // POP 퍼지 목록(P-02-04 퍼지 탭 · 사용자 결정 2026-12-11): 39 → 40.
    // 투입 미리 판정(사용자 결정 2026-12-16): 40 → 41.
    // 실적 저장 전 초과 확인(사용자 결정 2026-12-21): 41 → 42.
    // 피킹 목록을 뺐다 — 물류 범위(`terminal-logistics-scope.ts`)가 먼저 판정해 여기 검사는 닿지 않았다: 42 → 41.
    expect(generic).toHaveLength(41);
    // 생산 창고 OQC 스캔(P-04-11 · 사용자 결정 2026-12-16): 14 → 15. 채울 LOT 찾기(2026-12-25): 15 → 16.
    expect(quality).toHaveLength(16);
    expect(new Set([...generic, ...quality]).size).toBe(57);
    expect([...generic, ...quality].every((key) => key.startsWith('GET '))).toBe(true);
  });

  it('accepts mobile worker-directory bearer without an account session and attaches its plant', async () => {
    const { guard, token } = setup();
    const { request, execution } = context('GET /mdm/workers', { plantId: '3', includeInactive: 'false' }, {}, `Bearer ${token}`);
    expect(await guard.canActivate(execution)).toBe(true);
    expect(currentTerminal(request)).toMatchObject({ terminalId: 7n, plantId: 3n, terminalTypeCode: 'MOBILE' });
    expect(currentSession(request)).toBeUndefined();
    expect(request.query.plantId).toBe(3);
  });

  it('accepts POP worker-number lookup and scopes its otherwise unfiltered plant', async () => {
    const { guard, token } = setup('POP');
    const { request, execution } = context('GET /mdm/workers', { workerNo: '900028' }, {}, `Bearer ${token}`);
    expect(await guard.canActivate(execution)).toBe(true);
    expect(request.query.plantId).toBe(3);
  });

  it('denies missing bearer, admin token issuance, and account-current to bearer-only devices', async () => {
    const { guard, token } = setup('POP');
    expect(await statusOf(guard.canActivate(context('GET /mdm/workers', { workerNo: '900028' }, {}).execution))).toBe(401);
    expect(await statusOf(guard.canActivate(context('POST /mdm/terminals/{terminalId}:issue-token', {}, { terminalId: '7' }, `Bearer ${token}`).execution))).toBe(401);
    expect(await statusOf(guard.canActivate(context('GET /app/sessions/current', {}, {}, `Bearer ${token}`).execution))).toBe(401);
  });

  it('lets POP and MOBILE read only their own current terminal detail', async () => {
    for (const type of ['POP', 'MOBILE'] as const) {
      const own = setup(type);
      const read = context('GET /mdm/terminals/{terminalId}', {}, { terminalId: '7' }, `Bearer ${own.token}`);
      expect(await own.guard.canActivate(read.execution)).toBe(true);
      expect(currentTerminal(read.request)).toMatchObject({ terminalId: 7n, terminalTypeCode: type });
      expect(await statusOf(own.guard.canActivate(context('GET /mdm/terminals/{terminalId}', {}, { terminalId: '8' }, `Bearer ${own.token}`).execution))).toBe(401);
      for (const stale of [{ version: 3 }, { active: false }, { plantId: 4n }]) {
        const denied = setup(type, stale);
        expect(await statusOf(denied.guard.canActivate(context('GET /mdm/terminals/{terminalId}', {}, { terminalId: '7' }, `Bearer ${own.token}`).execution))).toBe(401);
      }
    }
    // The process map stays POP-only; MOBILE gains the detail row, not work configuration.
    const mobile = setup();
    expect(await statusOf(mobile.guard.canActivate(context('GET /mdm/terminals/{terminalId}/processes', {}, { terminalId: '7' }, `Bearer ${mobile.token}`).execution))).toBe(401);
  });

  it('allows POP inspection items for its equipment and in-service same-plant equipment only', async () => {
    const { guard, token, prisma } = setup('POP');
    expect(await guard.canActivate(context('GET /mdm/equipments/{equipmentId}/inspection-items',
      {}, { equipmentId: '5' }, `Bearer ${token}`).execution)).toBe(true);
    expect(await guard.canActivate(context('GET /mdm/equipments/{equipmentId}/inspection-items',
      {}, { equipmentId: '6' }, `Bearer ${token}`).execution)).toBe(true);
    expect(prisma.equipment.findFirst).toHaveBeenLastCalledWith({
      where: { equipment_id: 6n, plant_id: 3n, status_code: 'IN_SERVICE', is_active: true }, select: { equipment_id: true },
    });
    (prisma.equipment.findFirst as jest.Mock).mockResolvedValueOnce(null);
    expect(await statusOf(guard.canActivate(context('GET /mdm/equipments/{equipmentId}/inspection-items',
      {}, { equipmentId: '6' }, `Bearer ${token}`).execution))).toBe(401);
  });

  it('a terminal of the wrong type gets 401 that names the right device and screen, not a login prompt', async () => {
    const { guard, token } = setup('POP');
    const error = await guard.canActivate(context('GET /inventory/counts', {}, {}, `Bearer ${token}`).execution)
      .catch((caught: unknown) => caught) as ContractException;
    expect(error.getStatus()).toBe(401);
    expect(error.errors[0].message).toContain('PDA(모바일 단말) 실물 카운트(M-01-11)에서 하세요');
  });

  it('denies cross-plant, reissued, inactive, and session-typed bearer tokens', async () => {
    const normal = setup();
    expect(await statusOf(normal.guard.canActivate(context('GET /mdm/workers', { plantId: '4' }, {}, `Bearer ${normal.token}`).execution))).toBe(401);
    const reissued = setup('MOBILE', { version: 3 });
    expect(await statusOf(reissued.guard.canActivate(context('GET /mdm/workers', { plantId: '3' }, {}, `Bearer ${reissued.token}`).execution))).toBe(401);
    const inactive = setup('MOBILE', { active: false });
    expect(await statusOf(inactive.guard.canActivate(context('GET /mdm/workers', { plantId: '3' }, {}, `Bearer ${inactive.token}`).execution))).toBe(401);
    const sessionToken = jwt.sign({ sub: 7, typ: 'session', tv: 2 });
    expect(await statusOf(normal.guard.canActivate(context('GET /mdm/workers', { plantId: '3' }, {}, `Bearer ${sessionToken}`).execution))).toBe(401);
  });

  it('lets a POP look up work orders of another same-plant equipment, but not a missing or foreign one', async () => {
    const { guard, token, prisma } = setup('POP');
    expect(await guard.canActivate(context('GET /production/work-orders', { open: 'true', plannedEquipmentId: '6' }, {}, `Bearer ${token}`).execution)).toBe(true);
    expect(prisma.equipment.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { equipment_id: 6n, plant_id: 3n } }));
    (prisma.equipment.findFirst as jest.Mock).mockResolvedValueOnce(null);
    expect(await statusOf(guard.canActivate(context('GET /production/work-orders', { open: 'true', plannedEquipmentId: '7' }, {}, `Bearer ${token}`).execution))).toBe(401);
  });

  it('accepts POP all-view only for open work orders in its mapped process', async () => {
    const { guard, token, prisma } = setup('POP');
    const all = context('GET /production/work-orders', { open: 'true' }, {}, `Bearer ${token}`);
    expect(await guard.canActivate(all.execution)).toBe(true);
    expect(await statusOf(guard.canActivate(context('GET /production/work-orders', { open: 'false' }, {}, `Bearer ${token}`).execution))).toBe(401);
    // 재작업 실적 화면의 배포 전 재작업 W/O 목록 — 재작업·PLANNED 짝일 때만 연다.
    expect(await guard.canActivate(context('GET /production/work-orders', { workOrderTypeCode: 'REWORK', statusCode: 'PLANNED' }, {}, `Bearer ${token}`).execution)).toBe(true);
    expect(await statusOf(guard.canActivate(context('GET /production/work-orders', { statusCode: 'PLANNED' }, {}, `Bearer ${token}`).execution))).toBe(401);
    expect(await statusOf(guard.canActivate(context('GET /production/work-orders', { workOrderTypeCode: 'REWORK', statusCode: 'CLOSED' }, {}, `Bearer ${token}`).execution))).toBe(401);
    // 짝은 PLANNED «하나»다 — 쉼표 다중 값으로 다른 상태를 끼워 넣지 못한다.
    expect(await statusOf(guard.canActivate(context('GET /production/work-orders', { workOrderTypeCode: 'REWORK', statusCode: 'PLANNED,IN_PROGRESS' }, {}, `Bearer ${token}`).execution))).toBe(401);
    expect(await statusOf(guard.canActivate(context('GET /production/work-orders', { workOrderTypeCode: 'REWORK', statusCode: 'PLANNED,' }, {}, `Bearer ${token}`).execution))).toBe(401);
    expect(await guard.canActivate(context('GET /production/work-orders/{workOrderId}', {}, { workOrderId: '11' }, `Bearer ${token}`).execution)).toBe(true);
    expect(prisma.work_order.findFirst).toHaveBeenCalledWith({
      where: { work_order_id: 11n, production_line: { plant_id: 3n },
        released_at: { not: null }, completed_at: null, closed_at: null,
        NOT: { status_code: 'CANCELLED' },
        // W/O 단위 조회는 작업 시작·자재 투입·실적 입력 중 하나라도 켠 매핑이면 읽는다 — 세 화면이 이 조회로 W/O 공정을 찾는다.
        routing_operation: { process: { terminal_process: {
          some: { terminal_id: 7n, OR: [{ can_start_work: true }, { can_input_material: true }, { can_input_result: true }] },
        } } },
      },
      select: { work_order_id: true },
    });
    (prisma.work_order.findFirst as jest.Mock).mockResolvedValueOnce(null);
    expect(await statusOf(guard.canActivate(context('GET /production/work-orders/{workOrderId}', {}, { workOrderId: '12' }, `Bearer ${token}`).execution))).toBe(401);
  });

  it('allows reviewed inventory reads and a real-worker terminal write', async () => {
    const { guard, token } = setup('MOBILE');
    const detail = context('GET /inventory/counts/{inventoryCountId}/lines', {},
      { inventoryCountId: '47' }, `Bearer ${token}`);
    expect(await guard.canActivate(detail.execution)).toBe(true);
    expect(currentTerminalInventoryScope(detail.request)).toMatchObject({ plantId: 3n, terminalId: 7n });
    const write = (workerNo?: string) => {
      const made = context('PUT /inventory/counts/{inventoryCountId}/lines', {}, { inventoryCountId: '47' }, `Bearer ${token}`);
      made.request.body = { locationId: 37, lines: [] };
      if (workerNo !== undefined) made.request.headers['x-worker-no'] = workerNo;
      return made;
    };
    const create = write('900028');
    expect(await guard.canActivate(create.execution)).toBe(true);
    expect(currentTerminalInventoryScope(create.request)).toMatchObject({ workerId: 19n, plantId: 3n });
    expect(await statusOf(guard.canActivate(write().execution))).toBe(401);
  });

  it('links POP quality details to its mapped W/O before exposing a plan or nonconformance', async () => {
    const { guard, token, prisma } = setup('POP');
    expect(await guard.canActivate(context('GET /quality/inspection-plan-versions/{inspectionPlanVersionId}',
      {}, { inspectionPlanVersionId: '71' }, `Bearer ${token}`).execution)).toBe(true);
    // 기준 버전은 의뢰 목록과 같은 범위 — 매핑된 작업지시 또는 자기 공장 OQC(omf-all-around#252).
    expect(prisma.inspection_request.findFirst).toHaveBeenCalledWith({
      where: { AND: [{ inspection_plan_version_id: 71n }, { OR: [
        { work_order: {
          production_line: { plant_id: 3n },
          routing_operation: { process: { terminal_process: {
            some: { terminal_id: 7n, can_start_work: true },
          } } },
        } },
        { inspection_type_code: 'OQC', OR: [
          { lot: { plant_id: 3n } },
          { target_type_code: 'SHIPMENT_REQUEST', target_id: { in: [] } },
        ] },
      ] }] }, select: { inspection_request_id: true },
    });
    (prisma.nonconformance.findFirst as jest.Mock).mockResolvedValueOnce(null);
    expect(await statusOf(guard.canActivate(context('GET /quality/nonconformances/{nonconformanceId}',
      {}, { nonconformanceId: '67' }, `Bearer ${token}`).execution))).toBe(401);
  });

  it('preserves the existing account-session path for administrator operations', async () => {
    const { guard } = setup('MOBILE', { account: true });
    const { request, execution } = context('POST /mdm/terminals/{terminalId}:issue-token', {}, { terminalId: '7' });
    expect(await guard.canActivate(execution)).toBe(true);
    expect(currentSession(request)?.userId).toBe(1);
    expect(currentTerminal(request)).toBeUndefined();
  });

  it('allows only the selected FR-005 batch-01 channel pairs, including q-less item lists', async () => {
    const candidates: Array<[string, 'POP' | 'MOBILE', Record<string, unknown>, Record<string, string>]> = [
      ['GET /mdm/code-values', 'POP', { codeGroupCode: 'LOT_STATUS' }, {}],
      ['GET /mdm/items', 'POP', { includeInactive: 'true' }, {}],
      ['GET /mdm/items/{itemId}', 'POP', {}, { itemId: '41' }],
      ['GET /mdm/molds', 'POP', { q: 'FR005-MOLD' }, {}],
      ['GET /mdm/molds/{moldId}', 'POP', {}, { moldId: '31' }],
      ['GET /mdm/partners', 'POP', { includeInactive: 'true' }, {}],
      ['GET /mdm/code-values', 'MOBILE', { codeGroupCode: 'LOT_STATUS' }, {}],
      ['GET /mdm/equipments', 'MOBILE', { statusCode: 'IN_SERVICE', page: '0' }, {}],
      ['GET /mdm/items', 'MOBILE', { size: '200' }, {}],
      ['GET /mdm/items/{itemId}', 'MOBILE', {}, { itemId: '41' }],
      ['GET /mdm/locations', 'MOBILE', { warehouseId: '29' }, {}],
      ['GET /mdm/locations/{locationId}', 'MOBILE', {}, { locationId: '37' }],
      ['GET /mdm/locations/{locationId}/items', 'MOBILE', {}, { locationId: '37' }],
      ['GET /mdm/partners', 'MOBILE', { roleTypeCode: 'SUPPLIER' }, {}],
      ['GET /mdm/partners', 'MOBILE', { roleTypeCode: 'CUSTOMER' }, {}],
      ['GET /mdm/uoms', 'MOBILE', { includeInactive: 'true' }, {}],
    ];
    for (const [key, type, query, params] of candidates) {
      const { guard, token } = setup(type);
      expect(await guard.canActivate(context(key, query, params, `Bearer ${token}`).execution)).toBe(true);
    }
  });

  // 장부 P-28 — P-06-01(창고 적재 위치 라벨 발행)이 POP 에서 창고를 고르고 위치를 뽑는다.
  it('⭐ POP 도 창고·위치 목록을 읽되 위치는 단말 공장 창고로 묶인다', async () => {
    const pop = setup('POP');
    const bearer = `Bearer ${pop.token}`;
    const warehouses = context('GET /mdm/warehouses', { includeInactive: 'false' }, {}, bearer);
    expect(await pop.guard.canActivate(warehouses.execution)).toBe(true);
    // 공장 좁힘은 컨트롤러가 이 단말 컨텍스트로 한다.
    expect(currentTerminal(warehouses.request)).toMatchObject({ plantId: 3n, terminalTypeCode: 'POP' });

    expect(await pop.guard.canActivate(context('GET /mdm/locations',
      { warehouseId: '29', includeInactive: 'true' }, {}, bearer).execution)).toBe(true);
    expect(pop.prisma.warehouse.findFirst).toHaveBeenCalledWith({
      where: { warehouse_id: 29n, plant_id: 3n }, select: { warehouse_id: true },
    });
    (pop.prisma.warehouse.findFirst as jest.Mock).mockResolvedValueOnce(null);
    expect(await statusOf(pop.guard.canActivate(context('GET /mdm/locations',
      { warehouseId: '30' }, {}, bearer).execution))).toBe(401);
    expect(await statusOf(pop.guard.canActivate(context('GET /mdm/locations', {}, {}, bearer).execution))).toBe(401);
  });

  it('scopes mold and equipment lists and rejects out-of-plant detail IDs', async () => {
    const pop = setup('POP');
    const moldList = context('GET /mdm/molds', { q: 'FR005-MOLD' }, {}, `Bearer ${pop.token}`);
    expect(await pop.guard.canActivate(moldList.execution)).toBe(true);
    expect(moldList.request.query.plantId).toBe(3);
    expect(await statusOf(pop.guard.canActivate(context('GET /mdm/molds', { plantId: '4' }, {}, `Bearer ${pop.token}`).execution))).toBe(401);
    (pop.prisma.mold.findFirst as jest.Mock).mockResolvedValue(null);
    expect(await statusOf(pop.guard.canActivate(context('GET /mdm/molds/{moldId}', {}, { moldId: '31' }, `Bearer ${pop.token}`).execution))).toBe(401);
    expect(pop.prisma.mold.findFirst).toHaveBeenCalledWith({
      where: { mold_id: 31n, plant_id: 3n }, select: { mold_id: true },
    });

    const mobile = setup('MOBILE');
    const equipmentList = context('GET /mdm/equipments', { statusCode: 'IN_SERVICE' }, {}, `Bearer ${mobile.token}`);
    expect(await mobile.guard.canActivate(equipmentList.execution)).toBe(true);
    expect(equipmentList.request.query.plantId).toBe(3);
    (mobile.prisma.location.findFirst as jest.Mock).mockResolvedValue(null);
    expect(await statusOf(mobile.guard.canActivate(context('GET /mdm/locations/{locationId}', {}, { locationId: '37' }, `Bearer ${mobile.token}`).execution))).toBe(401);
    expect(mobile.prisma.location.findFirst).toHaveBeenCalledWith({
      where: { location_id: 37n, warehouse: { plant_id: 3n } }, select: { location_id: true },
    });
    expect(await statusOf(mobile.guard.canActivate(context('GET /mdm/locations/{locationId}/items', {}, { locationId: '37' }, `Bearer ${mobile.token}`).execution))).toBe(401);
    expect(await statusOf(setup('POP').guard.canActivate(context('GET /mdm/locations/{locationId}/items', {}, { locationId: '37' }, `Bearer ${setup('POP').token}`).execution))).toBe(401);
    expect(await statusOf(mobile.guard.canActivate(context('GET /mdm/molds', {}, {}, `Bearer ${mobile.token}`).execution))).toBe(401);
  });

  // 장부 P-123 — POP 이 옆 설비의 W/O 를 찾으려 같은 공장의 가동 설비 목록을 읽는다.
  it('POP 설비 목록은 단말 공장·가동 설비로 덮어쓰고, 다른 공장을 걸면 401 이다', async () => {
    const pop = setup('POP');
    const list = context('GET /mdm/equipments', { statusCode: 'RETIRED', includeInactive: 'true' }, {}, `Bearer ${pop.token}`);
    expect(await pop.guard.canActivate(list.execution)).toBe(true);
    expect(list.request.query).toEqual({ statusCode: 'IN_SERVICE', plantId: 3 });
    expect(await statusOf(pop.guard.canActivate(context('GET /mdm/equipments', { plantId: '4' }, {}, `Bearer ${pop.token}`).execution))).toBe(401);
  });

  it('limits maintenance reads to the device equipment or its plant', async () => {
    const pop = setup('POP');
    for (const key of ['GET /maintenance/breakdowns', 'GET /maintenance/downtimes',
      'GET /maintenance/downtimes/summary', 'GET /maintenance/inspections']) {
      expect(await pop.guard.canActivate(context(key, { equipmentId: '5' }, {}, `Bearer ${pop.token}`).execution)).toBe(true);
    }
    // 비가동 기록은 자기 설비만 · 작업 전 점검 게이트(고장·점검)는 옆 설비로 시작하므로 같은 공장 가동 설비까지(장부 P-123).
    for (const key of ['GET /maintenance/downtimes', 'GET /maintenance/downtimes/summary']) {
      expect(await statusOf(pop.guard.canActivate(context(key, { equipmentId: '6' }, {}, `Bearer ${pop.token}`).execution))).toBe(401);
    }
    for (const key of ['GET /maintenance/breakdowns', 'GET /maintenance/inspections']) {
      expect(await pop.guard.canActivate(context(key, { equipmentId: '6' }, {}, `Bearer ${pop.token}`).execution)).toBe(true);
      (pop.prisma.equipment.findFirst as jest.Mock).mockResolvedValueOnce(null);
      expect(await statusOf(pop.guard.canActivate(context(key, { equipmentId: '6' }, {}, `Bearer ${pop.token}`).execution))).toBe(401);
    }
    const mobile = setup('MOBILE');
    for (const key of ['GET /maintenance/breakdowns', 'GET /maintenance/inspections']) {
      expect(await mobile.guard.canActivate(context(key, { equipmentId: '6' }, {}, `Bearer ${mobile.token}`).execution)).toBe(true);
    }
    expect(await statusOf(mobile.guard.canActivate(context('GET /maintenance/downtimes', { equipmentId: '5' }, {}, `Bearer ${mobile.token}`).execution))).toBe(401);
    expect(mobile.prisma.equipment.findFirst).toHaveBeenCalledWith({
      where: { equipment_id: 6n, plant_id: 3n }, select: { equipment_id: true },
    });
  });

  it('requires same-plant LOTs for detail, holds, and serial-number list', async () => {
    const pop = setup('POP');
    expect(await pop.guard.canActivate(context('GET /trace/lots/{lotId}', {}, { lotId: '43' }, `Bearer ${pop.token}`).execution)).toBe(true);
    expect(await pop.guard.canActivate(context('GET /trace/serial-numbers', { lotId: '43' }, {}, `Bearer ${pop.token}`).execution)).toBe(true);
    const mobile = setup('MOBILE');
    expect(await mobile.guard.canActivate(context('GET /trace/lots/{lotId}/holds', {}, { lotId: '43' }, `Bearer ${mobile.token}`).execution)).toBe(true);
    expect(mobile.prisma.lot.findFirst).toHaveBeenCalledWith({
      where: { lot_id: 43n, plant_id: 3n }, select: { lot_id: true },
    });
    (mobile.prisma.lot.findFirst as jest.Mock).mockResolvedValue(null);
    expect(await statusOf(mobile.guard.canActivate(context('GET /trace/lots/{lotId}', {}, { lotId: '43' }, `Bearer ${mobile.token}`).execution))).toBe(401);
    expect(await statusOf(pop.guard.canActivate(context('GET /trace/lots/{lotId}/holds', {}, { lotId: '43' }, `Bearer ${pop.token}`).execution))).toBe(401);
  });
});
