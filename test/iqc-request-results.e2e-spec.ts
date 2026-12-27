/**
 * 피처 005 S8 — 입하 LOT IQC 결과 목록·매칭·삭제·조회(T062 · omf-all-around#254).
 * 새 흐름 = 요청 `targetTypeCode=INBOUND_LOT`: 결과는 순번·작성중으로만, 자재 관리 LOT 매칭, 확정 전 수정·삭제·이력.
 * 이전된 옛 요청(대상 LOT)은 회차 사슬·결과 단위 확정 그대로(R18-1). 응답은 ajv 로 계약 대조.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { SESSION_COOKIE } from '../src/auth/session-cookie';
import { TOKEN_TYPE } from '../src/auth/session-resolver.service';
import { PERMISSIONS } from '../src/common/permissions/permissions';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  IssuedMaterialLot, InboundLotFixture, closeInboundLotFixture, idempotencyKey, issueAndReceive, sessionAuth, terminalAuth,
} from './support/inbound-lot-fixture';
import { createItemInspectionPlan } from './support/item-inspection-plan-fixture';
import { expectOnceAfterFailure } from './support/resend-after-failure';
import { ensureSystemProcess } from './support/system-process';

const PREFIX = 'IQRS';
const TZ = 'Asia/Ho_Chi_Minh';
const DAY = localDate(new Date(), TZ);
const WORKER_NO = `${PREFIX}-W1`;
const RESULTS = '/api/quality/inspection-results';
const REQUESTS = '/api/quality/inspection-requests';
const REASON = `${PREFIX}-RT`;
const REASON_NAME = '결과목록재측정';
const REJECTED_ALL = { acceptedQty: 0, rejectedQty: 10, overallJudgmentCode: 'REJECTED' };
const HELD_ALL = { acceptedQty: 0, heldQty: 10, overallJudgmentCode: 'HELD' };

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const format of ['int64', 'int32', 'double', 'float', 'binary', 'password']) ajv.addFormat(format, true);
ajv.addSchema(JSON.parse(readFileSync(join(__dirname, '../contracts/quality-03품질.json'), 'utf8')) as object, 'quality');
const schemaOf = (path: string, method: string, status: number): ValidateFunction => ajv.compile({
  $ref: `quality#/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method}/responses/${String(status)}/content/application~1json/schema`,
});
function expectShape(validate: ValidateFunction, body: unknown): void {
  validate(body);
  expect(validate.errors ?? []).toEqual([]);
}

interface ResultRow { inspectionResultId: number; inspectionRound: number; versionNo: number }
interface SummaryRow { inspectionResultId: number; seqNo: number; confirmCycle: number | null; matchedLotIds: number[]; matchedLotNos: string[]; defectNames: string[]; versionNo: number }
interface IqcLot { requestId: number; inboundLotId: number; inboundLotNo: string; supplierName: string; lots: IssuedMaterialLot[] }

describe('피처 005 S8 입하 LOT IQC 결과 목록 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  let cookie: string;
  let outsider: string;
  let fx: InboundLotFixture;
  const ids: Record<string, bigint> = {};
  const keys = new Set<string>();
  let supplierSeq = 0;
  let legacySeq = 0;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    await cleanup();
    await makeMasters();
    cookie = await makeUser('ALL', PERMISSIONS.map((permission) => permission.code), true);
    outsider = await makeUser('NOIQC', ['W-03-05'], false);
    const pop = await terminalToken('POP');
    const mobile = await terminalToken('MOBILE');
    fx = { app, issuer: terminalAuth(pop, WORKER_NO), receiver: terminalAuth(mobile, WORKER_NO), businessDate: DAY, keys, inspector: sessionAuth(cookie), prisma };
  });

  afterAll(async () => {
    await cleanup();
    await app.close();
  });

  it('US3-1 입하 LOT 요청에 지금 양식(측정·수량·판정·불량·4M)으로 결과 1건 — 요청 REQUESTED → IN_PROGRESS, 순번 1·주기 1·작성중', async () => {
    const iqc = await iqcLot(3);
    expect(await requestStatus(iqc.requestId)).toBe('REQUESTED');
    const created = await post(resultBody(iqc.requestId, {
      rejectedQty: 2, acceptedQty: 8, overallJudgmentCode: 'REJECTED', matchedLotIds: allLots(iqc),
      measurements: [{ inspectionItemSpecId: Number(ids.spec), sampleNo: 1, numericValue: 1.5, judgmentCode: 'REJECTED', measuredAt: `${DAY}T06:00:00.000Z` }],
      defects: [{ defectCodeId: Number(ids.defectCode), defectQty: 2, defectDescription: '긁힘' }],
      fourMChange: { remarks: '공급사 공정 변경' },
    })).expect(201);
    expectShape(schemaOf('/quality/inspection-results', 'post', 201), created.body);
    expect(created.body).toMatchObject({ statusCode: 'DRAFT', inspectionRound: 1, inspectionRequestId: iqc.requestId });
    const row = await prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(created.body.inspectionResultId) } });
    expect(row).toMatchObject({ confirm_cycle: 1, inspection_round: 1, previous_result_id: null, reinspection_reason_code: null });
    expect(await requestStatus(iqc.requestId)).toBe('IN_PROGRESS');
    expect(await prisma.inspection_measurement.count({ where: { inspection_result_id: row.inspection_result_id } })).toBe(1);
    expect(await prisma.defect_record.count({ where: { inspection_result_id: row.inspection_result_id } })).toBe(1);
    expect(await prisma.lot_four_m_change.count({ where: { lot_id: { in: iqc.lots.map((lot) => BigInt(lot.lotId)) } } })).toBe(3);
  });

  // 2026-11-12: 재검 사유는 불합격·보류를 덮는 결과에 받는다(US3-9) — 회차 칸만 400 이다.
  it('US3-1 회차 칸(previousResultId)과 statusCode=CONFIRMED 는 400 — 결과가 서지 않는다', async () => {
    const iqc = await iqcLot(1);
    const first = (await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(201)).body.inspectionResultId as number;
    const previous = await post(resultBody(iqc.requestId, { previousResultId: first, matchedLotIds: allLots(iqc) })).expect(400);
    expect(previous.body.errors).toEqual([expect.objectContaining({ field: 'previousResultId', code: 'INVALID' })]);
    expect(await resultCount(iqc.requestId)).toBe(1);
  });

  it('R10-3 POP 오프라인 큐의 「태어날 때 확정」(statusCode=CONFIRMED) IQC 는 400 — 결과·LOT 상태 그대로', async () => {
    const iqc = await iqcLot(2);
    const born = await post(resultBody(iqc.requestId, { statusCode: 'CONFIRMED', overallJudgmentCode: 'ACCEPTED' })).expect(400);
    expect(born.body.errors).toEqual([expect.objectContaining({ field: 'statusCode', code: 'INVALID' })]);
    expect(await resultCount(iqc.requestId)).toBe(0);
    expect(await requestStatus(iqc.requestId)).toBe('REQUESTED');
    expect(await lotStatuses(iqc)).toEqual(['INSPECTION_PENDING', 'INSPECTION_PENDING']);
  });

  it('US3-2·US3-3 매칭 — 결과 하나에 LOT 둘, 다른 결과와 겹쳐도 된다 · 한 결과에 같은 LOT 두 번은 400', async () => {
    const iqc = await iqcLot(3);
    const [l1, l2] = iqc.lots.map((lot) => lot.lotId);
    await post(resultBody(iqc.requestId, { matchedLotIds: [l1, l2] })).expect(201);
    await post(resultBody(iqc.requestId, { matchedLotIds: [l1] })).expect(201);
    const twice = await post(resultBody(iqc.requestId, { matchedLotIds: [l1, l1] })).expect(400);
    expect(twice.body.errors).toEqual([expect.objectContaining({ field: 'matchedLotIds', code: 'INVALID' })]);

    const results = (await detail(iqc.requestId)).results as SummaryRow[];
    expect(results.map((row) => [row.seqNo, row.matchedLotIds])).toEqual([[1, [l1, l2]], [2, [l1]]]);
    expect(results[0].matchedLotNos).toEqual([iqc.lots[0].lotNo, iqc.lots[1].lotNo]);
  });

  it('US3-4 매칭 칸 생략은 400 MATCHED_LOT_REQUIRED · 빈 배열은 매칭 없는 임시 저장(#493) — 그런 결과가 있으면 판정 확정이 400', async () => {
    const iqc = await iqcLot(2);
    const [l1] = iqc.lots.map((lot) => lot.lotId);
    const missing = await post(resultBody(iqc.requestId)).expect(400);
    expect(missing.body.errors).toEqual([expect.objectContaining({ field: 'matchedLotIds', code: 'MATCHED_LOT_REQUIRED', message: '자재 관리 LOT를 1개 이상 고르세요.' })]);
    expect(await resultCount(iqc.requestId)).toBe(0);

    const empty = (await post(resultBody(iqc.requestId, { matchedLotIds: [] })).expect(201)).body as ResultRow;
    expect(((await detail(iqc.requestId)).results as SummaryRow[]).map((row) => row.matchedLotIds)).toEqual([[]]);
    const { version_no: versionNo } = await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(iqc.requestId) } });
    const blocked = await request(app.getHttpServer()).post(`${REQUESTS}/${String(iqc.requestId)}:confirm`).set('Cookie', cookie)
      .set('Idempotency-Key', idempotencyKey(fx)).send({ versionNo }).expect(400);
    expect(blocked.body.errors).toEqual([expect.objectContaining({ field: 'results[1].matchedLotIds', code: 'MATCHED_LOT_REQUIRED' })]);

    const matched = (await put(empty.inspectionResultId, empty.versionNo, { matchedLotIds: [l1] }).expect(200)).body as ResultRow;
    await put(matched.inspectionResultId, matched.versionNo, { remarks: '매칭 그대로' }).expect(200);
    expect(((await detail(iqc.requestId)).results as SummaryRow[]).map((row) => row.matchedLotIds)).toEqual([[l1]]);
  });

  it('US3-8 LOT별 마지막 결과 — 결과 1 불합격(LOT 1·2) 뒤 결과 2 합격(LOT 1, 사유) → LOT 1 합격·LOT 2 불합격·종합 불합격, lotJudgments 에 대체', async () => {
    const iqc = await iqcLot(2);
    const [l1, l2] = iqc.lots.map((lot) => lot.lotId);
    const first = (await post(resultBody(iqc.requestId, { ...REJECTED_ALL, matchedLotIds: [l1, l2] })).expect(201)).body as ResultRow;
    const second = (await post(resultBody(iqc.requestId, { matchedLotIds: [l1], reinspectionReasonCode: REASON })).expect(201)).body as ResultRow;

    const body = await detail(iqc.requestId);
    expect(body.previewJudgmentCode).toBe('REJECTED');
    expect(body.lotJudgments).toEqual([
      {
        lotId: l1, lotNo: iqc.lots[0].lotNo, judgmentCode: 'ACCEPTED', resultId: second.inspectionResultId, resultSeqNo: 2,
        superseded: [{ resultId: first.inspectionResultId, resultSeqNo: 1, judgmentCode: 'REJECTED' }],
        reinspectionReasonCode: REASON, reinspectionReasonName: REASON_NAME,
      },
      {
        lotId: l2, lotNo: iqc.lots[1].lotNo, judgmentCode: 'REJECTED', resultId: first.inspectionResultId, resultSeqNo: 1,
        superseded: [], reinspectionReasonCode: null, reinspectionReasonName: null,
      },
    ]);
    expect((body.results as (SummaryRow & { reinspectionReasonCode: string | null; reinspectionReasonName: string | null })[])
      .map((row) => [row.seqNo, row.reinspectionReasonCode, row.reinspectionReasonName])).toEqual([[1, null, null], [2, REASON, REASON_NAME]]);
  });

  it('US3-9 불합격·보류를 덮는 결과에 재검 사유가 없으면 400 REINSPECTION_REASON_REQUIRED — POST·PUT 모두, 사유를 넣으면 저장', async () => {
    const iqc = await iqcLot(2);
    const [l1, l2] = iqc.lots.map((lot) => lot.lotId);
    await post(resultBody(iqc.requestId, { ...REJECTED_ALL, matchedLotIds: [l1, l2] })).expect(201);
    await post(resultBody(iqc.requestId, { matchedLotIds: [l1], reinspectionReasonCode: REASON })).expect(201);
    const noReason = await post(resultBody(iqc.requestId, { matchedLotIds: [l1, l2] })).expect(400);
    expect(noReason.body.errors).toEqual([expect.objectContaining({ field: 'reinspectionReasonCode', code: 'REINSPECTION_REASON_REQUIRED' })]);
    expect(await resultCount(iqc.requestId)).toBe(2);
    await post(resultBody(iqc.requestId, { matchedLotIds: [l1, l2], reinspectionReasonCode: REASON })).expect(201);
    expect((await detail(iqc.requestId)).previewJudgmentCode).toBe('ACCEPTED');

    // PUT: 결과 2 를 보류 → 합격으로 고치면 결과 1(보류)을 덮는다.
    const other = await iqcLot(1);
    const [m1] = other.lots.map((lot) => lot.lotId);
    await post(resultBody(other.requestId, { ...HELD_ALL, matchedLotIds: [m1] })).expect(201);
    const held = (await post(resultBody(other.requestId, { ...HELD_ALL, matchedLotIds: [m1] })).expect(201)).body as ResultRow;
    const accept = { acceptedQty: 10, heldQty: 0, overallJudgmentCode: 'ACCEPTED' };
    const putNoReason = await put(held.inspectionResultId, held.versionNo, accept).expect(400);
    expect(putNoReason.body.errors).toEqual([expect.objectContaining({ field: 'reinspectionReasonCode', code: 'REINSPECTION_REASON_REQUIRED' })]);
    await put(held.inspectionResultId, held.versionNo, { ...accept, reinspectionReasonCode: REASON }).expect(200);
    const stored = await prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(held.inspectionResultId) } });
    expect(stored).toMatchObject({ overall_judgment_code: 'ACCEPTED', reinspection_reason_code: REASON });
    expect((await detail(other.requestId)).previewJudgmentCode).toBe('ACCEPTED');
  });

  it('US3-10 마지막 결과를 지우면 그 LOT 의 앞 결과로 다시 판정 — LOT 1 은 결과 2, LOT 2 는 결과 1', async () => {
    const iqc = await iqcLot(2);
    const [l1, l2] = iqc.lots.map((lot) => lot.lotId);
    await post(resultBody(iqc.requestId, { ...REJECTED_ALL, matchedLotIds: [l1, l2] })).expect(201);
    await post(resultBody(iqc.requestId, { matchedLotIds: [l1], reinspectionReasonCode: REASON })).expect(201);
    const third = (await post(resultBody(iqc.requestId, { matchedLotIds: [l1, l2], reinspectionReasonCode: REASON })).expect(201)).body as ResultRow;
    expect((await detail(iqc.requestId)).previewJudgmentCode).toBe('ACCEPTED');

    await remove(third.inspectionResultId, third.versionNo).expect(204);
    const body = await detail(iqc.requestId);
    expect(body.previewJudgmentCode).toBe('REJECTED');
    expect((body.lotJudgments as { lotId: number; resultSeqNo: number; judgmentCode: string; superseded: { resultSeqNo: number }[] }[])
      .map((lot) => [lot.lotId, lot.resultSeqNo, lot.judgmentCode, lot.superseded.map((result) => result.resultSeqNo)]))
      .toEqual([[l1, 2, 'ACCEPTED', [1]], [l2, 1, 'REJECTED', []]]);
  });

  it('US3-7 다른 입하 LOT 의 자재 관리 LOT 매칭은 400 — 만들기·고치기 모두', async () => {
    const iqc = await iqcLot(1);
    const other = await iqcLot(1);
    const foreign = await post(resultBody(iqc.requestId, { matchedLotIds: [other.lots[0].lotId] })).expect(400);
    expect(foreign.body.errors).toEqual([expect.objectContaining({ field: 'matchedLotIds', code: 'INVALID' })]);
    const own = (await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(201)).body as ResultRow;
    await put(own.inspectionResultId, own.versionNo, { matchedLotIds: [other.lots[0].lotId] }).expect(400);
  });

  it('US3-5·FR-024 상세 — lots[]·results[]·poAllocations 참고·previewJudgmentCode=REJECTED, 기록만으로 LOT 상태는 그대로', async () => {
    const iqc = await iqcLot(2);
    await post(resultBody(iqc.requestId, { matchedLotIds: [iqc.lots[0].lotId] })).expect(201);
    await post(resultBody(iqc.requestId, {
      acceptedQty: 7, rejectedQty: 3, overallJudgmentCode: 'REJECTED', matchedLotIds: [iqc.lots[1].lotId],
      defects: [{ defectCodeId: Number(ids.defectCode), defectQty: 3 }],
    })).expect(201);

    const body = await detail(iqc.requestId);
    expect(body).toMatchObject({
      targetTypeCode: 'INBOUND_LOT', inboundLotId: iqc.inboundLotId, inboundLotNo: iqc.inboundLotNo, lotCount: 2, confirmCycle: 1,
      previewJudgmentCode: 'REJECTED', poAllocations: [], unallocatedQty: 20, statusCode: 'IN_PROGRESS', nextResultSeqNo: 3,
      splitFromInboundLotNo: null, receivedChannelCode: 'PDA', supplierName: iqc.supplierName, receivedAt: expect.any(String),
      inboundLotVersionNo: expect.any(Number), confirmedByName: null, nonconformanceId: null, nonconformanceNo: null,
    });
    expect(body.lots).toEqual(iqc.lots.map((lot) => ({ lotId: lot.lotId, lotNo: lot.lotNo, lotQty: 10, package: null, statusCode: 'INSPECTION_PENDING', goodsReceived: false })));
    expect((body.results as SummaryRow[]).map((row) => [row.confirmCycle, row.defectNames])).toEqual([[1, []], [1, ['결과목록불량']]]);
    expect(await lotStatuses(iqc)).toEqual(['INSPECTION_PENDING', 'INSPECTION_PENDING']);
    expect(await prisma.lot_status_event.count({ where: { lot_id: { in: iqc.lots.map((lot) => BigInt(lot.lotId)) }, source_document_type_code: 'INSPECTION_RESULT' } })).toBe(0);

    // 판정이 빈 결과가 끼면 미리 보기는 없다(확정할 수 없음).
    await post(resultBody(iqc.requestId, { overallJudgmentCode: undefined, matchedLotIds: allLots(iqc) })).expect(201);
    expect((await detail(iqc.requestId)).previewJudgmentCode).toBeNull();
  });

  it('목록 — inboundLotId 조건·행 inboundLotId·inboundLotNo·lotCount, 확정 전에는 overallJudgmentCode·confirmedAt 이 없다', async () => {
    const iqc = await iqcLot(3);
    const listed = await get(`${REQUESTS}?inboundLotId=${String(iqc.inboundLotId)}`).expect(200);
    expectShape(schemaOf('/quality/inspection-requests', 'get', 200), listed.body);
    expect(listed.body.items).toEqual([expect.objectContaining({
      inspectionRequestId: iqc.requestId, inboundLotId: iqc.inboundLotId, inboundLotNo: iqc.inboundLotNo, lotCount: 3,
      previewJudgmentCode: null, supplierName: iqc.supplierName, receivedChannelCode: 'PDA', splitFromInboundLotNo: null,
    })]);
    expect(listed.body.items[0]).not.toHaveProperty('overallJudgmentCode');
    expect(listed.body.items[0]).not.toHaveProperty('confirmedAt');
  });

  it('S-3 목록·상세 줄의 품목·LOT·공급사 — 입하 LOT 요청은 입하 LOT 공급사·lotNo null, 입하 LOT 없는 옛 요청은 입고 공급사·LOT 번호', async () => {
    const iqc = await iqcLot(1);
    const supplier = await prisma.partner.findFirstOrThrow({ where: { partner_name: iqc.supplierName } });
    const legacy = await legacyIqc(4);
    // 입하 LOT 이 생기기 전의 옛 의뢰 — 공급사는 LOT 을 받은 입고에서만 찾는다.
    await prisma.inspection_request.update({ where: { inspection_request_id: BigInt(legacy.requestId) }, data: { inbound_lot_id: null } });
    const receipt = await prisma.inbound_receipt.findFirstOrThrow({
      where: { inbound_receipt_line: { some: { lot_id: BigInt(legacy.lotId) } } }, include: { partner: true },
    });
    const lot = await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(legacy.lotId) } });
    const item = { itemCode: `${PREFIX}-A`, itemName: '결과목록자재', itemNameKo: null, itemNameVi: 'Vật tư kết quả' };

    const listed = await get(`${REQUESTS}?itemId=${String(ids.item)}&size=200`).expect(200);
    expectShape(schemaOf('/quality/inspection-requests', 'get', 200), listed.body);
    const rows = listed.body.items as Record<string, unknown>[];
    expect(rows.find((row) => row.inspectionRequestId === iqc.requestId)).toMatchObject({
      ...item, lotNo: null, supplierId: Number(supplier.partner_id), supplierCode: supplier.partner_code, supplierName: supplier.partner_name,
    });
    const legacyRow = {
      ...item, lotNo: lot.lot_no,
      supplierId: Number(receipt.partner.partner_id), supplierCode: receipt.partner.partner_code, supplierName: receipt.partner.partner_name,
    };
    expect(rows.find((row) => row.inspectionRequestId === legacy.requestId)).toMatchObject(legacyRow);
    expect(await detail(legacy.requestId)).toMatchObject(legacyRow);
  });

  it('의뢰에 걸린 기준이 아닌 항목의 측정값은 409 INVALID_STATE — 결과가 남지 않는다', async () => {
    const iqc = await iqcLot(1);
    const rejected = await post(resultBody(iqc.requestId, {
      matchedLotIds: allLots(iqc),
      measurements: [{ inspectionItemSpecId: Number(ids.otherSpec), sampleNo: 1, numericValue: 1, judgmentCode: 'ACCEPTED', measuredAt: `${DAY}T06:00:00.000Z` }],
    })).expect(409);
    expect(rejected.body).toMatchObject({ code: 'INVALID_STATE' });
    expect(await resultCount(iqc.requestId)).toBe(0);
  });

  it('US3-6 PUT 수정(수량·판정·매칭 갈아 끼움) → DELETE(측정·초안 불량·매칭 함께) — 이력 RESULT_ADDED·UPDATED·DELETED 전·후 요약', async () => {
    const iqc = await iqcLot(2);
    const [l1, l2] = iqc.lots.map((lot) => lot.lotId);
    const created = (await post(resultBody(iqc.requestId, {
      matchedLotIds: [l1], acceptedQty: 9, rejectedQty: 1, overallJudgmentCode: 'REJECTED',
      measurements: [{ inspectionItemSpecId: Number(ids.spec), sampleNo: 1, numericValue: 2, judgmentCode: 'ACCEPTED', measuredAt: `${DAY}T06:00:00.000Z` }],
      defects: [{ defectCodeId: Number(ids.defectCode), defectQty: 1 }],
    })).expect(201)).body as ResultRow;

    const updated = await put(created.inspectionResultId, created.versionNo, { acceptedQty: 10, rejectedQty: 0, overallJudgmentCode: 'ACCEPTED', defects: [], matchedLotIds: [l1, l2] }).expect(200);
    expectShape(schemaOf('/quality/inspection-results/{inspectionResultId}', 'put', 200), updated.body);
    const [row] = (await detail(iqc.requestId)).results as SummaryRow[];
    expect(row).toMatchObject({ matchedLotIds: [l1, l2], overallJudgmentCode: 'ACCEPTED', acceptedQty: 10, versionNo: created.versionNo + 1 });

    const id = BigInt(created.inspectionResultId);
    await remove(created.inspectionResultId, row.versionNo).expect(204);
    expect(await prisma.inspection_result.count({ where: { inspection_result_id: id } })).toBe(0);
    expect(await prisma.inspection_measurement.count({ where: { inspection_result_id: id } })).toBe(0);
    expect(await prisma.inspection_result_lot.count({ where: { inspection_result_id: id } })).toBe(0);
    expect(await prisma.defect_record.count({ where: { inspection_result_id: id } })).toBe(0);

    const history = await get(`${REQUESTS}/${String(iqc.requestId)}/history`).expect(200);
    expectShape(schemaOf('/quality/inspection-requests/{inspectionRequestId}/history', 'get', 200), history.body);
    const events = history.body.requestEvents as { eventCode: string; inspectionResultId: number | null; summaryBefore: Record<string, unknown> | null; summaryAfter: Record<string, unknown> | null; actorName: string | null; detail: string | null }[];
    expect(events.map((event) => event.eventCode)).toEqual(['REQUESTED', 'RESULT_ADDED', 'RESULT_UPDATED', 'RESULT_DELETED']);
    const changes = events.slice(1);
    // T142 — 합격·불합격·보류 수량을 싣는다(수량만 고쳐도 전·후가 다르다), 「검사 의뢰 생김」 은 입하 마감 경로·LOT 수·수량.
    expect(changes[0].detail).toBe(`결과 1 기록 — 불합격 · 검사 10(합격 9 · 불합격 1) · 매칭 ${iqc.lots[0].lotNo.slice(-4)}`);
    expect(changes[1].detail).toBe(`결과 1 수정 — 합격 · 검사 10(합격 10) · 매칭 ${iqc.lots[0].lotNo.slice(-4)}, ${iqc.lots[1].lotNo.slice(-4)}`);
    expect(events[0].detail).toMatch(/^입하 마감 — 자재 관리 LOT 2개 · \d+ EA$/);
    expect(events[0].actorName).not.toBeNull();
    expect(changes.every((event) => event.inspectionResultId === created.inspectionResultId && event.actorName === `${PREFIX} ALL`)).toBe(true);
    expect(changes[0].summaryAfter).toMatchObject({ inspectionRound: 1, overallJudgmentCode: 'REJECTED', matchedLotIds: [l1] });
    expect(changes[1].summaryBefore).toMatchObject({ overallJudgmentCode: 'REJECTED', rejectedQty: 1, matchedLotIds: [l1] });
    expect(changes[1].summaryAfter).toMatchObject({ overallJudgmentCode: 'ACCEPTED', rejectedQty: 0, matchedLotIds: [l1, l2] });
    expect(changes[2].summaryBefore).toMatchObject({ inspectionRound: 1, matchedLotIds: [l1, l2] });
    expect(changes[2].summaryAfter).toBeNull();
  });

  it('US3-6 순번 = 최대 + 1 — 마지막 결과를 지워도 그 번호를 다시 쓰지 않는다', async () => {
    const iqc = await iqcLot(1);
    await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(201);
    const second = (await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(201)).body as ResultRow;
    expect(second.inspectionRound).toBe(2);
    await remove(second.inspectionResultId, second.versionNo).expect(204);
    // 상세의 다음 순번도 지운 번호를 건너뛴다 — 화면이 「결과 n」을 서버와 같게 그린다.
    expect((await detail(iqc.requestId)).nextResultSeqNo).toBe(3);
    const third = (await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(201)).body as ResultRow;
    expect(third.inspectionRound).toBe(3);
  });

  it('US3-6 DELETE 409 — 수리 이력이 있는 불량 기록, 이전된 옛 요청의 결과 · 낡은 If-Match 는 409 VERSION_CONFLICT', async () => {
    const iqc = await iqcLot(1);
    const created = (await post(resultBody(iqc.requestId, { rejectedQty: 1, acceptedQty: 9, overallJudgmentCode: 'REJECTED', matchedLotIds: allLots(iqc), defects: [{ defectCodeId: Number(ids.defectCode), defectQty: 1 }] })).expect(201)).body as ResultRow;
    await remove(created.inspectionResultId, created.versionNo + 5).expect(409);
    const defect = await prisma.defect_record.findFirstOrThrow({ where: { inspection_result_id: BigInt(created.inspectionResultId) } });
    await prisma.repair_result.create({
      data: { repair_result_no: `${PREFIX}-RR-${String(created.inspectionResultId)}`, defect_record_id: defect.defect_record_id, repair_type_code: 'REWORK',
        repair_qty: 1, uom_id: ids.ea, result_code: 'OK', repaired_at: new Date() },
    });
    const repaired = await remove(created.inspectionResultId, created.versionNo).expect(409);
    expect(repaired.body).toMatchObject({ code: 'INVALID_STATE' });
    expect(await prisma.inspection_result.count({ where: { inspection_result_id: BigInt(created.inspectionResultId) } })).toBe(1);

    const legacy = await legacyIqc(5);
    const old = (await post(resultBody(legacy.requestId, { inspectedQty: 5, acceptedQty: 5 })).expect(201)).body as ResultRow;
    expect(await remove(old.inspectionResultId, old.versionNo).expect(409)).toMatchObject({ body: { code: 'INVALID_STATE' } });
  });

  it('R12-1 불량 기록의 LOT — 매칭 LOT 이 하나면 그 LOT, 둘이거나 없으면 NULL · 매칭을 고치면 따라 바뀐다', async () => {
    const iqc = await iqcLot(2);
    const [l1, l2] = iqc.lots.map((lot) => lot.lotId);
    const rejected = { acceptedQty: 9, rejectedQty: 1, overallJudgmentCode: 'REJECTED', defects: [{ defectCodeId: Number(ids.defectCode), defectQty: 1 }] };
    const single = (await post(resultBody(iqc.requestId, { ...rejected, matchedLotIds: [l1] })).expect(201)).body as ResultRow;
    const both = (await post(resultBody(iqc.requestId, { ...rejected, matchedLotIds: [l1, l2] })).expect(201)).body as ResultRow;
    // 2026-11-12 매칭 필수 — 「없음」 자리는 둘(전부 선택)로 넣는다(LOT 은 NULL 그대로).
    const none = (await post(resultBody(iqc.requestId, { ...rejected, matchedLotIds: [l1, l2] })).expect(201)).body as ResultRow;
    expect(await defectLot(single.inspectionResultId)).toBe(BigInt(l1));
    expect(await defectLot(both.inspectionResultId)).toBeNull();
    expect(await defectLot(none.inspectionResultId)).toBeNull();

    await put(both.inspectionResultId, both.versionNo, { matchedLotIds: [l2] }).expect(200);
    expect(await defectLot(both.inspectionResultId)).toBe(BigInt(l2));

    // 결과에 따로 다는 불량 기록(POST /quality/defect-records)도 같은 규칙 — 그 입하 LOT 밖의 LOT 은 400.
    const separate = await sendDefect({ inspectionResultId: single.inspectionResultId }).expect(201);
    expect(separate.body.lotId).toBe(l1);
    const other = await iqcLot(1);
    await sendDefect({ inspectionResultId: single.inspectionResultId, lotId: other.lots[0].lotId }).expect(400);
  });

  it('불량 기록 — 저장이 실패하면 남지 않고, 같은 키로 다시 보내면 한 번만 기록된다', async () => {
    const iqc = await iqcLot(1);
    const defects = [{ defectCodeId: Number(ids.defectCode), defectQty: 1 }];
    const result = (await post(resultBody(iqc.requestId, { acceptedQty: 9, rejectedQty: 1, overallJudgmentCode: 'REJECTED', defects, matchedLotIds: [iqc.lots[0].lotId] }))
      .expect(201)).body as ResultRow;
    const key = idempotencyKey(fx);

    await expectOnceAfterFailure(prisma, () => sendDefect({ inspectionResultId: result.inspectionResultId }, key), 201);
  });

  it('판정 확정된 요청(검사 단위 확정 — S9)에는 결과 추가·수정·삭제가 409 INVALID_STATE', async () => {
    const iqc = await iqcLot(1);
    const created = (await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(201)).body as ResultRow;
    await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(201);
    const { version_no: versionNo } = await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(iqc.requestId) } });
    await request(app.getHttpServer()).post(`${REQUESTS}/${String(iqc.requestId)}:confirm`).set('Cookie', cookie)
      .set('Idempotency-Key', idempotencyKey(fx)).send({ versionNo }).expect(200);
    expect(await requestStatus(iqc.requestId)).toBe('COMPLETED');
    const draft = { ...created, versionNo: (await prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(created.inspectionResultId) } })).version_no };

    expect((await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(409)).body).toMatchObject({ code: 'INVALID_STATE' });
    expect((await put(draft.inspectionResultId, draft.versionNo, { remarks: '늦음' }).expect(409)).body).toMatchObject({ code: 'INVALID_STATE' });
    expect((await remove(draft.inspectionResultId, draft.versionNo).expect(409)).body).toMatchObject({ code: 'INVALID_STATE' });
    const listed = await get(`${REQUESTS}?inboundLotId=${String(iqc.inboundLotId)}`).expect(200);
    expect(listed.body.items[0]).toMatchObject({ overallJudgmentCode: 'ACCEPTED', confirmedAt: expect.any(String) });
    expect(await detail(iqc.requestId)).toMatchObject({ confirmedByName: `${PREFIX} ALL`, nonconformanceId: null });
  });

  it('권한 W-01-01 — 없으면 결과 추가·수정·삭제 403', async () => {
    const iqc = await iqcLot(1);
    const created = (await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) })).expect(201)).body as ResultRow;
    await post(resultBody(iqc.requestId, { matchedLotIds: allLots(iqc) }), outsider).expect(403);
    await put(created.inspectionResultId, created.versionNo, { remarks: '권한' }, outsider).expect(403);
    await remove(created.inspectionResultId, created.versionNo, outsider).expect(403);
  });

  it('R18-1 이전된 옛 요청(대상 LOT·inbound_lot_id 있음)에는 거절이 걸리지 않는다 — 회차 사슬·결과 단위 확정 그대로, 매칭 칸은 400', async () => {
    const legacy = await legacyIqc(5);
    await post(resultBody(legacy.requestId, { inspectedQty: 5, acceptedQty: 5, matchedLotIds: [legacy.lotId] })).expect(400);
    const first = (await post(resultBody(legacy.requestId, { inspectedQty: 5, acceptedQty: 5 })).expect(201)).body as ResultRow;
    const second = (await post(resultBody(legacy.requestId, { inspectedQty: 5, acceptedQty: 5, previousResultId: first.inspectionResultId })).expect(201)).body as ResultRow;
    expect(second.inspectionRound).toBe(2);
    expect((await prisma.inspection_result.findUniqueOrThrow({ where: { inspection_result_id: BigInt(second.inspectionResultId) } })).confirm_cycle).toBeNull();
    await request(app.getHttpServer()).post(`${RESULTS}/${String(second.inspectionResultId)}:confirm`).set('Cookie', cookie)
      .set('Idempotency-Key', idempotencyKey(fx)).set('If-Match', `W/"${String(second.versionNo)}"`).send({ overallJudgmentCode: 'ACCEPTED' }).expect(200);
    const confirmed = await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(legacy.requestId) } });
    expect(confirmed).toMatchObject({ status_code: 'COMPLETED', overall_judgment_code: 'ACCEPTED' });
    expect(confirmed.confirmed_at).not.toBeNull();
    expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: BigInt(legacy.lotId) } })).status_code).toBe('NORMAL');
    // 옛 요청 상세에는 입하 LOT 검사 칸(lots·results)이 없다.
    const body = await detail(legacy.requestId);
    expect(body).not.toHaveProperty('results');
    expect(body).toMatchObject({ inboundLotId: Number(legacy.inboundLotId), lotCount: 1 });
  });

  // ── 도우미 ──────────────────────────────────────────────────────────────

  async function iqcLot(lotCount: number): Promise<IqcLot> {
    supplierSeq += 1;
    const supplier = await prisma.partner.create({ data: { partner_code: `${PREFIX}-S${String(supplierSeq)}`, partner_name: `${PREFIX} 공급사 ${String(supplierSeq)}` } });
    const { inboundLot, lots } = await issueAndReceive(fx, { plantId: Number(ids.plant), supplierId: Number(supplier.partner_id), itemId: Number(ids.item), lotQty: 10, lotCount });
    const closed = await closeInboundLotFixture(fx, inboundLot.inboundLotId);
    if (closed.iqcRequestId === null) throw new Error('입하 마감이 IQC 요청을 세우지 않았다');
    return { requestId: closed.iqcRequestId, inboundLotId: inboundLot.inboundLotId, inboundLotNo: inboundLot.inboundLotNo, supplierName: supplier.partner_name, lots };
  }

  /** 이전된 옛 IQC 요청 — 대상 LOT·`lot_id` 있음·`inbound_lot_id` 만 채움(데이터 이전 3). */
  async function legacyIqc(qty: number): Promise<{ requestId: number; lotId: number; inboundLotId: bigint }> {
    legacySeq += 1;
    const supplier = await prisma.partner.create({ data: { partner_code: `${PREFIX}-LS${String(legacySeq)}`, partner_name: `${PREFIX} 옛 공급사` } });
    // 보류 시각은 «지금» 보다 앞이어야 한다 — DAY 는 현지 날짜라 UTC 17:00~02:00 에는 그날 02:00Z 가 미래가 되고,
    // 확정이 지금 시각으로 보류를 풀면 ck_lot_hold_release(released_at >= held_at)에 걸린다.
    const at = new Date(Math.min(Date.parse(`${DAY}T02:00:00.000Z`), Date.now() - 60_000));
    const receipt = await prisma.inbound_receipt.create({
      data: { inbound_receipt_no: `${PREFIX}-IR-L${String(legacySeq)}`, supplier_id: supplier.partner_id, plant_id: ids.plant, receipt_datetime: at, status_code: 'REGISTERED' },
    });
    const line = await prisma.inbound_receipt_line.create({
      data: { inbound_receipt_id: receipt.inbound_receipt_id, line_no: 1, item_id: ids.item, received_qty: qty, uom_id: ids.ea,
        supplier_lot_label_attached: false, inspection_required: true, status_code: 'REGISTERED' },
    });
    const inbound = await prisma.inbound_lot.create({
      data: { inbound_lot_no: `IL-MIG-${String(line.inbound_receipt_line_id)}`, plant_id: ids.plant, item_id: ids.item, supplier_id: supplier.partner_id, uom_id: ids.ea,
        status_code: 'RECEIVED', receiving_date: new Date(`${DAY}T00:00:00.000Z`), received_closed_at: at, erp_send_mode_code: 'PER_RECEIPT',
        inbound_receipt_line_id: line.inbound_receipt_line_id },
    });
    const lot = await prisma.lot.create({
      data: { lot_no: `${PREFIX}-LEGACY-${String(legacySeq)}`, item_id: ids.item, lot_type_code: 'MATERIAL', plant_id: ids.plant, initial_qty: qty, uom_id: ids.ea,
        source_type_code: 'INBOUND_RECEIPT_LINE', source_id: line.inbound_receipt_line_id, status_code: 'INSPECTION_PENDING', inbound_lot_id: inbound.inbound_lot_id },
    });
    await prisma.lot_hold.create({
      data: { lot_id: lot.lot_id, reason_code: 'INCOMING_INSPECTION_WAIT', status_code: 'HELD', target_lot_status_code: 'INSPECTION_PENDING', held_by: ids.user, held_at: at },
    });
    const iqc = await prisma.inspection_request.create({
      data: { inspection_request_no: `${PREFIX}-IQC-L${String(legacySeq)}`, inspection_type_code: 'IQC', target_type_code: 'LOT', target_id: lot.lot_id,
        item_id: ids.item, lot_id: lot.lot_id, inbound_lot_id: inbound.inbound_lot_id, target_qty: qty, uom_id: ids.ea, status_code: 'REQUESTED', requested_at: at },
    });
    await prisma.inbound_receipt_line.update({ where: { inbound_receipt_line_id: line.inbound_receipt_line_id }, data: { lot_id: lot.lot_id } });
    return { requestId: Number(iqc.inspection_request_id), lotId: Number(lot.lot_id), inboundLotId: inbound.inbound_lot_id };
  }

  function allLots(iqc: IqcLot): number[] {
    return iqc.lots.map((lot) => lot.lotId);
  }

  function resultBody(requestId: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const body: Record<string, unknown> = {
      inspectionRequestId: requestId, inspectedQty: 10, acceptedQty: 10, rejectedQty: 0, heldQty: 0, uomId: Number(ids.ea),
      inspectedAt: `${DAY}T06:00:00.000Z`, statusCode: 'DRAFT', overallJudgmentCode: 'ACCEPTED', ...overrides,
    };
    return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
  }

  function post(body: Record<string, unknown>, as = cookie): request.Test {
    return request(app.getHttpServer()).post(RESULTS).set('Cookie', as).set('Idempotency-Key', idempotencyKey(fx)).send(body);
  }

  function put(resultId: number, version: number, body: Record<string, unknown>, as = cookie): request.Test {
    return request(app.getHttpServer()).put(`${RESULTS}/${String(resultId)}`).set('Cookie', as)
      .set('Idempotency-Key', idempotencyKey(fx)).set('If-Match', `W/"${String(version)}"`).send(body);
  }

  function remove(resultId: number, version: number, as = cookie): request.Test {
    return request(app.getHttpServer()).delete(`${RESULTS}/${String(resultId)}`).set('Cookie', as)
      .set('Idempotency-Key', idempotencyKey(fx)).set('If-Match', `W/"${String(version)}"`);
  }

  function get(path: string): request.Test {
    return request(app.getHttpServer()).get(path).set('Cookie', cookie);
  }

  function sendDefect(overrides: Record<string, unknown>, key = idempotencyKey(fx)): request.Test {
    return request(app.getHttpServer()).post('/api/quality/defect-records').set('Cookie', cookie).set('Idempotency-Key', key)
      .send({ sourceCode: 'IQC', defectCodeId: Number(ids.defectCode), defectQty: 1, uomId: Number(ids.ea), detectedAt: `${DAY}T06:10:00.000Z`, ...overrides });
  }

  async function detail(requestId: number): Promise<Record<string, unknown>> {
    const response = await get(`${REQUESTS}/${String(requestId)}`).expect(200);
    expectShape(schemaOf('/quality/inspection-requests/{inspectionRequestId}', 'get', 200), response.body);
    return response.body as Record<string, unknown>;
  }

  async function requestStatus(requestId: number): Promise<string> {
    return (await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(requestId) } })).status_code;
  }

  async function resultCount(requestId: number): Promise<number> {
    return prisma.inspection_result.count({ where: { inspection_request_id: BigInt(requestId) } });
  }

  async function lotStatuses(iqc: IqcLot): Promise<string[]> {
    const lots = await prisma.lot.findMany({ where: { inbound_lot_id: BigInt(iqc.inboundLotId) }, orderBy: { lot_no: 'asc' } });
    return lots.map((lot) => lot.status_code);
  }

  async function defectLot(resultId: number): Promise<bigint | null> {
    return (await prisma.defect_record.findFirstOrThrow({ where: { inspection_result_id: BigInt(resultId) } })).lot_id;
  }

  async function terminalToken(type: 'POP' | 'MOBILE'): Promise<string> {
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-${type}`, plant_id: ids.plant, terminal_type_code: type, status_code: 'RUNNING' },
    });
    return jwt.sign({ sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(ids.plant) });
  }

  async function makeMasters(): Promise<void> {
    const entity = await prisma.legal_entity.create({
      data: { legal_entity_code: `${PREFIX}-LE`, legal_entity_name: '결과목록법인', country_code: 'VN', timezone_code: TZ },
    });
    ids.unit = (await prisma.business_unit.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_code: `${PREFIX}-BU`, business_unit_name: '결과목록사업부' },
    })).business_unit_id;
    ids.plant = (await prisma.plant.create({
      data: { legal_entity_id: entity.legal_entity_id, business_unit_id: ids.unit, plant_code: `${PREFIX}-P`, plant_name: '결과목록공장', timezone_code: TZ },
    })).plant_id;
    // IQC 불량의 기본 공정은 입하 공장의 IQC 다(사용자 결정 2026-12-16).
    await ensureSystemProcess(prisma, ids.plant, 'IQC');
    ids.ea = (await prisma.uom.findFirstOrThrow({ where: { uom_code: 'EA' } })).uom_id;
    ids.item = (await prisma.item.create({
      data: { item_code: `${PREFIX}-A`, item_name: '결과목록자재', name_vi: 'Vật tư kết quả', item_type_code: 'RAW_MATERIAL', base_uom_id: ids.ea, lot_controlled: true, inspection_required: true },
    })).item_id;
    // 품목 전용 IQC 기준이 있어야 마감이 검사 요청(REQUESTED)을 세운다(#366(4e0ff033)) — 없으면 생략(SKIPPED).
    const itemPlan = await createItemInspectionPlan(prisma, ids.item, `${PREFIX}-IQC-A`);
    const itemVersion = await prisma.inspection_plan_version.findFirstOrThrow({ where: { inspection_plan_id: itemPlan } });
    ids.spec = await makeSpec(itemVersion.inspection_plan_version_id);
    ids.otherItem = (await prisma.item.create({
      data: { item_code: `${PREFIX}-X`, item_name: '결과목록기준용', item_type_code: 'RAW_MATERIAL', base_uom_id: ids.ea, lot_controlled: true, inspection_required: false },
    })).item_id;
    // IQC 불합격 사유는 상세 코드만 받는다(사용자 결정 2026-12-09) — 대분류를 세우고 그 아래에 둔다.
    const defectGroup = await prisma.defect_code.create({ data: { defect_code: `${PREFIX}-DEFG`, defect_name: '결과목록불량 대분류' } });
    ids.defectCode = (await prisma.defect_code.create({
      data: { defect_code: `${PREFIX}-DEF`, defect_name: '결과목록불량', parent_defect_code_id: defectGroup.defect_code_id },
    })).defect_code_id;
    const reasonGroup = await prisma.code_group.findFirstOrThrow({ where: { group_code: 'REINSPECTION_REASON' } });
    await prisma.code_value.create({ data: { code_group_id: reasonGroup.code_group_id, code: REASON, code_name: REASON_NAME } });
    // 의뢰에 걸린 기준이 «아닌» 항목 — 측정값으로 보내면 409 여야 한다.
    const plan = await prisma.inspection_plan.create({
      data: { inspection_plan_code: `${PREFIX}-PLAN`, inspection_plan_name: '결과목록기준', item_id: ids.otherItem, inspection_type_code: 'IQC' },
    });
    const version = await prisma.inspection_plan_version.create({
      data: { inspection_plan_id: plan.inspection_plan_id, plan_version: 1, effective_from: new Date('2026-01-01T00:00:00.000Z'),
        sampling_method_code: 'FULL', inspection_frequency_code: 'EVERY_LOT', status_code: 'DRAFT' },
    });
    ids.otherSpec = await makeSpec(version.inspection_plan_version_id);
  }

  async function makeSpec(versionId: bigint): Promise<bigint> {
    return (await prisma.inspection_item_spec.create({
      data: { inspection_plan_version_id: versionId, sequence_no: 1, inspection_item_code: 'LEN', inspection_item_name: '길이', data_type_code: 'NUMERIC', uom_id: ids.ea },
    })).inspection_item_spec_id;
  }

  async function makeUser(suffix: string, permissions: string[], withWorker: boolean): Promise<string> {
    const user = await prisma.app_user.create({ data: { login_id: `${PREFIX}-${suffix}`, user_name: `${PREFIX} ${suffix}`, status_code: 'EMPLOYED' } });
    const role = await prisma.role.create({ data: { role_code: `${PREFIX}_${suffix}`, role_name: `${PREFIX} ${suffix}` } });
    await prisma.role_permission.createMany({ data: permissions.map((permission_code) => ({ role_id: role.role_id, permission_code })) });
    await prisma.user_role.create({ data: { app_user_id: user.app_user_id, role_id: role.role_id } });
    if (withWorker) {
      ids.user = user.app_user_id;
      await prisma.worker.create({
        data: { worker_no: WORKER_NO, worker_name: '결과목록검사자', business_unit_id: ids.unit, plant_id: ids.plant, app_user_id: user.app_user_id, status_code: 'EMPLOYED' },
      });
    }
    return `${SESSION_COOKIE}=${jwt.sign({ sub: Number(user.app_user_id), typ: TOKEN_TYPE.SESSION })}`;
  }

  async function cleanup(): Promise<void> {
    const plants = `SELECT plant_id FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`;
    const items = `SELECT item_id FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`;
    const lots = `SELECT lot_id FROM trace.lot WHERE plant_id IN (${plants})`;
    const inboundLots = `SELECT inbound_lot_id FROM trace.inbound_lot WHERE plant_id IN (${plants})`;
    const receipts = `SELECT inbound_receipt_id FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`;
    const requests = `SELECT inspection_request_id FROM quality.inspection_request WHERE item_id IN (${items})`;
    const results = `SELECT inspection_result_id FROM quality.inspection_result WHERE inspection_request_id IN (${requests})`;
    const defects = `SELECT defect_record_id FROM quality.defect_record WHERE defect_code_id IN (SELECT defect_code_id FROM quality.defect_code WHERE defect_code LIKE '${PREFIX}%')`;
    const events = `SELECT notification_event_id FROM app.notification_event
      WHERE (aggregate_type_code = 'INBOUND_RECEIPT' AND aggregate_id IN (${receipts}))
         OR (aggregate_type_code = 'INSPECTION_REQUEST' AND aggregate_id IN (${requests}))
         OR (aggregate_type_code = 'LOT' AND aggregate_id IN (${lots}))`;
    const users = `SELECT app_user_id FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`;
    const roles = `SELECT role_id FROM app.role WHERE role_code LIKE '${PREFIX}%'`;
    const keyList = [...keys].map((key) => `'${key}'`).join(',');
    for (const sql of [
      `DELETE FROM app.zalo_delivery WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.notification WHERE notification_event_id IN (${events})`,
      `DELETE FROM app.notification_event WHERE notification_event_id IN (${events})`,
      `DELETE FROM quality.repair_result WHERE defect_record_id IN (${defects})`,
      `DELETE FROM quality.defect_record WHERE defect_record_id IN (${defects})`,
      `DELETE FROM quality.nonconformance_lot WHERE lot_id IN (${lots})`,
      `DELETE FROM quality.nonconformance WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_measurement WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.inspection_result_lot WHERE inspection_result_id IN (${results})`,
      `DELETE FROM quality.lot_four_m_change WHERE lot_id IN (${lots})`,
      `DELETE FROM quality.inspection_result WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.inspection_request_event WHERE inspection_request_id IN (${requests})`,
      `DELETE FROM quality.inspection_request WHERE item_id IN (${items})`,
      `DELETE FROM quality.inspection_item_spec WHERE inspection_plan_version_id IN (SELECT inspection_plan_version_id FROM quality.inspection_plan_version WHERE inspection_plan_id IN (SELECT inspection_plan_id FROM quality.inspection_plan WHERE inspection_plan_code LIKE '${PREFIX}%'))`,
      `DELETE FROM quality.inspection_plan_version WHERE inspection_plan_id IN (SELECT inspection_plan_id FROM quality.inspection_plan WHERE inspection_plan_code LIKE '${PREFIX}%')`,
      `DELETE FROM quality.inspection_plan WHERE inspection_plan_code LIKE '${PREFIX}%'`,
      `DELETE FROM quality.defect_code WHERE defect_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.code_value WHERE code LIKE '${PREFIX}%'`,
      `DELETE FROM trace.inbound_lot_event WHERE inbound_lot_id IN (${inboundLots})`,
      `DELETE FROM trace.lot_lifecycle_history WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_status_event WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_hold WHERE lot_id IN (${lots})`,
      `DELETE FROM trace.lot_external_identifier WHERE lot_id IN (${lots})`,
      `UPDATE logistics.inbound_receipt_line SET lot_id = NULL WHERE inbound_receipt_id IN (${receipts})`,
      `DELETE FROM trace.lot WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.inbound_lot WHERE plant_id IN (${plants})`,
      `DELETE FROM logistics.inbound_receipt_po_allocation WHERE inbound_receipt_line_id IN (SELECT inbound_receipt_line_id FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts}))`,
      `DELETE FROM logistics.inbound_receipt_line WHERE inbound_receipt_id IN (${receipts})`,
      `DELETE FROM logistics.inbound_receipt WHERE plant_id IN (${plants})`,
      `DELETE FROM trace.material_lot_batch WHERE plant_id IN (${plants})`,
      `DELETE FROM audit.audit_event WHERE terminal_id IN (SELECT terminal_id FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%')`,
      `DELETE FROM mdm.terminal WHERE terminal_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.worker WHERE worker_no LIKE '${PREFIX}%'`,
      ...(keyList === '' ? [] : [`DELETE FROM app.idempotency_record WHERE idempotency_key IN (${keyList})`]),
      `DELETE FROM app.idempotency_record WHERE app_user_id IN (${users})`,
      `DELETE FROM app.user_role WHERE app_user_id IN (${users})`,
      `DELETE FROM app.role_permission WHERE role_id IN (${roles})`,
      `DELETE FROM app.role WHERE role_code LIKE '${PREFIX}%'`,
      `DELETE FROM app.app_user WHERE login_id LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.partner WHERE partner_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.item WHERE item_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.process WHERE plant_id IN (${plants})`,
      `DELETE FROM mdm.plant WHERE plant_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.business_unit WHERE business_unit_code LIKE '${PREFIX}%'`,
      `DELETE FROM mdm.legal_entity WHERE legal_entity_code LIKE '${PREFIX}%'`,
    ]) {
      await prisma.$executeRawUnsafe(sql);
    }
  }
});
