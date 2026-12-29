import { ContractException } from '../../common/errors';
import { MaterialIssueRepicker } from '../../core/material-issue/repick';
import { NumberingService } from '../../core/numbering';
import { PrismaService } from '../../prisma/prisma.service';
import { DefectRecordActor, DefectRecordCreate, DefectRecordWriteService } from './defect-record-write.service';
import type { UnusedHolder } from './material-defect-holder';

jest.mock('../../common/master', () => ({
  ...jest.requireActual('../../common/master'),
  assertCodeValues: async () => undefined,
}));

// 가진 W/O 찾기는 e2e(`pre-input-material-defect`)가 본다 — 여기서는 답만 바꾼다.
let holder: UnusedHolder | null = null;
jest.mock('./material-defect-holder', () => ({ unusedHolderOf: async () => holder }));
beforeEach(() => { holder = null; });

type Row = Record<string, unknown>;

/** omf-all-around#106 — 불량 기록 등록(장부 P-42). */
function harness(options: {
  iqcProcess?: boolean;
  result?: { lot_id: bigint | null; work_order_id: bigint | null } | null;
  consumption?: Row | null;
  finalized?: boolean;
  defectCode?: { is_active: boolean; parent_defect_code_id: bigint | null };
  requestPlantId?: bigint;
} = {}) {
  const created: Row[] = [];
  const prisma = {
    inspection_result: {
      findUnique: async () =>
        options.result === null
          ? null
          : { inspection_request_id: 30n, inspection_request: options.result ?? { lot_id: 20n, work_order_id: null } },
    },
    process: {
      // 공정은 공장마다 있다 — 의뢰 공장(1053)의 IQC·OQC 만 찾는다.
      findUnique: async ({ where }: { where: { process_id?: bigint; plant_id_process_code?: { plant_id: bigint; process_code: string } } }) => {
        const key = where.plant_id_process_code;
        if (key === undefined) return { process_id: where.process_id };
        if (key.plant_id !== 1053n) return null;
        if (key.process_code === 'IQC') return options.iqcProcess === false ? null : { process_id: 70n, is_active: true };
        return key.process_code === 'OQC' ? { process_id: 71n, is_active: true } : null;
      },
    },
    defect_code: { findUnique: async () => options.defectCode ?? { is_active: true, parent_defect_code_id: 3n } },
    uom: { findUnique: async () => ({ uom_id: 1n }) },
    lot: { findUnique: async () => ({ lot_id: 20n }) },
    worker: { findFirst: async () => ({ worker_id: 8n }) },
    material_consumption: {
      findFirst: async () =>
        options.consumption === undefined
          ? { material_consumption_id: 61n, work_order_id: 41n, actual_use_process_id: 33n, created_at: new Date('2026-10-16T00:00:00Z'), work_order: { routing_operation: { process_id: 34n } } }
          : options.consumption,
    },
    defect_record: {
      create: async ({ data }: { data: Row }) => {
        created.push(data);
        return {
          ...data,
          defect_record_id: 1n,
          detected_at: data.detected_at,
          occurred_at: data.occurred_at,
          defect_qty: data.defect_qty,
          lot: null,
          process_defect_record_occurrence_process_idToprocess: { process_name: '사출' },
          process_defect_record_detection_process_idToprocess: { process_name: '사출' },
        };
      },
    },
    work_order_close_adjustment: { count: async () => 0 },
    production_result: { findUnique: async () => ({ work_order_id: 41n }) },
    // 최종 마감 판정(피처 017) — W/O 를 FOR SHARE 로 읽는다. 최종 마감 전이다.
    // 같은 질의 흉내가 의뢰 공장 읽기도 받는다.
    $queryRaw: async () => [{ finalized: options.finalized === true, plant_id: options.requestPlantId ?? 1053n }],
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(prisma),
  } as unknown as PrismaService;
  const writes = new DefectRecordWriteService(prisma, {} as NumberingService, {} as MaterialIssueRepicker);
  const service = {
    create: (input: DefectRecordCreate, actor: DefectRecordActor) => writes.create(input, actor, (work) => work(prisma)),
    prepareInspectionDefects: writes.prepareInspectionDefects.bind(writes),
    writeInspectionDefectsWithin: writes.writeInspectionDefectsWithin.bind(writes),
  };
  return { service, created };
}

const iqc = (extra: Partial<DefectRecordCreate> = {}): DefectRecordCreate => ({
  sourceCode: 'IQC',
  defectCodeId: 5,
  defectQty: 3,
  uomId: 1,
  detectedAt: '2026-10-16T02:00:00.000Z',
  inspectionResultId: 40,
  defectDescription: '외관 스크래치',
  ...extra,
});

const firstError = (error: unknown) => (error as ContractException).errors[0];

describe('DefectRecordWriteService', () => {
  it('IQC 는 공정을 생략하면 수입검사 공정으로 채우고, LOT 은 검사 의뢰의 것을 따른다', async () => {
    const { service, created } = harness();
    await service.create(iqc(), { appUserId: 9 });

    expect(created[0]).toMatchObject({
      source_type_code: 'IQC',
      occurrence_process_id: 70n,
      detection_process_id: 70n,
      inspection_result_id: 40n,
      lot_id: 20n,
      defect_description: '외관 스크래치',
      worker_id: 8n,
      created_by: 9n,
    });
  });

  it('수입검사 공정이 기준정보에 없으면 400 STATE_LOCKED 다', async () => {
    const { service } = harness({ iqcProcess: false });
    const error = await service.create(iqc(), { appUserId: 9 }).catch((e: unknown) => e);

    expect(firstError(error)).toMatchObject({ code: 'STATE_LOCKED' });
  });

  it('다른 공장의 IQC 공정은 쓰지 않는다 — 검사 의뢰 공장에 IQC 가 없으면 400 STATE_LOCKED 다', async () => {
    const { service, created } = harness({ requestPlantId: 1054n });
    const error = await service.create(iqc(), { appUserId: 9 }).catch((e: unknown) => e);

    expect(firstError(error)).toMatchObject({ code: 'STATE_LOCKED' });
    expect(created).toHaveLength(0);
  });

  it('IQC 가 아니면 공정이 필수다', async () => {
    const { service } = harness();
    const error = await service.create(iqc({ sourceCode: 'PQC' }), { appUserId: 9 }).catch((e: unknown) => e);

    expect(firstError(error)).toMatchObject({ field: 'occurrenceProcessId', code: 'REQUIRED' });
  });

  it('공정을 주면 그대로 쓴다(#108 PQC 자재 불량)', async () => {
    const { service, created } = harness();
    await service.create(iqc({ sourceCode: 'PQC', occurrenceProcessId: 11, detectionProcessId: 12 }), { appUserId: 9 });

    expect(created[0]).toMatchObject({ occurrence_process_id: 11n, detection_process_id: 12n });
  });

  it('검사 결과의 LOT 과 다른 LOT 을 실으면 400 이다', async () => {
    const { service } = harness();
    const error = await service.create(iqc({ lotId: 21 }), { appUserId: 9 }).catch((e: unknown) => e);

    expect(firstError(error)).toMatchObject({ field: 'lotId', code: 'INVALID' });
  });

  it('없는 검사 결과는 400 이다', async () => {
    const { service } = harness({ result: null });
    const error = await service.create(iqc(), { appUserId: 9 }).catch((e: unknown) => e);

    expect(firstError(error)).toMatchObject({ field: 'inspectionResultId', code: 'INVALID' });
  });

  it('검사 결과도 생산 실적도 없으면 500 이 아니라 400 REQUIRED 다(ck_defect_source)', async () => {
    const { service, created } = harness();
    const error = await service.create(iqc({ inspectionResultId: null }), { appUserId: 9 }).catch((caught: unknown) => caught);
    expect(firstError(error)).toMatchObject({ field: 'inspectionResultId', code: 'REQUIRED' });
    expect(created).toHaveLength(0);
  });

  it('수량이 0 이하면 400 RANGE 다', async () => {
    const { service } = harness();
    const error = await service.create(iqc({ defectQty: 0 }), { appUserId: 9 }).catch((e: unknown) => e);

    expect(firstError(error)).toMatchObject({ field: 'defectQty', code: 'RANGE' });
  });

  /* 오프라인 확정 본문의 사유(P-42) — 트랜잭션 밖 검증과 안의 쓰기가 갈린다. */
  it('검사 결과 본문의 사유를 수입검사 공정으로 준비하고, 0 이하 수량은 400 이다', async () => {
    const { service } = harness();

    await expect(service.prepareInspectionDefects([{ defectCodeId: 5, defectQty: 2 }], 1, 30n)).resolves.toMatchObject({
      processId: 70n,
      uomId: 1,
    });
    const error = await service.prepareInspectionDefects([{ defectCodeId: 5, defectQty: 0 }], 1, 30n).catch((e: unknown) => e);
    expect(firstError(error)).toMatchObject({ field: 'defects[0].defectQty', code: 'RANGE' });
  });

  it('출하검사(OQC) 사유는 출하검사 공정과 OQC 원천으로 준비한다 — 원천을 안 주면 수입검사다', async () => {
    const { service } = harness();

    await expect(service.prepareInspectionDefects([{ defectCodeId: 5, defectQty: 2 }], 1, 30n, 'OQC')).resolves.toMatchObject({
      processId: 71n,
      sourceCode: 'OQC',
    });
    await expect(service.prepareInspectionDefects([{ defectCodeId: 5, defectQty: 2 }], 1, 30n)).resolves.toMatchObject({
      processId: 70n,
      sourceCode: 'IQC',
    });
  });

  it('검사 결과 본문의 사유에 대분류·사용 중지 코드를 실으면 400 defects[i].defectCodeId 다', async () => {
    for (const defectCode of [{ is_active: true, parent_defect_code_id: null }, { is_active: false, parent_defect_code_id: 3n }]) {
      const { service } = harness({ defectCode });
      const error = await service.prepareInspectionDefects([{ defectCodeId: 5, defectQty: 1 }], 1, 30n).catch((e: unknown) => e);
      expect(firstError(error)).toMatchObject({ field: 'defects[0].defectCodeId', code: 'INVALID' });
    }
  });

  it('사유를 검사 결과·LOT 에 붙여 같은 트랜잭션에서 쓴다', async () => {
    const { service } = harness();
    const rows: Record<string, unknown>[] = [];
    const tx = { defect_record: { create: async ({ data }: { data: Record<string, unknown> }) => rows.push(data) } };

    await service.writeInspectionDefectsWithin(
      tx as never,
      { rows: [{ defectCodeId: 5, defectQty: 2, defectDescription: '찍힘' }], processId: 70n, uomId: 1, sourceCode: 'IQC' },
      { inspectionResultId: 40n, lotId: 20n, workOrderId: null, detectedAt: new Date('2026-10-16T02:00:00Z') },
      { workerId: 8n },
    );

    expect(rows[0]).toMatchObject({
      source_type_code: 'IQC',
      inspection_result_id: 40n,
      lot_id: 20n,
      occurrence_process_id: 70n,
      detection_process_id: 70n,
      defect_description: '찍힘',
      worker_id: 8n,
      created_by: null,
    });
  });
});

/** omf-all-around#108 — 투입 뒤 자재 불량(장부 P-52). */
describe('자재 불량(MATERIAL)', () => {
  const material = (extra: Partial<DefectRecordCreate> = {}): DefectRecordCreate => ({
    sourceCode: 'MATERIAL',
    defectCodeId: 5,
    defectQty: 3,
    uomId: 1,
    detectedAt: '2026-10-16T01:00:00Z',
    lotId: 20,
    ...extra,
  });

  it('US3-2·FR-012 그 W/O 가 최종 마감됐으면 400 STATE_LOCKED 「…불량을 등록할 수 없습니다」, 저장하지 않는다', async () => {
    const { service, created } = harness({ finalized: true });
    const error = await service.create(material(), { appUserId: 9 }).catch((e: unknown) => e);
    expect(firstError(error)).toEqual({
      scope: 'field', field: 'workOrderId', code: 'STATE_LOCKED', message: '자재 사용이 확정된 W/O라 불량을 등록할 수 없습니다',
    });
    expect(created).toEqual([]);
  });

  it('투입 기록에서 작업지시와 투입 공정을 채운다', async () => {
    const { service, created } = harness();
    await service.create(material(), { appUserId: 9 });
    expect(created[0]).toMatchObject({
      source_type_code: 'MATERIAL', lot_id: 20n, work_order_id: 41n,
      occurrence_process_id: 33n, detection_process_id: 33n,
      source_document_id: 61n, // ck_defect_source — 투입 기록이 원천 문서다
    });
  });

  it('투입 공정이 비면 그 작업지시의 라우팅 공정이다', async () => {
    const { service, created } = harness({
      consumption: { work_order_id: 41n, actual_use_process_id: null, work_order: { routing_operation: { process_id: 34n } } },
    });
    await service.create(material(), { appUserId: 9 });
    expect(created[0]).toMatchObject({ occurrence_process_id: 34n, detection_process_id: 34n });
  });

  it('LOT 이 없거나 투입 기록이 없으면 400 이다', async () => {
    const { service } = harness({ consumption: null });
    await expect(service.create(material({ lotId: null }), { appUserId: 9 })).rejects.toBeInstanceOf(ContractException);
    await expect(service.create(material(), { appUserId: 9 })).rejects.toBeInstanceOf(ContractException);
  });

  it('마지막 투입보다 늦게 받아 투입하지 않은 W/O 가 있으면 그 W/O 의 투입 전 불량이다 — 먼저 받은 것이면 투입한 W/O 다 (#540)', async () => {
    const { service, created } = harness();
    holder = { workOrderId: 42n, processId: 35n, uomId: 1n, since: new Date('2026-10-16T00:30:00Z') };
    await service.create(material(), { appUserId: 9 });
    expect(created[0]).toMatchObject({ work_order_id: 42n, occurrence_process_id: 35n, source_document_id: -42n });
    holder = { ...holder, since: new Date('2026-10-15T23:00:00Z') };
    await service.create(material(), { appUserId: 9 });
    expect(created[1]).toMatchObject({ work_order_id: 41n, source_document_id: 61n });
  });

  it('투입 전 불량은 LOT 단위로만 받는다 (#540)', async () => {
    const { service, created } = harness({ consumption: null });
    holder = { workOrderId: 42n, processId: 35n, uomId: 2n, since: new Date() };
    expect(firstError(await service.create(material(), { appUserId: 9 }).catch((e: unknown) => e))).toMatchObject({ field: 'uomId' });
    expect(created).toEqual([]);
  });

  it('단말 작업자가 주체면 계정 없이 그 작업자로 남긴다', async () => {
    const { service, created } = harness();
    await service.create(material(), { workerId: 77n });
    expect(created[0]).toMatchObject({ worker_id: 77n, created_by: null });
  });
});
