/**
 * 출하 OQC 결과의 불합격 사유(`defects`) — 저장·수정·조회 (e2e · 사용자 결정 2026-12-09).
 *
 * 불합격 판정일 때만 받고, 수량은 발견한 불량 개수라 합계를 불합격·검사 수량과 맞추지 않는다.
 * 기록은 원천 OQC · 출하검사 공정으로 남고, 결과 응답 `defects` 로 다시 읽힌다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { DefectRecordService } from '../src/quality/defect/defect-record.service';
import { MadeRequest, SS_PREFIX, ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';
import { ensureSystemProcess } from './support/system-process';

function resultValidator(): ValidateFunction {
  const contract = JSON.parse(readFileSync(join(__dirname, '../contracts/quality-03품질.json'), 'utf8')) as object;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(f, true);
  ajv.addSchema(contract, 'https://omf-mes.invalid/contract');
  return ajv.compile({ $ref: 'https://omf-mes.invalid/contract#/components/schemas/InspectionResult' });
}

// 이 스위트의 LOT 은 「OQC 합격 LOT 만 피킹」(omf-all-around#518) 전에 피킹된 것이다 — 그 뒤의 출하 OQC·교체·빼기·완료를 본다.
// 관문은 `lot-oqc-shipment` e2e 가 켜 둔 채 확인한다.
jest.mock('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate', () => ({
  ...jest.requireActual<object>('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate'),
  assertLotOqcBeforePick: () => Promise.resolve(),
}));

describe('출하 OQC 불합격 사유 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;
  let group = 0;
  let gas = 0;
  let oqcProcessId = 0n;
  let burr = 0;
  let retired = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
    // 출하검사 불량의 기본 공정은 의뢰 공장의 OQC 다(사용자 결정 2026-12-16).
    oqcProcessId = await ensureSystemProcess(prisma, f.ids.plant, 'OQC');
    // 불량 기록이 출하 완료 뒤에도 남아 코드를 지울 수 없다 — 바탕 마스터처럼 있으면 쓴다.
    const code = async (suffix: string, name: string, parentId: bigint | null, isActive = true): Promise<bigint> =>
      (await prisma.defect_code.upsert({
        where: { defect_code: `${SS_PREFIX}-OQCD-${suffix}` },
        update: {},
        create: { defect_code: `${SS_PREFIX}-OQCD-${suffix}`, defect_name: name, name_vi: `${name}-vi`, parent_defect_code_id: parentId, is_active: isActive },
      })).defect_code_id;
    const parent = await code('G', '사출', null);
    group = Number(parent);
    gas = Number(await code('01', '가스', parent));
    burr = Number(await code('02', '버', parent));
    retired = Number(await code('03', '옛 불량', parent, false));
  });

  afterAll(async () => {
    await app.close();
  });

  /** 지시서 하나에 LOT 을 수량대로 피킹한다 — 품목 A 는 OQC 대상이다. */
  async function picked(...quantities: number[]): Promise<{ made: MadeRequest; oqc: number; lotIds: number[] }> {
    const made = await f.request([{ allocated: quantities.reduce((sum, qty) => sum + qty, 0) }]);
    const lotIds: number[] = [];
    for (const qty of quantities) {
      const lot = await f.lot({ balances: [{ warehouse: 'wh1', qty }] });
      await f.pickLot(made, 0, { lotId: lot.lotId }).expect(200);
      lotIds.push(lot.lotId);
    }
    return { made, oqc: made.oqcRequestIds.A, lotIds };
  }

  const put = (resultId: number, version: number, body: object): request.Test =>
    f.asSession(f.http().put(`/api/quality/inspection-results/${resultId}`)
      .set('Idempotency-Key', randomUUID()).set('If-Match', `"${version}"`).send(body));

  const recordsOf = async (resultId: number) =>
    (await prisma.defect_record.findMany({ where: { inspection_result_id: BigInt(resultId) }, orderBy: { defect_record_id: 'asc' } }))
      .map((row) => ({ source: row.source_type_code, code: Number(row.defect_code_id), qty: Number(row.defect_qty), lot: row.lot_id === null ? null : Number(row.lot_id), text: row.defect_description }));

  it('⭐ 불합격 OQC 결과를 defects 와 함께 저장하면 OQC 원천 불량 기록이 남고 조회 defects 에 실린다 — 합계가 검사 수량과 달라도 받는다', async () => {
    const { oqc, lotIds } = await picked(40);

    // 검사 수량은 40(매칭 LOT 피킹 합)인데 발견한 불량은 3 + 2 개다.
    const saved = await f.oqcResult(oqc, {
      matchedLotIds: lotIds, overallJudgmentCode: 'REJECTED',
      defects: [{ defectCodeId: gas, defectQty: 3, defectDescription: '윗면' }, { defectCodeId: burr, defectQty: 2 }],
    }, 'session').expect(201);

    const validate = resultValidator();
    expect(validate(saved.body)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
    const expected = [
      { defectRecordId: expect.any(Number), defectCodeId: gas, defectCode: `${SS_PREFIX}-OQCD-01`, defectName: '가스', nameVi: '가스-vi', defectQty: 3, defectDescription: '윗면' },
      { defectRecordId: expect.any(Number), defectCodeId: burr, defectCode: `${SS_PREFIX}-OQCD-02`, defectName: '버', nameVi: '버-vi', defectQty: 2 },
    ];
    expect(saved.body).toMatchObject({ rejectedQty: 40, statusCode: 'DRAFT' });
    expect(saved.body.defects).toEqual(expected);
    // 판정 화면은 의뢰의 결과 목록으로 다시 읽는다.
    const list = await f.asSession(f.http().get('/api/quality/inspection-results').query({ inspectionRequestId: oqc })).expect(200);
    expect(list.body.items[0].defects).toEqual(expected);

    const rows = await prisma.defect_record.findMany({ where: { inspection_result_id: BigInt(saved.body.inspectionResultId) } });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        source_type_code: 'OQC', occurrence_process_id: oqcProcessId, detection_process_id: oqcProcessId,
        work_order_id: null, uom_id: f.ids.uom, detected_at: new Date('2026-11-18T03:00:00.000Z'),
      });
    }
  });

  it('⭐ 수정 — 빠지면 그대로, 빈 배열이면 지우고, 보내면 통째로 바꾼다', async () => {
    const { oqc, lotIds } = await picked(40);
    const saved = await f.oqcResult(oqc, {
      matchedLotIds: lotIds, overallJudgmentCode: 'REJECTED', defects: [{ defectCodeId: gas, defectQty: 3 }],
    }, 'session').expect(201);
    const id = saved.body.inspectionResultId as number;

    await put(id, 1, { remarks: '비고만' }).expect(200);
    expect((await recordsOf(id)).map((row) => [row.code, row.qty])).toEqual([[gas, 3]]);

    const replaced = await put(id, 2, { defects: [{ defectCodeId: burr, defectQty: 1 }, { defectCodeId: gas, defectQty: 4 }] }).expect(200);
    expect(replaced.body.defects.map((row: { defectCodeId: number; defectQty: number }) => [row.defectCodeId, row.defectQty])).toEqual([[burr, 1], [gas, 4]]);

    const cleared = await put(id, 3, { defects: [] }).expect(200);
    expect(cleared.body.defects).toEqual([]);
    expect(await recordsOf(id)).toEqual([]);
  });

  it('⭐ 판정을 합격으로 고치면 남아 있던 불량 기록이 지워진다', async () => {
    const { oqc, lotIds } = await picked(40);
    const saved = await f.oqcResult(oqc, {
      matchedLotIds: lotIds, overallJudgmentCode: 'REJECTED', defects: [{ defectCodeId: gas, defectQty: 3 }],
    }, 'session').expect(201);

    // defects 를 싣지 않아도 지운다 — 출하 OQC 는 검사자가 확정하지 않고 출하 완료가 확정한다.
    const accepted = await put(saved.body.inspectionResultId, 1, { overallJudgmentCode: 'ACCEPTED' }).expect(200);

    expect(accepted.body.defects).toEqual([]);
    expect(await recordsOf(saved.body.inspectionResultId)).toEqual([]);
  });

  it('⛔ 불합격이 아닌 판정에 defects 를 실으면 400 이고 결과가 서지 않는다', async () => {
    const { oqc, lotIds } = await picked(40);
    const before = await prisma.inspection_result.count({ where: { inspection_request_id: BigInt(oqc) } });

    for (const overallJudgmentCode of ['ACCEPTED', 'HELD']) {
      const rejected = await f.oqcResult(oqc, { matchedLotIds: lotIds, overallJudgmentCode, defects: [{ defectCodeId: gas, defectQty: 1 }] }, 'session').expect(400);
      expect(rejected.body.errors[0]).toMatchObject({ field: 'defects', code: 'INVALID' });
    }
    expect(await prisma.inspection_result.count({ where: { inspection_request_id: BigInt(oqc) } })).toBe(before);

    // 불합격 결과를 합격으로 고치면서 사유를 싣는 것도 같다 — 결과도 기록도 그대로다.
    const saved = await f.oqcResult(oqc, { matchedLotIds: lotIds, overallJudgmentCode: 'REJECTED', defects: [{ defectCodeId: gas, defectQty: 1 }] }, 'session').expect(201);
    await put(saved.body.inspectionResultId, 1, { overallJudgmentCode: 'ACCEPTED', defects: [{ defectCodeId: burr, defectQty: 1 }] }).expect(400);
    expect((await recordsOf(saved.body.inspectionResultId)).map((row) => row.code)).toEqual([gas]);
  });

  it('⛔ 수량 0·사용 중지 코드·대분류는 400 defects[i] 이다', async () => {
    const { oqc, lotIds } = await picked(40);
    const save = (defects: object[]): request.Test =>
      f.oqcResult(oqc, { matchedLotIds: lotIds, overallJudgmentCode: 'REJECTED', defects }, 'session');

    // 수량 0 은 계약 검사(입구)가 먼저 막는다.
    const zero = await save([{ defectCodeId: gas, defectQty: 0 }]).expect(400);
    expect(zero.body.errors[0]).toMatchObject({ field: 'defects[0].defectQty' });

    const codes = await save([{ defectCodeId: burr, defectQty: 1 }, { defectCodeId: retired, defectQty: 1 }, { defectCodeId: group, defectQty: 1 }]).expect(400);
    expect(codes.body.errors.map((error: { field: string; code: string }) => [error.field, error.code])).toEqual([
      ['defects[1].defectCodeId', 'INVALID'],
      ['defects[2].defectCodeId', 'INVALID'],
    ]);
    expect(await prisma.inspection_result.count({ where: { inspection_request_id: BigInt(oqc) } })).toBe(0);
  });

  it('매칭 LOT 이 하나면 불량 기록에 그 LOT 이 붙고, 둘 이상이면 비운다', async () => {
    const { oqc, lotIds } = await picked(20, 20);
    const saved = await f.oqcResult(oqc, {
      matchedLotIds: [lotIds[0]], overallJudgmentCode: 'REJECTED', defects: [{ defectCodeId: gas, defectQty: 1 }],
    }, 'session').expect(201);
    const id = saved.body.inspectionResultId as number;
    expect((await recordsOf(id)).map((row) => row.lot)).toEqual([lotIds[0]]);

    // 사유는 그대로 두고 매칭만 넓힌다 — 남은 기록의 LOT 도 다시 맞춘다.
    await put(id, 1, { matchedLotIds: lotIds }).expect(200);
    expect((await recordsOf(id)).map((row) => [row.code, row.lot])).toEqual([[gas, null]]);

    await put(id, 2, { matchedLotIds: [lotIds[1]], defects: [{ defectCodeId: burr, defectQty: 2 }] }).expect(200);
    expect((await recordsOf(id)).map((row) => [row.code, row.lot])).toEqual([[burr, lotIds[1]]]);
  });

  it('출하 완료로 확정된 뒤 불량 기록 목록에 OQC 원천으로 나온다 — 작성중일 때는 나오지 않는다', async () => {
    const { made, oqc, lotIds } = await picked(30);
    const saved = await f.oqcResult(oqc, {
      matchedLotIds: lotIds, overallJudgmentCode: 'REJECTED', defects: [{ defectCodeId: gas, defectQty: 5, defectDescription: '출하 전 발견' }],
    }).expect(201);
    const listed = async (): Promise<number[]> =>
      (await app.get(DefectRecordService).list({
        sourceCode: 'OQC', defectCodeId: gas, detectedFrom: '2026-11-18T00:00:00.000Z', detectedTo: '2026-11-19T00:00:00.000Z', size: 200,
      })).items.filter((row) => row.inspectionResultId === saved.body.inspectionResultId).map((row) => row.defectQty);
    expect(await listed()).toEqual([]);

    // 불합격 LOT 을 교체하고 새 LOT 이 합격해야 출하 완료가 된다 — 완료가 작성중 결과를 모두 확정한다.
    const [bad] = await f.lotsOf(made);
    await f.replaceLot(bad.shipmentRequestLotId).expect(200);
    const next = await f.lot({ balances: [{ warehouse: 'wh1', qty: 30 }] });
    await f.pickLot(made, 0, { lotId: next.lotId }).expect(200);
    await f.oqcResult(oqc, { matchedLotIds: [next.lotId], overallJudgmentCode: 'ACCEPTED' }).expect(201);
    await f.complete(made).expect(200);

    expect(await listed()).toEqual([5]);
  });
});
