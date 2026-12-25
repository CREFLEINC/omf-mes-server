import { Prisma } from '@prisma/client';

import { InspectionResultRow, inspectionResultView } from './inspection-result-view';

function resultRow(overrides: Partial<InspectionResultRow> = {}): InspectionResultRow {
  return {
    inspection_result_id: 1n,
    inspection_result_no: 'IRS-2026-0907-0001',
    inspection_request_id: 11n,
    inspection_round: 1,
    inspected_qty: new Prisma.Decimal(100),
    accepted_qty: new Prisma.Decimal(100),
    rejected_qty: new Prisma.Decimal(0),
    held_qty: new Prisma.Decimal(0),
    uom_id: 21n,
    overall_judgment_code: 'ACCEPTED',
    inspector_id: 31n,
    inspected_at: new Date('2026-09-07T01:00:00.000Z'),
    confirmed_at: new Date('2026-09-07T01:05:00.000Z'),
    terminal_id: null,
    status_code: 'CONFIRMED',
    previous_result_id: null,
    reinspection_reason_code: null,
    idempotency_key: 'idem-1',
    remarks: null,
    created_at: new Date('2026-09-07T00:00:00.000Z'),
    created_by: null,
    updated_at: new Date('2026-09-07T00:00:00.000Z'),
    updated_by: null,
    version_no: 1,
    confirm_cycle: null,
    worker: { worker_name: '검사원' },
    defect_record: [],
    lot_oqc_removal: null,
    inspection_request: {
      inspection_request_no: 'IR-2026-0907-0001',
      inspection_type_code: 'IQC',
      item_id: 41n,
      lot_id: 51n,
      lot: { lot_no: 'LOT-0001' },
      inbound_lot: null,
      work_order: null,
      inspection_plan_version: null,
      inspection_request_manual: null,
    },
    ...overrides,
  };
}

describe('InspectionResult 뷰', () => {
  it('값 없는 칸은 키를 생략한다(널을 안 보낸다) — [type,null] 파생 3칸도 같다', () => {
    const view = inspectionResultView(resultRow());

    for (const key of ['terminalId', 'previousResultId', 'reinspectionReasonCode', 'remarks']) {
      expect(Object.keys(view)).not.toContain(key);
    }
    // 확정 결과는 confirmedAt 이 찬다 — 값 있는 칸은 그대로 낸다는 것도 함께 본다.
    expect(view.confirmedAt).toBe('2026-09-07T01:05:00.000Z');
    // ⭐ #294 M-1 — [type,null] 파생인 processId·processName 도 값이 없으면(work_order·기준
    // 둘 다 없는 기본 픽스처) §5-7 기본대로 키를 생략한다(null 을 안 싣는다). `lotNo` 는
    // 기본 픽스처가 LOT 을 갖고 있어 별도 테스트로 갈랐다(바로 아래).
    for (const key of ['processId', 'processName']) {
      expect(Object.keys(view)).not.toContain(key);
    }
    expect(view).toMatchObject({ inspectionResultId: 1, statusCode: 'CONFIRMED', overallJudgmentCode: 'ACCEPTED' });
  });

  it('⭐ DRAFT + 판정 없음 — overallJudgmentCode 는 키를 생략한다(선례 054 와 같은 모양)', () => {
    const view = inspectionResultView(resultRow({ status_code: 'DRAFT', overall_judgment_code: null, confirmed_at: null }));

    // 계약 required 인데 물리는 M-e ⓒ로 nullable 이다 — 값을 지어내지 않고(F-6) 선례
    // (material-consumption-view.ts `terminalId`)처럼 키를 생략한다(문의 085).
    expect(view).not.toHaveProperty('overallJudgmentCode');
    expect(view.statusCode).toBe('DRAFT');
    expect(view).not.toHaveProperty('confirmedAt');
  });

  it('defects 는 그 결과의 불량 기록이다 — 없으면 빈 배열, 비어 있는 이름·내용은 키를 생략한다', () => {
    expect(inspectionResultView(resultRow()).defects).toEqual([]);

    const view = inspectionResultView(resultRow({
      defect_record: [{
        defect_record_id: 9n, defect_code_id: 5n, defect_qty: new Prisma.Decimal(3), defect_description: null,
        defect_code: { defect_code: 'INJ-01', defect_name: '가스', name_ko: null, name_vi: 'Gas' },
      }],
    }));

    expect(view.defects).toEqual([{ defectRecordId: 9, defectCodeId: 5, defectCode: 'INJ-01', defectName: '가스', nameVi: 'Gas', defectQty: 3 }]);
  });

  it('inspectorName 은 검사자(작업자) 조인에서 파생한다(omf-all-around#85 · P-76)', () => {
    expect(inspectionResultView(resultRow())).toMatchObject({ inspectorId: 31, inspectorName: '검사원' });
  });

  it('lotNo 는 의뢰의 LOT 조인에서 파생한다', () => {
    const withLot = inspectionResultView(resultRow());
    expect(withLot.lotNo).toBe('LOT-0001');

    const withoutLot = inspectionResultView(
      resultRow({ inspection_request: { ...resultRow().inspection_request, lot_id: null, lot: null } }),
    );
    expect(withoutLot).not.toHaveProperty('lotNo');
  });

  it('processId — ⓑ W/O 축을 ⓐ 기준 축보다 먼저 본다(§2-3)', () => {
    const withBoth = inspectionResultView(
      resultRow({
        inspection_request: {
          ...resultRow().inspection_request,
          work_order: { routing_operation: { process: { process_id: 71n, process_name: '사출' } } },
          inspection_plan_version: {
            inspection_plan: { process: { process_id: 72n, process_name: '검사기준공정' } },
          },
        },
      }),
    );
    expect(withBoth).toMatchObject({ processId: 71, processName: '사출' });
  });

  it('processId — ⓑ 가 비면 ⓐ 기준 축으로 떨어진다(PQC·OQC — work_order 가 없다)', () => {
    const withPlanOnly = inspectionResultView(
      resultRow({
        inspection_request: {
          ...resultRow().inspection_request,
          work_order: null,
          inspection_plan_version: { inspection_plan: { process: { process_id: 72n, process_name: '검사기준공정' } } },
        },
      }),
    );
    expect(withPlanOnly).toMatchObject({ processId: 72, processName: '검사기준공정' });
  });

  it('processId — 둘 다 없으면 키를 생략한다(가짜 값을 짓지 않는다)', () => {
    const neither = inspectionResultView(resultRow());
    expect(neither).not.toHaveProperty('processId');
    expect(neither).not.toHaveProperty('processName');
  });
});

describe('InspectionResult 뷰 — 확정 주기(피처 005 D-18)', () => {
  it('D18-1 입하 LOT IQC 결과는 confirmCycle 을 싣고, 옛 IQC·PQC·OQC 는 null 을 싣는다(키 생략이 아니다)', () => {
    expect(inspectionResultView(resultRow({ confirm_cycle: 3 })).confirmCycle).toBe(3);
    for (const type of ['IQC', 'PQC', 'OQC']) {
      const row = resultRow();
      const view = inspectionResultView({ ...row, inspection_request: { ...row.inspection_request, inspection_type_code: type } });
      expect(view).toHaveProperty('confirmCycle', null);
    }
  });
});
