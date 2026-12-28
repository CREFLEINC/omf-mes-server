import { Prisma } from '@prisma/client';

import { PlanToExpand, dependencyRows, workOrderRows } from './expand';

const plan = (overrides: Partial<PlanToExpand> = {}): PlanToExpand => ({
  productionPlanId: 7,
  statusCode: 'DRAFT',
  itemId: 11n,
  plannedQty: new Prisma.Decimal(40),
  uomId: 3n,
  operationIds: [101n, 102n, 103n],
  shiftId: null,
  window: { plannedStartAt: new Date('2026-11-20T00:00:00.000Z'), plannedEndAt: new Date('2026-11-21T00:00:00.000Z') },
  line: { productionLineId: null, defaultFgLocationId: null, defaultScrapLocationId: null },
  fg: { kind: 'NO_STORAGE_CODE' },
  staysInProcess: false,
  resources: new Map(),
  itemLine: null,
  equipmentLines: new Map(),
  dependencies: [],
  ...overrides,
});

const dependency = (predecessor: bigint, successor: bigint, dependencyTypeCode = 'FINISH_TO_START') => ({
  predecessor_operation_id: predecessor,
  successor_operation_id: successor,
  dependency_type_code: dependencyTypeCode,
});

describe('expand — 계획 확정 전개 조립(순수)', () => {
  it('① 공정 N 이면 W/O 가 N 벌이고 칸이 §3-3 표대로 채워진다', () => {
    const rows = workOrderRows(plan(), ['WO-A', 'WO-B', 'WO-C'], 9);

    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({
      work_order_no: 'WO-B',
      production_plan_id: 7n,
      routing_operation_id: 102n,
      item_id: 11n,
      uom_id: 3n,
      work_order_type_code: 'NORMAL',
      priority_no: 100,
      status_code: 'PLANNED',
      created_by: 9,
      updated_by: 9,
      planned_start_at: new Date('2026-11-20T00:00:00.000Z'),
      planned_end_at: new Date('2026-11-21T00:00:00.000Z'),
    });
    expect(rows.map((row) => Number(row.order_qty))).toEqual([40, 40, 40]);
    // 교대 없는 계획(라인 없음)은 W/O 교대도 비운다 — 현장이 4M 에서 고른다. 계획에 교대가 있으면 그것을 싣는다(아래 · 사용자 2026-12-02).
    expect(rows[0].planned_shift_id).toBeNull();
    // 라인·기본 위치는 계획 라인에서 온다(여기선 비어 있다). 스냅샷은 칸 자체를 싣지 않는다 — `:release` 가 뜬다.
    expect(rows[0]).toMatchObject({ production_line_id: null, default_fg_location_id: null, default_scrap_location_id: null });
    for (const column of ['operation_settings_snapshot']) {
      expect(rows[0]).not.toHaveProperty(column);
    }
  });

  it('기본 매핑의 설비·금형을 싣고, 계획에 라인이 없으면 설비의 라인과 그 기본 위치를 쓴다', () => {
    const equipmentLine = { productionLineId: 22n, defaultFgLocationId: 42n, defaultScrapLocationId: 43n };
    const rows = workOrderRows(
      plan({
        resources: new Map([[101n, { equipmentId: 51n, moldId: 61n, moldActiveCavity: 1, equipmentLineId: 22n }]]),
        equipmentLines: new Map([[22n, equipmentLine]]),
      }),
      ['WO-A', 'WO-B', 'WO-C'],
      9,
    );

    expect(rows[0]).toMatchObject({ planned_equipment_id: 51n, planned_mold_id: 61n, production_line_id: 22n, default_scrap_location_id: null });
    expect(rows[1]).toMatchObject({ planned_equipment_id: null, planned_mold_id: null, production_line_id: null });
  });

  it('계획 라인이 있으면 설비의 라인보다 계획 라인이 이긴다', () => {
    const line = { productionLineId: 21n, defaultFgLocationId: 32n, defaultScrapLocationId: null };
    const rows = workOrderRows(
      plan({ line, resources: new Map([[101n, { equipmentId: 51n, moldId: null, moldActiveCavity: null, equipmentLineId: 22n }]]) }),
      ['WO-A', 'WO-B', 'WO-C'],
      9,
    );

    expect(rows[0]).toMatchObject({ planned_equipment_id: 51n, production_line_id: 21n });
  });

  it('계획 라인이 있으면 라인과 기본 위치 셋을 전개분 전부에 싣는다', () => {
    const line = { productionLineId: 21n, defaultFgLocationId: 32n, defaultScrapLocationId: null };
    const rows = workOrderRows(plan({ line }), ['WO-A', 'WO-B', 'WO-C'], 9);

    for (const row of rows) {
      expect(row).toMatchObject({ production_line_id: 21n, default_fg_location_id: 32n, default_scrap_location_id: null });
    }
  });

  it('계획에 라인이 없으면 품목 기본 라인을 전개분 전부에 싣고, 설비의 라인보다 앞선다 — 계획 라인이 있으면 계획 라인이 이긴다', () => {
    const itemLine = { productionLineId: 23n, defaultFgLocationId: 44n, defaultScrapLocationId: null };
    const resources = new Map([[101n, { equipmentId: 51n, moldId: null, moldActiveCavity: null, equipmentLineId: 22n }]]);
    const equipmentLines = new Map([[22n, { productionLineId: 22n, defaultFgLocationId: 42n, defaultScrapLocationId: null }]]);

    const rows = workOrderRows(plan({ itemLine, resources, equipmentLines }), ['WO-A', 'WO-B', 'WO-C'], 9);
    expect(rows.map((row) => [row.production_line_id, row.default_fg_location_id])).toEqual([[23n, 44n], [23n, 44n], [23n, 44n]]);
    expect(rows[0].planned_equipment_id).toBe(51n);

    const line = { productionLineId: 21n, defaultFgLocationId: 32n, defaultScrapLocationId: null };
    expect(workOrderRows(plan({ line, itemLine }), ['WO-A', 'WO-B', 'WO-C'], 9).map((row) => row.production_line_id)).toEqual([21n, 21n, 21n]);
  });

  it('계획의 교대를 전개분 전부에 싣는다 — 공정마다 고른 교대(계획 제안 보충)가 있으면 그것이 먼저다(사용자 2026-12-02)', () => {
    expect(workOrderRows(plan(), ['WO-A', 'WO-B', 'WO-C'], 9).map((row) => row.planned_shift_id)).toEqual([null, null, null]);
    expect(workOrderRows(plan({ shiftId: 36n }), ['WO-A', 'WO-B', 'WO-C'], 9).map((row) => row.planned_shift_id)).toEqual([36n, 36n, 36n]);

    const window = { plannedStartAt: new Date('2026-11-20T12:00:00.000Z'), plannedEndAt: new Date('2026-11-21T00:00:00.000Z') };
    const supplement = (shiftId: bigint | null) => ({
      productionLineId: 5n, equipmentId: null, moldId: null, workerId: null, shiftId, defaultFgLocationId: 9n, defaultScrapLocationId: null, window,
    });
    // 101 은 야간(37)을 골랐고 102 는 고르지 않았다. 103 은 보충이 없다.
    const rows = workOrderRows(plan({ shiftId: 36n }), ['WO-A', 'WO-B', 'WO-C'], 9, new Map([[101n, supplement(37n)], [102n, supplement(null)]]));
    expect(rows.map((row) => row.planned_shift_id)).toEqual([37n, 36n, 36n]);
    // 계획에 교대가 없으면 고르지 않은 공정은 비어 있다.
    expect(workOrderRows(plan(), ['WO-A', 'WO-B', 'WO-C'], 9, new Map([[101n, supplement(37n)], [102n, supplement(null)]])).map((row) => row.planned_shift_id))
      .toEqual([37n, null, null]);
  });

  it('② 의존은 반환 순서가 아니라 공정 id map 으로 짝짓는다(R-7)', () => {
    // `createManyAndReturn` 이 뒤섞어 돌려줘도 결과가 같아야 한다 — 일부러 역순 map 이다.
    const workOrderIdOf = new Map([
      [103n, 900n],
      [102n, 901n],
      [101n, 902n],
    ]);

    const rows = dependencyRows(
      plan({ dependencies: [dependency(101n, 102n), dependency(102n, 103n, 'START_TO_START')] }),
      workOrderIdOf,
      9,
    );

    expect(rows).toEqual([
      {
        predecessor_work_order_id: 902n,
        successor_work_order_id: 901n,
        dependency_type_code: 'FINISH_TO_START',
        required_qty_rule_code: 'AVAILABLE_GOOD_QTY',
        created_by: 9,
      },
      {
        predecessor_work_order_id: 901n,
        successor_work_order_id: 900n,
        dependency_type_code: 'START_TO_START',
        required_qty_rule_code: 'AVAILABLE_GOOD_QTY',
        created_by: 9,
      },
    ]);
  });

  it('③ 의존이 0건이면 빈 배열이다 — 전개는 그대로 성공한다(§3-4)', () => {
    expect(dependencyRows(plan(), new Map(), 9)).toEqual([]);
  });

  it('⑥ ERP 입고 창고가 정해졌으면 모든 공정 W/O 의 완제품 위치가 그 위치다 — 라인 기본값은 덮어쓰이지 않는다', () => {
    const line = { productionLineId: 21n, defaultFgLocationId: 32n, defaultScrapLocationId: 33n };
    const fg = {
      kind: 'ERP_STORAGE_LOCATION' as const, erpCode: 'S510',
      warehouse: { id: 5n, code: 'S510', name: '완제품' }, location: { id: 55n, code: 'WH', name: '창고 전체', isActive: true, systemRoleCode: 'WAREHOUSE_WHOLE' },
    };
    const rows = workOrderRows(plan({ line, fg }), ['WO-A', 'WO-B', 'WO-C'], 9);

    for (const row of rows) expect(row).toMatchObject({ default_fg_location_id: 55n, default_scrap_location_id: null });
  });

  it('⑦ 입고 창고 연결이 실패한 오더는 라인 기본 완제품 위치로 대체하지 않는다', () => {
    const line = { productionLineId: 21n, defaultFgLocationId: 32n, defaultScrapLocationId: 33n };
    const rows = workOrderRows(plan({ line, fg: { kind: 'LINK_FAILED', erpCode: 'S510', reason: 'FG_WAREHOUSE_UNMAPPED' } }), ['WO-A', 'WO-B', 'WO-C'], 9);

    for (const row of rows) expect(row.default_fg_location_id).toBeNull();
  });
});
