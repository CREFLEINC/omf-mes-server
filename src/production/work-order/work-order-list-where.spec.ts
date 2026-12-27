import { ContractException } from '../../common/errors';
import { Prisma } from '@prisma/client';
import { RELEASABLE_ELIGIBLE_WHERE, achievementOrderedIds, achievementSortDirection,
  assertJudgmentScope, buildOrderBy, buildWorkOrderWhere } from './work-order-list-where';

describe('work-order-list-where', () => {
  describe('buildWorkOrderWhere', () => {
    it('where — includeUnplannedEquipment 면 그 설비 또는 설비 미지정 W/O 다', () => {
      expect(buildWorkOrderWhere({ plannedEquipmentId: 5, includeUnplannedEquipment: true })).toEqual({
        AND: [{ OR: [{ planned_equipment_id: 5 }, { work_order_resource_assignment: { some: { resource_type_code: 'EQUIPMENT', equipment_id: 5n } } }, { planned_equipment_id: null }] }],
      });
      expect(buildWorkOrderWhere({ plannedEquipmentId: 5, includeUnplannedEquipment: false })).toEqual({ AND: [{ OR: [{ planned_equipment_id: 5 }, { work_order_resource_assignment: { some: { resource_type_code: 'EQUIPMENT', equipment_id: 5n } } }] }] });
      // 설비 축이 없으면 스위치는 뜻이 없다.
      expect(buildWorkOrderWhere({ includeUnplannedEquipment: true })).toEqual({});
    });

    it('where — 설비가 생산라인에 속하면 설비 미정 W/O 는 그 라인 W/O 만이다(사용자 2026-12-16)', () => {
      expect(buildWorkOrderWhere({ plannedEquipmentId: 5, includeUnplannedEquipment: true }, [], [], 9n)).toEqual({
        AND: [{ OR: [{ planned_equipment_id: 5 }, { work_order_resource_assignment: { some: { resource_type_code: 'EQUIPMENT', equipment_id: 5n } } }, { planned_equipment_id: null, production_line_id: 9n }] }],
      });
    });

    it('where — plannedMoldId 는 계획 금형 또는 MOLD 추가 배정이다(사용자 2026-12-02)', () => {
      expect(buildWorkOrderWhere({ plannedMoldId: 7 })).toEqual({
        AND: [{ OR: [{ planned_mold_id: 7 }, { work_order_resource_assignment: { some: { resource_type_code: 'MOLD', mold_id: 7n } } }] }],
      });
    });

    it('where — itemQ 는 품목 코드·이름 부분 일치이고, 공백뿐이면 걸지 않는다(#1232)', () => {
      const contains = { contains: 'ab-1', mode: 'insensitive' };
      expect(buildWorkOrderWhere({ itemQ: ' ab-1 ' })).toEqual({
        AND: [{ item: { OR: [{ item_code: contains }, { item_name: contains }] } }],
      });
      expect(buildWorkOrderWhere({ itemQ: '  ' })).toEqual({});
    });

    it('where — BOM 하위 품목은 itemQ 품목 조건에 OR 로 더하고, itemQ 가 없으면 걸지 않는다(#1252)', () => {
      const contains = { contains: 'ab', mode: 'insensitive' };
      expect(buildWorkOrderWhere({ itemQ: 'ab' }, [7n, 8n])).toEqual({
        AND: [{ OR: [{ item: { OR: [{ item_code: contains }, { item_name: contains }] } }, { item_id: { in: [7n, 8n] } }] }],
      });
      expect(buildWorkOrderWhere({}, [7n])).toEqual({});
    });

    it('where — excludeWorkOrderTypeCode 는 그 유형을 빼고, workOrderTypeCode 와 함께 걸린다(omf-all-around#330)', () => {
      expect(buildWorkOrderWhere({ excludeWorkOrderTypeCode: 'EMERGENCY' })).toEqual({ AND: [{ work_order_type_code: { not: 'EMERGENCY' } }] });
      expect(buildWorkOrderWhere({ open: true, excludeWorkOrderTypeCode: 'EMERGENCY' }).AND).toContainEqual({ work_order_type_code: { not: 'EMERGENCY' } });
      // 같은 칸을 두 축이 함께 걸어도 서로 덮어쓰지 않는다 — AND 의 따로 된 조건이다.
      expect(buildWorkOrderWhere({ workOrderTypeCode: 'NORMAL', excludeWorkOrderTypeCode: 'EMERGENCY' })).toEqual({
        AND: [{ work_order_type_code: 'NORMAL' }, { work_order_type_code: { not: 'EMERGENCY' } }],
      });
      // 미지정은 유형 축을 걸지 않는다.
      expect(buildWorkOrderWhere({})).toEqual({});
    });

    it('US4-5·FR-010 where — finalized 는 최종 마감 줄의 있음·없음이다(statusCode=CLOSED 와 함께 「최종 마감 전」)', () => {
      expect(buildWorkOrderWhere({ statusCode: 'CLOSED', finalized: false })).toEqual({
        AND: [{ status_code: 'CLOSED' }, { work_order_final_close: { is: null } }],
      });
      expect(buildWorkOrderWhere({ finalized: true })).toEqual({ AND: [{ work_order_final_close: { isNot: null } }] });
    });

    // 작업 이력(P-02-17 · 사용자 결정 2026-12-09) — 끝난 W/O 는 쌓이기만 해서 기간 없이는 내지 않는다.
    it('작업 이력 — 기간이 빠졌거나 거꾸로거나 92일을 넘으면 400 이고, 꼭 92일은 받는다', () => {
      const history = (closedFrom?: string, closedTo?: string) => () => buildWorkOrderWhere({ workHistory: true, closedFrom, closedTo });
      expect(history('2026-09-01T00:00:00Z', '2026-12-02T00:00:00Z')).not.toThrow();
      expect(history('2026-09-01T00:00:00Z', '2026-12-02T00:00:00.001Z')).toThrow(ContractException);
      expect(history('2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')).toThrow(ContractException);
      expect(history('2026-12-02T00:00:00Z', '2026-12-01T00:00:00Z')).toThrow(ContractException);
      expect(history(undefined, '2026-12-02T00:00:00Z')).toThrow(ContractException);
      expect(history('2026-12-01T00:00:00Z', undefined)).toThrow(ContractException);
    });

    it('작업 이력 — 정렬이 정해져 있어 sort 를 함께 못 쓰고, 이력이 아닌 목록에는 마감 기간을 못 건다', () => {
      const period = { closedFrom: '2026-12-01T00:00:00Z', closedTo: '2026-12-02T00:00:00Z' };
      expect(() => buildWorkOrderWhere({ workHistory: true, ...period, sort: 'workOrderNo' })).toThrow(ContractException);
      expect(() => buildWorkOrderWhere({ ...period })).toThrow(ContractException);
      expect(() => buildWorkOrderWhere({ open: true, closedTo: period.closedTo })).toThrow(ContractException);
    });

    it('where — statusCode 는 쉼표로 여러 값을 받고, 값 하나면 그대로 일치다', () => {
      expect(buildWorkOrderWhere({ statusCode: 'IN_PROGRESS, COMPLETED' })).toEqual({ AND: [{ status_code: { in: ['IN_PROGRESS', 'COMPLETED'] } }] });
      expect(buildWorkOrderWhere({ statusCode: 'IN_PROGRESS' })).toEqual({ AND: [{ status_code: 'IN_PROGRESS' }] });
    });

    it('where — statusCode 가 비면(쉼표뿐 포함) 400 이다', () => {
      expect(() => buildWorkOrderWhere({ statusCode: '' })).toThrow(ContractException);
      expect(() => buildWorkOrderWhere({ statusCode: ' , ' })).toThrow(ContractException);
    });

    it('판정 필터 — 끝나지 않은 상태만 골랐거나 계획 시작 기간이 92일 이하면 받고, 아니면 400', () => {
      expect(() => assertJudgmentScope({ completionJudgmentCode: 'UNDER', statusCode: 'IN_PROGRESS,SUSPENDED' })).not.toThrow();
      expect(() => assertJudgmentScope({
        completionJudgmentCode: 'UNDER', statusCode: 'CLOSED',
        plannedStartFrom: '2026-10-01T00:00:00Z', plannedStartTo: '2026-11-01T00:00:00Z',
      })).not.toThrow();
      expect(() => assertJudgmentScope({ completionJudgmentCode: 'UNDER' })).toThrow(ContractException);
      expect(() => assertJudgmentScope({ completionJudgmentCode: 'UNDER', statusCode: 'IN_PROGRESS,CLOSED' })).toThrow(ContractException);
      expect(() => assertJudgmentScope({ statusCode: 'CLOSED' })).not.toThrow();
    });

    it('where — released=false 는 released_at IS NULL 이고 미지정과 다르다', () => {
      expect(buildWorkOrderWhere({ released: false })).toEqual({ AND: [{ released_at: null }] });
      // 미지정은 그 축을 아예 안 건다 — false 와 같은 뜻이 아니다.
      expect(buildWorkOrderWhere({})).toEqual({});
    });

    it('where — open 은 배포·완료·마감 시각과 취소 «상태»를 함께 본다', () => {
      expect(buildWorkOrderWhere({ open: true })).toEqual({
        AND: [
          {
            released_at: { not: null },
            completed_at: null,
            closed_at: null,
            NOT: { status_code: 'CANCELLED' },
          },
        ],
      });
      // false 는 그 조건 전체의 부정이다(취소 상태 하나만 보는 게 아니다).
      expect(buildWorkOrderWhere({ open: false })).toEqual({
        AND: [
          {
            NOT: {
              released_at: { not: null },
              completed_at: null,
              closed_at: null,
              NOT: { status_code: 'CANCELLED' },
            },
          },
        ],
      });
    });

    it('where — releasable 은 긴급 유형을 뺀다', () => {
      // releasable 자신은 where 밖(서비스가 후보를 좁힌다) — 유형 제외는 상수에 실린다.
      expect(RELEASABLE_ELIGIBLE_WHERE).toMatchObject({ work_order_type_code: { not: 'EMERGENCY' } });
    });

    it('where — held 는 SUSPENDED 로 근사한다(설계 미정 — 문의 035)', () => {
      expect(buildWorkOrderWhere({ held: true })).toEqual({ AND: [{ status_code: 'SUSPENDED' }] });
      expect(buildWorkOrderWhere({ held: false })).toEqual({ AND: [{ status_code: { not: 'SUSPENDED' } }] });
    });

    it('where — processId 는 routing_operation 조인으로 푼다', () => {
      expect(buildWorkOrderWhere({ processId: 77 })).toEqual({
        AND: [{ routing_operation: { process_id: 77 } }],
      });
    });

    it('where — productionOrderId 는 계획을 경유한다', () => {
      expect(buildWorkOrderWhere({ productionOrderId: 55 })).toEqual({
        AND: [{ production_plan: { production_order_id: 55 } }],
      });
    });
  });

  describe('buildOrderBy', () => {
    it('Prisma 직접 정렬에 파생 달성률 키를 넘기면 400 이다', () => {
      expect(() => buildOrderBy('achievementRate,desc')).toThrow(ContractException);
      try {
        buildOrderBy('achievementRate,desc');
      } catch (error) {
        expect((error as ContractException).getStatus()).toBe(400);
        expect((error as ContractException).getResponse()).toMatchObject({ errors: [{ field: 'sort', code: 'INVALID' }] });
      }
    });

    it('정렬 — 프로토타입 체인 키는 400 이다', () => {
      expect(() => buildOrderBy('toString')).toThrow(ContractException);
      expect(() => buildOrderBy('constructor')).toThrow(ContractException);
    });

    it('정렬 — 동률은 PK 오름차순으로 닫는다', () => {
      expect(buildOrderBy(undefined)).toEqual([{ priority_no: 'asc' }, { work_order_id: 'asc' }]);
      expect(buildOrderBy('workOrderNo,desc')).toEqual([{ work_order_no: 'desc' }, { work_order_id: 'asc' }]);
    });
  });

  describe('achievementRate sort', () => {
    const period = { plannedStartFrom: '2026-09-01T00:00:00+09:00',
      plannedStartTo: '2026-10-01T00:00:00+09:00' };

    it('기간이 좁을 때만 허용하며 넓거나 미지정이면 400이다', () => {
      expect(achievementSortDirection({ ...period, sort: 'achievementRate,desc' })).toBe('desc');
      expect(achievementSortDirection({ ...period, sort: 'achievementRate' })).toBe('asc');
      expect(achievementSortDirection({ ...period, sort: 'priorityNo,asc' })).toBeNull();
      expect(() => achievementSortDirection({ sort: 'achievementRate,desc' })).toThrow(ContractException);
      expect(() => achievementSortDirection({ ...period,
        plannedStartTo: '2027-01-01T00:00:00+09:00', sort: 'achievementRate,desc' })).toThrow(ContractException);
    });

    it('필터된 전체 집합의 실적합/지시량으로 정렬하고 동률은 ID순이다', () => {
      const decimal = (value: number) => new Prisma.Decimal(value);
      const candidates = [
        { work_order_id: 3n, order_qty: decimal(100), work_order_result_total: { good_qty: decimal(50) } },
        { work_order_id: 1n, order_qty: decimal(10), work_order_result_total: { good_qty: decimal(5) } },
        { work_order_id: 2n, order_qty: decimal(20), work_order_result_total: null },
      ];
      expect(achievementOrderedIds(candidates, 'desc')).toEqual([1n, 3n, 2n]);
      expect(achievementOrderedIds(candidates, 'asc')).toEqual([2n, 1n, 3n]);
    });
  });
});
