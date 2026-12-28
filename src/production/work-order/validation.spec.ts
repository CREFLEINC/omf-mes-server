import {
  EquipmentFacts,
  MoldFacts,
  RivalWindow,
  ValidationFinding,
  checkCalibration,
  checkDoubleBooked,
  checkEquipment,
  checkMoldDoubleBooked,
  checkMoldLife,
  rivalWindows,
  rivalWindowsWhere,
  summarize,
} from './validation';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * 규칙 다섯의 판정만 본다 — DB 목 없이 순수 함수에 행을 넣는다. 적재(`validateWorkOrder`)는
 * e2e 가 덮는다.
 */

const TODAY = new Date(Date.UTC(2026, 8, 6));

function equipment(overrides: Partial<EquipmentFacts> = {}): EquipmentFacts {
  return {
    equipment_id: 1n,
    status_code: 'IN_SERVICE',
    is_active: true,
    calibration_required: false,
    calibration_due_date: null,
    ...overrides,
  };
}

function mold(overrides: Partial<MoldFacts> = {}): MoldFacts {
  return {
    mold_id: 1n,
    status_code: 'IN_SERVICE',
    is_active: true,
    guaranteed_shot_count: null,
    current_shot_count: 0n,
    ...overrides,
  };
}

const codes = (findings: ValidationFinding[]): string[] => findings.map((item) => item.code);

describe('4M 유효성 점검', () => {
  it('점검 — 설비 비가동은 BLOCK, 교정 만료는 WARN 이다', () => {
    const stopped = equipment({ equipment_id: 7n, status_code: 'DISPOSED' });
    const expired = equipment({
      equipment_id: 8n,
      calibration_required: true,
      calibration_due_date: new Date(Date.UTC(2026, 8, 5)),
    });
    const facts = new Map([
      [7n, stopped],
      [8n, expired],
    ]);

    const blocks = checkEquipment([7n, 8n], facts);
    const warns = checkCalibration([7n, 8n], facts, TODAY);

    expect(blocks).toEqual([
      { severity: 'BLOCK', field: 'plannedEquipmentId', code: 'EQUIPMENT_NOT_IN_SERVICE', message: expect.any(String) },
    ]);
    expect(warns).toEqual([
      { severity: 'WARN', field: 'plannedEquipmentId', code: 'EQUIPMENT_CALIBRATION_EXPIRED', message: expect.any(String) },
    ]);
    // 기한이 「오늘」이면 아직 지나지 않았다 — `@db.Date` 의 UTC 자정끼리 비교한다.
    expect(checkCalibration([8n], new Map([[8n, equipment({ equipment_id: 8n, calibration_required: true, calibration_due_date: TODAY })]]), TODAY)).toEqual([]);
    // 교정 대상이 아니면 기한이 비어 있어도 아무 말도 하지 않는다.
    expect(checkCalibration([7n], facts, TODAY)).toEqual([]);
  });

  it('점검 — `passed` 는 BLOCK 0 이면 참이고 WARN 은 안 본다', () => {
    const warns: ValidationFinding[] = [
      { severity: 'WARN', field: 'plannedMoldId', code: 'MOLD_LIFE_EXCEEDED', message: '금형 수명' },
      { severity: 'WARN', field: 'plannedEquipmentId', code: 'EQUIPMENT_CALIBRATION_EXPIRED', message: '교정' },
    ];

    expect(summarize({ passed: true, findings: warns })).toEqual({ passed: true, blockCount: 0, warnCount: 2 });
    expect(
      summarize({
        passed: false,
        findings: [...warns, { severity: 'BLOCK', field: 'plannedEquipmentId', code: 'EQUIPMENT_NOT_IN_SERVICE', message: '설비' }],
      }),
    ).toEqual({ passed: false, blockCount: 1, warnCount: 2 });
  });

  it('점검 — 두 배정 축(단일 칸·배정 표)을 합집합으로 본다', () => {
    // 단일 칸의 금형 3 + 배정 표의 금형 4·3 — 3 은 한 번만 센다.
    const ids = [3n, 4n];
    const facts = new Map([
      [3n, mold({ mold_id: 3n, guaranteed_shot_count: 100n, current_shot_count: 100n })],
      [4n, mold({ mold_id: 4n, status_code: 'DISPOSED' })],
    ]);

    expect(codes(checkMoldLife(ids, facts))).toEqual(['MOLD_LIFE_EXCEEDED']);
    // 배정 표에서 온 자원도 `field` 는 단일 칸 이름 그대로다 — 계약 `field` 는 요청 칸 이름이다.
    expect(checkMoldLife(ids, facts)[0].field).toBe('plannedMoldId');
    // 마스터에 없는 id 도 BLOCK 이다(FK 상 없을 수 없지만 조용히 통과시키지 않는다).
    expect(codes(checkEquipment([9n], new Map()))).toEqual(['EQUIPMENT_NOT_IN_SERVICE']);
  });

  it('점검 — `planned_end_at` 이 없으면 중복 배정을 판정하지 않는다', () => {
    const rival: RivalWindow = {
      planned_equipment_id: 5n,
      production_line_id: 2n,
      planned_start_at: new Date('2026-09-06T00:00:00.000Z'),
      planned_end_at: new Date('2026-09-06T12:00:00.000Z'),
    };
    const self = { production_line_id: 1n, planned_start_at: new Date('2026-09-06T06:00:00.000Z'), planned_end_at: new Date('2026-09-06T18:00:00.000Z') };

    expect(codes(checkDoubleBooked([5n], self, [rival]))).toEqual(['EQUIPMENT_DOUBLE_BOOKED']);
    // 자기 W/O 의 끝이 없으면 판정하지 않는다.
    expect(checkDoubleBooked([5n], { ...self, planned_end_at: null }, [rival])).toEqual([]);
    // 상대의 끝이 없어도 판정하지 않는다.
    expect(checkDoubleBooked([5n], self, [{ ...rival, planned_end_at: null }])).toEqual([]);
    // 반열림 구간 — 맞닿기만 하면 겹침이 아니다.
    expect(checkDoubleBooked([5n], { ...self, planned_start_at: rival.planned_end_at, planned_end_at: new Date('2026-09-06T18:00:00.000Z') }, [rival])).toEqual([]);
    // 같은 라인끼리는 이어서 만드는 계획이라 막지 않는다. 라인이 빈 W/O 는 둘 다 비어도 견준다.
    expect(checkDoubleBooked([5n], self, [{ ...rival, production_line_id: 1n }])).toEqual([]);
    expect(codes(checkDoubleBooked([5n], { ...self, production_line_id: null }, [{ ...rival, production_line_id: null }]))).toEqual(['EQUIPMENT_DOUBLE_BOOKED']);
  });

  it('점검 — 중복 배정 상대에서 취소·마감·완료 W/O 를 뺀다 (#219)', () => {
    const where = rivalWindowsWhere(7, [5n]);

    expect(where).toEqual({
      work_order_id: { not: 7n },
      OR: [{ planned_equipment_id: { in: [5n] } }, { work_order_resource_assignment: { some: { resource_type_code: 'EQUIPMENT', equipment_id: { in: [5n] } } } }],
      planned_start_at: { not: null },
      planned_end_at: { not: null },
      status_code: { notIn: ['CANCELLED', 'CLOSED', 'COMPLETED'] },
    });
    // 진행 중인 상태는 그대로 상대가 된다.
    const excluded = (where.status_code as { notIn: string[] }).notIn;
    for (const status of ['PLANNED', 'CONFIRMED', 'RELEASED', 'IN_PROGRESS', 'SUSPENDED']) {
      expect(excluded).not.toContain(status);
    }
  });

  it('점검·추천 — `rivalWindows` 는 상태 조건을 실어 조회하고, 설비가 없으면 조회하지 않는다 (#219)', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { work_order: { findMany } } as unknown as PrismaService;

    await rivalWindows(prisma, 7, [5n, 6n]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: rivalWindowsWhere(7, [5n, 6n]) }));

    findMany.mockClear();
    expect(rivalWindows(prisma, 7, [])).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('점검 — 금형 중복은 다른 라인끼리만 BLOCK 이고 라인이 빈 쪽은 다른 라인으로 본다(사용자 2026-12-02)', () => {
    const window = { planned_start_at: new Date('2026-12-02T00:00:00.000Z'), planned_end_at: new Date('2026-12-02T13:00:00.000Z') };
    const rival = { ...window, mold_id: 9n, production_line_id: 2n };
    const self = { ...window, production_line_id: 1n };

    expect(codes(checkMoldDoubleBooked([9n], self, [rival]))).toEqual(['MOLD_DOUBLE_BOOKED']);
    expect(checkMoldDoubleBooked([9n], self, [rival])[0].field).toBe('plannedMoldId');
    // 같은 라인은 막지 않는다 — 라인 단위 일괄 적용.
    expect(checkMoldDoubleBooked([9n], self, [{ ...rival, production_line_id: 1n }])).toEqual([]);
    // 한쪽만 라인이 비면 다른 라인, 둘 다 비면 같은 라인으로 본다.
    expect(codes(checkMoldDoubleBooked([9n], self, [{ ...rival, production_line_id: null }]))).toEqual(['MOLD_DOUBLE_BOOKED']);
    expect(checkMoldDoubleBooked([9n], { ...self, production_line_id: null }, [{ ...rival, production_line_id: null }])).toEqual([]);
    // 맞닿기만 하면 겹침이 아니다.
    expect(checkMoldDoubleBooked([9n], { ...self, planned_start_at: window.planned_end_at, planned_end_at: new Date('2026-12-03T00:00:00.000Z') }, [rival])).toEqual([]);
  });
});
