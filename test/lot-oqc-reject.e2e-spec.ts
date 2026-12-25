/**
 * 생산 창고 OQC 불합격(POP P-04-11 · 사용자 결정 2026-12-16) — LOT 불량 · 부적합 자동 생성 · 재작업 W/O 발행까지.
 * 출하 OQC 불합격 교체가 만드는 부적합도 같은 W/O 를 잇는지 함께 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { SS_PREFIX, ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';
import { ensureSystemProcess } from './support/system-process';
import { contractValidator } from './support/wip-lot-fixture';

// 이 스위트의 LOT 은 「OQC 합격 LOT 만 피킹」(omf-all-around#518) 전에 피킹된 것이다 — 그 뒤의 출하 OQC·교체·빼기·완료를 본다.
// 관문은 `lot-oqc-shipment` e2e 가 켜 둔 채 확인한다.
jest.mock('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate', () => ({
  ...jest.requireActual<object>('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate'),
  assertLotOqcBeforePick: () => Promise.resolve(),
}));

describe('생산 창고 OQC 불합격 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;
  let defectCodeId: number;
  let oqcProcessId: bigint;
  const validate = contractValidator('quality-03품질.json', 'POST /quality/lot-oqc-inspections', 201);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
    oqcProcessId = await ensureSystemProcess(prisma, f.ids.plant, 'OQC');
    const code = async (suffix: string, parentId: bigint | null) => (await prisma.defect_code.upsert({
      where: { defect_code: `${SS_PREFIX}-LOQ-${suffix}` }, update: {},
      create: { defect_code: `${SS_PREFIX}-LOQ-${suffix}`, defect_name: `선검사 ${suffix}`, parent_defect_code_id: parentId },
    })).defect_code_id;
    defectCodeId = Number(await code('01', await code('G', null)));
    const plan = await prisma.inspection_plan.create({ data: {
      inspection_plan_code: `${f.run}-REJ`, inspection_plan_name: '선검사', inspection_type_code: 'OQC', item_id: f.ids.itemA,
    } });
    await prisma.inspection_plan_version.create({ data: {
      inspection_plan_id: plan.inspection_plan_id, plan_version: 1, sampling_method_code: 'FULL', status_code: 'CONFIRMED',
      effective_from: new Date('2026-01-01T00:00:00.000Z'),
    } });
  }, 120_000);

  afterAll(async () => {
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_code: { startsWith: `${f.run}-` } }, data: { is_active: false } });
    await app.close();
  });

  async function makeLot(data: { parent_lot_id?: bigint; source_type_code?: string; source_id?: bigint } = {}): Promise<number> {
    const { lotId } = await f.lot({ balances: [{ warehouse: 'wh1', qty: 25 }, { warehouse: 'defect', qty: 5 }] });
    await prisma.lot.update({ where: { lot_id: BigInt(lotId) }, data: { lot_type_code: 'PRODUCTION', ...data } });
    return lotId;
  }
  const judge = (lotId: number, overallJudgmentCode: string, extra: Record<string, unknown> = {}) =>
    f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), f.pop)
      .send({ lotId, overallJudgmentCode, inspectedAt: '2026-12-16T03:00:00.000Z', ...extra });
  const nonconformancesOf = (lotId: number) => prisma.nonconformance.findMany({
    where: { nonconformance_lot: { some: { lot_id: BigInt(lotId) } } }, include: { nonconformance_lot: true },
  });
  const post = (path: string, version: number, body: object) =>
    f.asSession(f.http().post(`/api/quality/nonconformances/${path}`).set('Idempotency-Key', randomUUID()).set('If-Match', String(version))).send(body);

  /** 부적합을 전량 처분한다. 처분이 판을 하나 올린다. */
  async function dispose(lotId: number, dispositionTypeCode: string) {
    const [nc] = await nonconformancesOf(lotId);
    await post(`${nc.nonconformance_id}/disposition-decisions`, nc.version_no, {
      dispositionTypeCode, decisionQty: Number(nc.nonconformance_lot[0].affected_qty), uomId: Number(f.ids.uom), reason: '선검사 불합격',
    }).expect(201);
    return nc;
  }

  async function issueRework(lotId: number) {
    const nc = await dispose(lotId, 'REWORK');
    const { body } = await post(`${nc.nonconformance_id}:issue-rework-work-order`, nc.version_no + 1, {
      routingOperationId: Number(f.ids.routingOperation), orderQty: 25,
    }).expect(201);
    return prisma.work_order.findUniqueOrThrow({ where: { work_order_id: BigInt(body.workOrderId) } });
  }

  it('불합격하면 LOT 은 불량이 되고, 사유가 이어진 처분 대기 부적합 하나가 LOT 을 만든 W/O 로 선다', async () => {
    const lotId = await makeLot();
    const { body } = await judge(lotId, 'REJECTED', { defects: [{ defectCodeId, defectQty: 3, defectDescription: '긁힘' }] }).expect(201);

    expect(validate(body)).toBe(true);
    expect(body).toMatchObject({ overallJudgmentCode: 'REJECTED', lotStatusCode: 'DEFECTIVE' });
    const result = await prisma.inspection_result.findUniqueOrThrow({
      where: { inspection_result_id: BigInt(body.inspectionResultId) }, include: { defect_record: true },
    });
    expect([Number(result.inspected_qty), Number(result.accepted_qty), Number(result.rejected_qty), Number(result.held_qty)]).toEqual([25, 0, 25, 0]);
    expect(result.defect_record).toHaveLength(1);
    expect(result.defect_record[0]).toMatchObject({
      source_type_code: 'OQC', detection_process_id: oqcProcessId, lot_id: BigInt(lotId), worker_id: f.pop.workerId,
    });
    const [nc, ...rest] = await nonconformancesOf(lotId);
    expect(rest).toEqual([]);
    expect(nc).toMatchObject({
      nonconformance_no: body.nonconformanceNo, status_code: 'PENDING_DECISION', work_order_id: f.ids.workOrder,
      inspection_request_id: BigInt(body.inspectionRequestId), inspection_result_id: BigInt(body.inspectionResultId),
    });
    expect(nc.description).toContain('긁힘');
    expect(Number(nc.nonconformance_lot[0].affected_qty)).toBe(25);
  });

  it('재작업으로 처분하면 재작업 W/O 를 발행할 수 있고, 재작업을 마치기 전에는 OQC 를 다시 할 수 없다', async () => {
    const lotId = await makeLot();
    await judge(lotId, 'REJECTED').expect(201);

    const workOrder = await issueRework(lotId);

    expect(workOrder).toMatchObject({ work_order_type_code: 'REWORK', rework_source_lot_id: BigInt(lotId) });
    const refused = await judge(lotId, 'ACCEPTED', { reinspectionReasonCode: 'REMEASURE' }).expect(409);
    expect(refused.body.code).toBe('REWORK_NOT_DONE');
  });

  it('나눈 LOT 이 불합격해도 원래 LOT 의 W/O 로 재작업 W/O 를 발행한다', async () => {
    const root = await makeLot();
    const child = await makeLot({ parent_lot_id: BigInt(root), source_type_code: 'LOT_SPLIT', source_id: BigInt(root) });
    await judge(child, 'REJECTED').expect(201);

    expect((await nonconformancesOf(child))[0].work_order_id).toBe(f.ids.workOrder);
    expect((await issueRework(child)).rework_source_lot_id).toBe(BigInt(child));
  });

  it('정상으로 처분된 LOT 은 재검 사유를 실어 다시 합격할 수 있다 · 부적합을 새로 만들지 않는다', async () => {
    const lotId = await makeLot();
    await judge(lotId, 'REJECTED').expect(201);
    await dispose(lotId, 'NORMAL');

    await judge(lotId, 'ACCEPTED').expect(400);
    expect((await judge(lotId, 'ACCEPTED', { reinspectionReasonCode: 'REMEASURE' }).expect(201)).body)
      .toMatchObject({ round: 2, lotStatusCode: 'NORMAL', nonconformanceNo: null });
    expect(await nonconformancesOf(lotId)).toHaveLength(1);
  });

  it.each(['ACCEPTED', 'HELD'])('%s 판정에서 발견한 불량도 기록으로 남고 부적합은 서지 않는다', async (judgment) => {
    const lotId = await makeLot();
    const { body } = await judge(lotId, judgment, { defects: [{ defectCodeId, defectQty: 1 }] }).expect(201);
    expect(await prisma.defect_record.findMany({ where: { inspection_result_id: BigInt(body.inspectionResultId) }, select: { lot_id: true, source_type_code: true } }))
      .toEqual([{ lot_id: BigInt(lotId), source_type_code: 'OQC' }]);
    expect(await nonconformancesOf(lotId)).toEqual([]);
  });

  it('출하 OQC 불합격 LOT 을 교체해 생긴 부적합으로도 재작업 W/O 를 발행한다', async () => {
    const made = await f.request([{ allocated: 25 }]);
    const lotId = await makeLot();
    await f.pickLot(made, 0, { lotId }).expect(200);
    await f.oqcResult(made.oqcRequestIds.A, { matchedLotIds: [lotId], overallJudgmentCode: 'REJECTED' }).expect(201);
    const [picked] = await f.lotsOf(made);
    await f.replaceLot(picked.shipmentRequestLotId).expect(200);

    expect((await issueRework(lotId)).rework_source_lot_id).toBe(BigInt(lotId));
  });
});
