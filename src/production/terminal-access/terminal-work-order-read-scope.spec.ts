import type { Request } from 'express';

import { assertTerminalWorkOrderReadScope } from './terminal-work-order-read-scope';

const pop = { terminalId: 1n, terminalCode: 'POP-1', plantId: 3n, terminalTypeCode: 'POP', equipmentId: 5n };
const popWithoutEquipment = { ...pop, equipmentId: null };
const KEY = 'GET /production/work-orders';

function request(query: Record<string, unknown>): Request {
  return { query, params: {}, headers: {} } as unknown as Request;
}

/** 공장 3 의 설비는 5·6 이고, 7 은 다른 공장 설비다. */
const prisma = {
  equipment: {
    findFirst: ({ where }: { where: { equipment_id: bigint; plant_id: bigint } }) =>
      Promise.resolve(where.plant_id === 3n && [5n, 6n].includes(where.equipment_id) ? { equipment_id: where.equipment_id } : null),
    findUnique: () => Promise.resolve({ equipment_code: 'EQ-5', equipment_name: '사출기 5호기', name_vi: null }),
  },
};

const read = (terminal: typeof pop | typeof popWithoutEquipment, query: Record<string, unknown>) =>
  assertTerminalWorkOrderReadScope(prisma as never, request(query), KEY, terminal);

describe('POP MES W/O 목록 범위', () => {
  it('설비 없는 POP 도 열린 W/O 목록을 본다 — 설비를 걸지 않을 때', async () => {
    await expect(read(popWithoutEquipment, { open: 'true' })).resolves.toBeUndefined();
  });

  it('POP 은 단말 공장의 어느 설비든 걸 수 있다 — 옆 설비의 W/O 를 찾는다, 걸지 않아도 된다', async () => {
    await expect(read(pop, { open: 'true', plannedEquipmentId: '5', includeUnplannedEquipment: 'true' })).resolves.toBeUndefined();
    await expect(read(pop, { open: 'true', plannedEquipmentId: '6' })).resolves.toBeUndefined();
    await expect(read(popWithoutEquipment, { open: 'true', plannedEquipmentId: '6' })).resolves.toBeUndefined();
    await expect(read(pop, { open: 'true' })).resolves.toBeUndefined();
  });

  it('다른 공장 설비·없는 설비·형식이 틀린 id(중복 키·int64 초과 포함)는 같은 401 이다', async () => {
    // 공장에 없는 설비는 옛 설비 번호다 — 이 단말의 설비와 다시 시작을 알린다(사용자 2026-12-16).
    const stale = (id: string) => ({ status: 401, errors: [{ scope: 'screen', code: 'TERMINAL_EQUIPMENT_STALE',
      message: `없는 설비(#${id})로 조회했습니다. 이 단말의 설비는 사출기 5호기(EQ-5)입니다. POP 을 다시 시작하세요.` }] });
    await expect(read(pop, { open: 'true', plannedEquipmentId: '7' })).rejects.toMatchObject(stale('7'));
    await expect(read(pop, { open: 'true', plannedEquipmentId: '999' })).rejects.toMatchObject(stale('999'));
    await expect(read(popWithoutEquipment, { open: 'true', plannedEquipmentId: '999' })).rejects.toMatchObject({ errors: [{
      code: 'TERMINAL_EQUIPMENT_STALE', message: '없는 설비(#999)로 조회했습니다. POP 을 다시 시작하세요.' }] });
    await expect(read(pop, { open: 'true', plannedEquipmentId: 'x' })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, { open: 'true', plannedEquipmentId: ['5', '6'] })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, { open: 'true', plannedEquipmentId: '9223372036854775808' })).rejects.toMatchObject({ status: 401 });
  });

  it('열린 W/O 가 아니면 막는다', async () => {
    await expect(read(popWithoutEquipment, {})).rejects.toMatchObject({ status: 401 });
  });

  // POP 홈 「오늘 작업 현황」 완료 수(omf-all-around#291) — 최근 48시간 안에 갱신된 끝난(완료·마감) W/O 만 본다.
  it('끝난 W/O(완료·마감)는 최근 48시간 안의 updatedSince 와 함께일 때만 본다', async () => {
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    const old = new Date(Date.now() - 72 * 3_600_000).toISOString();
    await expect(read(pop, { statusCode: 'COMPLETED', updatedSince: recent })).resolves.toBeUndefined();
    await expect(read(pop, { statusCode: 'COMPLETED' })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, { statusCode: 'COMPLETED', updatedSince: old })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, { statusCode: 'COMPLETED', updatedSince: 'x' })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, { statusCode: 'CLOSED', updatedSince: recent })).resolves.toBeUndefined();
    await expect(read(pop, { statusCode: 'COMPLETED,CLOSED', updatedSince: recent })).resolves.toBeUndefined();
    await expect(read(pop, { statusCode: 'COMPLETED,RELEASED', updatedSince: recent })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, { statusCode: 'CLOSED', updatedSince: old })).rejects.toMatchObject({ status: 401 });
  });

  // 작업 이력(P-02-17 · 사용자 결정 2026-12-09) — 기간(92일 이하)·공정 매핑 범위는 목록 서비스가 건다.
  it('작업 이력(workHistory=true)은 open=true 없이 본다 — false·중복 키(배열)는 막는다', async () => {
    const period = { closedFrom: '2026-12-01T00:00:00Z', closedTo: '2026-12-08T00:00:00Z' };
    await expect(read(popWithoutEquipment, { workHistory: 'true', ...period })).resolves.toBeUndefined();
    await expect(read(pop, { workHistory: 'false', ...period })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, { workHistory: ['true', 'true'], ...period })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, period)).rejects.toMatchObject({ status: 401 });
  });

  it('미래 시각·중복 키(배열)로 온 끝난 W/O 조회는 막는다', async () => {
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const skewed = new Date(Date.now() + 60_000).toISOString();
    await expect(read(pop, { statusCode: 'COMPLETED', updatedSince: future })).rejects.toMatchObject({ status: 401 });
    // 단말 시계가 1분 빠른 것은 봐준다(5분 안).
    await expect(read(pop, { statusCode: 'COMPLETED', updatedSince: skewed })).resolves.toBeUndefined();
    await expect(read(pop, { statusCode: ['COMPLETED', 'CLOSED'], updatedSince: recent })).rejects.toMatchObject({ status: 401 });
    await expect(read(pop, { statusCode: 'COMPLETED', updatedSince: [recent, recent] })).rejects.toMatchObject({ status: 401 });
  });
});

describe('POP MES W/O 단건 범위 — 범위 밖 까닭이 W/O 상태뿐이면 저장 범위와 같은 문구', () => {
  const DETAIL = 'GET /production/work-orders/{workOrderId}';
  /** W/O 11 은 마감, 12 는 남의 공장(또는 이 단말 매핑 없음)이다 — 열린 W/O 조건으로는 둘 다 안 나온다. */
  const detailPrisma = {
    work_order: {
      // 배포된 적 있는 취소 W/O 는 없다 — 상세 읽기의 취소 확인이 0 이다.
      count: () => Promise.resolve(0),
      findFirst: ({ where }: { where: { work_order_id: bigint; released_at?: unknown } }) =>
        Promise.resolve(where.released_at !== undefined || where.work_order_id !== 11n ? null
          : { status_code: 'CLOSED', released_at: new Date(), completed_at: null, closed_at: new Date() }),
    },
  };
  const detail = (terminal: typeof pop, workOrderId: string) => assertTerminalWorkOrderReadScope(detailPrisma as never,
    { query: {}, params: { workOrderId } } as unknown as Request, DETAIL, terminal);
  const message = (text: string) => ({ status: 401, errors: [expect.objectContaining({ message: text })] });

  it('P-02-03 마감된 W/O 를 POP 이 읽으면 401 「이 W/O 는 마감됐습니다」 — 투입 화면을 새로 열 때 W/O 조회가 먼저 거절하는 자리', async () => {
    await expect(detail(pop, '11')).rejects.toMatchObject(message('이 W/O 는 마감됐습니다 — W/O 목록을 새로 고쳐 확인하세요.'));
  });

  it('남의 공장·매핑 없는 W/O 는 상태를 알리지 않는다 — 「범위 밖」 그대로', async () => {
    await expect(detail(pop, '12')).rejects.toMatchObject(message('단말 인증 범위 밖입니다.'));
  });
});

describe('POP 반납 처리(P-02-16) — 「반납 가능」 단말은 마감 ∧ 최종 마감 전 W/O 를 읽는다(피처 020 계약 §7)', () => {
  const DETAIL = 'GET /production/work-orders/{workOrderId}';
  /**
   * 단말 1 은 「반납 가능」(반납만 켬), 단말 2 는 아니다. W/O 21 은 마감·최종 마감 전, 22 는 최종 마감됨, 23 은 남의 공장 마감 W/O,
   * 24 는 이 단말 공정 매핑 밖의 진행 중 W/O 다.
   */
  const returner = { ...pop, terminalId: 1n };
  const plain = { ...pop, terminalId: 2n };
  const returnPrisma = {
    equipment: prisma.equipment,
    terminal_process: {
      findFirst: ({ where }: { where: { terminal_id: bigint; can_return_material?: boolean } }) =>
        Promise.resolve(where.can_return_material === true && where.terminal_id === 1n ? { terminal_process_id: 9n } : null),
    },
    work_order: {
      // 배포된 적 있는 취소 W/O 는 없다 — 상세 읽기의 취소 확인이 0 이다.
      count: () => Promise.resolve(0),
      findFirst: ({ where }: { where: { work_order_id: bigint; OR?: unknown;
        production_line: { plant_id: bigint }; closed_at?: unknown } }) => {
        // 반납 읽기 조건(진행 중 또는 CLOSED ∧ 최종 마감 전) — 21(마감)·24(진행 중)만 맞는다.
        if (where.OR !== undefined) {
          return Promise.resolve([21n, 24n].includes(where.work_order_id) && where.production_line.plant_id === 3n
            ? { work_order_id: where.work_order_id } : null);
        }
        // 열린 W/O 조건(`ownWorkOrder`)은 아무것도 안 맞고, 상태 까닭 조회는 21·22 를 마감으로 낸다.
        if (where.closed_at === null) return Promise.resolve(null);
        return Promise.resolve([21n, 22n].includes(where.work_order_id)
          ? { status_code: 'CLOSED', released_at: new Date(), completed_at: null, closed_at: new Date() } : null);
      },
    },
  };
  const list = (terminal: typeof pop, query: Record<string, unknown>) =>
    assertTerminalWorkOrderReadScope(returnPrisma as never, request(query), KEY, terminal);
  const detail = (terminal: typeof pop, workOrderId: string) => assertTerminalWorkOrderReadScope(returnPrisma as never,
    { query: {}, params: { workOrderId } } as unknown as Request, DETAIL, terminal);

  it('목록 statusCode=CLOSED&finalized=false&fieldReturn=true — 반납 가능 단말은 열고, 아닌 단말은 401 · fieldReturn 없으면 017 그대로 401', async () => {
    await expect(list(returner, { statusCode: 'CLOSED', finalized: 'false', fieldReturn: 'true', q: 'WO', page: '1', size: '20' })).resolves.toBeUndefined();
    await expect(list(plain, { statusCode: 'CLOSED', finalized: 'false', fieldReturn: 'true' })).rejects.toMatchObject({ status: 401 });
    await expect(list(returner, { statusCode: 'CLOSED', finalized: 'false' })).rejects.toMatchObject({ status: 401 });
    await expect(list(returner, { statusCode: 'CLOSED', finalized: 'false', fieldReturn: 'false' })).rejects.toMatchObject({ status: 401 });
  });

  it('반납 가능 단말이라도 최종 마감 전 조건이 아니면 예전 범위 그대로 — 최종 마감됨·조건 빠짐·다른 상태·중복 키는 401', async () => {
    await expect(list(returner, { statusCode: 'CLOSED', finalized: 'true', fieldReturn: 'true' })).rejects.toMatchObject({ status: 401 });
    await expect(list(returner, { statusCode: 'CLOSED' })).rejects.toMatchObject({ status: 401 });
    await expect(list(returner, { finalized: 'false' })).rejects.toMatchObject({ status: 401 });
    await expect(list(returner, { statusCode: 'COMPLETED,CLOSED', finalized: 'false' })).rejects.toMatchObject({ status: 401 });
    await expect(list(returner, { statusCode: ['CLOSED', 'CLOSED'], finalized: 'false' })).rejects.toMatchObject({ status: 401 });
  });

  it('단건 — 반납 가능 단말은 마감·최종 마감 전 W/O 를 읽는다', async () => {
    await expect(detail(returner, '21')).resolves.toBeUndefined();
  });

  it('단건 — 반납 권한 없는 단말은 여전히 「이 W/O 는 마감됐습니다」(017 P-02-03 거절)', async () => {
    await expect(detail(plain, '21')).rejects.toMatchObject({
      status: 401, errors: [expect.objectContaining({ message: '이 W/O 는 마감됐습니다 — W/O 목록을 새로 고쳐 확인하세요.' })] });
  });

  it('단건 — 최종 마감된 W/O 는 반납 가능 단말도 거절한다', async () => {
    await expect(detail(returner, '22')).rejects.toMatchObject({ status: 401 });
  });

  it('진행 중 — 반납만 켠 단말도 open 목록·공정 매핑 밖 진행 중 W/O 단건을 읽는다, 반납 권한 없는 단말은 그 단건 401', async () => {
    await expect(list(returner, { open: 'true', fieldReturn: 'true', q: 'WO', page: '1', size: '20' })).resolves.toBeUndefined();
    await expect(detail(returner, '24')).resolves.toBeUndefined();
    await expect(detail(plain, '24')).rejects.toMatchObject({ status: 401 });
  });

  it('단건 — 남의 공장 마감 W/O 는 「범위 밖」', async () => {
    await expect(detail(returner, '23')).rejects.toMatchObject({
      status: 401, errors: [expect.objectContaining({ message: '단말 인증 범위 밖입니다.' })] });
  });
});

describe('단말 LOT 목록 — 번호로 집는 묶음 조회', () => {
  const readLots = async (query: Record<string, unknown>) => {
    const request = { query, params: {} } as unknown as Request;
    await assertTerminalWorkOrderReadScope({} as never, request, 'GET /trace/lots', { terminalId: 1n, terminalCode: 'PDA-1', plantId: 3n, terminalTypeCode: 'MOBILE', equipmentId: null });
    return request.query;
  };

  it('⭐ 단말 공장이 언제나 걸리고, 다른 공장을 적거나 조건이 없으면 막는다', async () => {
    await expect(readLots({ lotIds: '7,8' })).resolves.toMatchObject({ lotIds: '7,8', plantId: 3 });
    await expect(readLots({ lotIds: '7', plantId: '4' })).rejects.toMatchObject({ status: 401 });
    await expect(readLots({})).rejects.toMatchObject({ status: 401 });
  });
});
