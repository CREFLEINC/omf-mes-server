/**
 * 생산 창고에서 미리 한 OQC 합격을 출하 OQC 합격으로 인정한다(사용자 결정 2026-12-16).
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { MadeRequest, ShipmentSimplifiedFixture } from './support/shipment-simplified-fixture';

/** 켜면 「OQC 합격 LOT 만 피킹」(omf-all-around#518) 전에 피킹한 것처럼 관문을 지난다. */
let mockGateOff = false;
jest.mock('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate', () => {
  const actual = jest.requireActual<typeof import('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate')>('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate');
  return {
    ...actual,
    assertLotOqcBeforePick: (...args: Parameters<typeof actual.assertLotOqcBeforePick>) =>
      (mockGateOff ? Promise.resolve() : actual.assertLotOqcBeforePick(...args)),
  };
});

describe('생산 창고 OQC 와 출하 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
    const plan = await prisma.inspection_plan.create({ data: {
      inspection_plan_code: `${f.run}-SHP`, inspection_plan_name: '선검사', inspection_type_code: 'OQC', item_id: f.ids.itemA,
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

  const judge = (lotId: number, overallJudgmentCode: string) =>
    f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), f.pop).send({
      lotId, overallJudgmentCode, inspectedAt: '2026-11-17T03:00:00.000Z', reinspectionReasonCode: 'REMEASURE',
    }).expect(201);

  async function makeLot(judgments: string[], qty = 25, parent?: number) {
    const lot = await f.lot({ balances: [{ warehouse: 'wh1', qty }] });
    await prisma.lot.update({
      where: { lot_id: BigInt(lot.lotId) },
      data: { lot_type_code: 'PRODUCTION', ...(parent === undefined ? {} : { parent_lot_id: BigInt(parent) }) },
    });
    for (const judgment of judgments) await judge(lot.lotId, judgment);
    return lot;
  }
  async function picked(lotIds: number[], allocated = 25 * lotIds.length): Promise<MadeRequest> {
    const made = await f.request([{ allocated }]);
    for (const lotId of lotIds) await f.pickLot(made, 0, { lotId }).expect(200);
    return made;
  }
  /** 관문이 생기기 전에 피킹된 LOT — 미검사여도 피킹돼 있다. */
  async function pickedBefore(...args: Parameters<typeof picked>): Promise<MadeRequest> {
    mockGateOff = true;
    try { return await picked(...args); } finally { mockGateOff = false; }
  }
  const statuses = async (made: MadeRequest) => (await f.lotsOf(made)).map((lot) => lot.oqcLotStatus);
  const isReady = async (made: MadeRequest): Promise<boolean> => {
    const { body } = await f.asTerminal(f.http().get('/api/logistics/shipment-requests')
      .query({ q: made.requestNo, completionReadyOnly: true, shipDateFrom: '2026-11-18', shipDateTo: '2026-11-18' }), f.pop).expect(200);
    return body.items.length === 1;
  };

  it('미리 합격한 LOT 만 피킹하면 출하 OQC 없이 출하가 완료된다', async () => {
    const lot = await makeLot(['HELD', 'ACCEPTED']);
    const made = await picked([lot.lotId]);

    const result = await prisma.inspection_result.findFirstOrThrow({
      where: { inspection_request: { lot_id: BigInt(lot.lotId) } }, orderBy: { inspection_round: 'desc' },
    });
    expect((await f.lotsOf(made))[0]).toMatchObject({
      oqcLotStatus: 'ACCEPTED', oqcResult: { sourceCode: 'LOT', inspectionResultId: Number(result.inspection_result_id), round: 2 },
    });
    const { body: detail } = await f.asTerminal(f.http().get(`/api/quality/inspection-requests/${made.oqcRequestIds.A}`), f.pop).expect(200);
    expect(detail.lotJudgments).toEqual([expect.objectContaining({
      lotId: lot.lotId, judgmentCode: 'ACCEPTED', sourceCode: 'LOT', resultId: Number(result.inspection_result_id), resultSeqNo: null,
    })]);
    expect(await isReady(made)).toBe(true);

    await f.complete(made).expect(200);

    const request = await prisma.inspection_request.findUniqueOrThrow({ where: { inspection_request_id: BigInt(made.oqcRequestIds.A) } });
    expect([request.status_code, request.overall_judgment_code]).toEqual(['COMPLETED', 'ACCEPTED']);
    expect(await statuses(made)).toEqual(['ACCEPTED']);
  });

  it('합격한 뒤 나눈 LOT 도 합격이고, 나눈 뒤에 원래 LOT 이 받은 합격은 잇지 않는다', async () => {
    const accepted = await makeLot(['ACCEPTED']);
    const child = await makeLot([], 25, accepted.lotId);
    const unchecked = await makeLot([]);
    const early = await makeLot([], 25, unchecked.lotId);
    await judge(unchecked.lotId, 'ACCEPTED');
    const inherited = await picked([child.lotId]);
    const notInherited = await pickedBefore([early.lotId]);

    expect([await statuses(inherited), await isReady(inherited)]).toEqual([['ACCEPTED'], true]);
    expect([await statuses(notInherited), await isReady(notInherited)]).toEqual([['NOT_INSPECTED'], false]);
  });

  it('미리 합격한 LOT 과 검사하지 않은 LOT 이 섞이면 검사하지 않은 LOT 만 출하 OQC 를 기다린다', async () => {
    const accepted = await makeLot(['ACCEPTED']);
    const unchecked = await makeLot([]);
    const made = await pickedBefore([accepted.lotId, unchecked.lotId]);

    expect([await statuses(made), await isReady(made)]).toEqual([['ACCEPTED', 'NOT_INSPECTED'], false]);
    expect((await f.complete(made).expect(409)).body.code).toBe('COMPLETION_BLOCKED');

    await f.oqcResult(made.oqcRequestIds.A, { matchedLotIds: [unchecked.lotId], overallJudgmentCode: 'ACCEPTED' }).expect(201);
    expect(await isReady(made)).toBe(true);
    await f.complete(made).expect(200);
  });

  it('헤더 OQC 의뢰가 없는 지시서(생산 LOT OQC 를 받는 품목)는 피킹한 LOT 의 마지막 판정만 본다 — 합격이면 완료 · 판정이 없으면 막힌다', async () => {
    const accepted = await makeLot(['ACCEPTED']);
    const unchecked = await makeLot([]);
    const ok = await picked([accepted.lotId]);
    const none = await pickedBefore([unchecked.lotId]);
    await prisma.inspection_request.deleteMany({ where: { target_type_code: 'SHIPMENT_REQUEST', target_id: { in: [ok, none].map((row) => BigInt(row.requestId)) } } });

    expect([await isReady(ok), await isReady(none)]).toEqual([true, false]);
    await f.complete(ok).expect(200);
    expect((await f.complete(none).expect(409)).body.code).toBe('COMPLETION_BLOCKED');
  });

  /** omf-all-around#518 — 헤더 의뢰가 없으면(생산 LOT OQC 를 받는 품목) 피킹한 뒤 판정할 길이 없다. */
  describe.each([['공장 지시서', false], ['줄 출고 창고 지시서', true]])('OQC 전 피킹 막기 — %s', (_name, byWarehouse) => {
    // POP 완료는 단말 공장의 사업부로 지시서를 찾는다.
    const plantUnit = (business_unit_id: bigint | null) => prisma.plant.update({ where: { plant_id: f.ids.plant }, data: { business_unit_id } });
    beforeAll(() => plantUnit(f.ids.unit));
    afterAll(() => plantUnit(null));
    const lotOnly = async (headerStatus?: 'CANCELLED' | 'SKIPPED' | 'REQUESTED', inspection = true): Promise<MadeRequest> => {
      const made = await f.request([{ allocated: 25, inspection }]);
      const header = { target_type_code: 'SHIPMENT_REQUEST', target_id: BigInt(made.requestId) };
      if (headerStatus === undefined) await prisma.inspection_request.deleteMany({ where: header });
      else await prisma.inspection_request.updateMany({ where: header, data: { status_code: headerStatus, ...(headerStatus === 'SKIPPED' ? { skip_basis_code: 'DEFAULT' } : {}) } });
      if (byWarehouse) {
        await prisma.shipment_request.update({ where: { shipment_request_id: BigInt(made.requestId) }, data: { fulfillment_plant_id: null, business_unit_id: f.ids.unit } });
        await prisma.shipment_request_line.update({ where: { shipment_request_line_id: BigInt(made.lineIds[0]) }, data: { warehouse_id: f.ids.wh1 } });
      }
      return made;
    };

    const listed = async (made: MadeRequest, session = f.pda): Promise<boolean> => {
      const { body } = await f.asTerminal(f.http().get('/api/logistics/shipment-requests')
        .query({ q: made.requestNo, shipDateFrom: '2026-11-18', shipDateTo: '2026-11-18' }), session).expect(200);
      return body.items.length === 1;
    };
    /** 앞 검사가 남긴 재고가 목록을 바꾸지 않게 이 품목 재고를 비운다. */
    const emptyStock = () =>
      prisma.inventory_balance.updateMany({ where: { item_id: f.ids.itemA, picked_qty: 0, reserved_qty: 0 }, data: { on_hand_qty: 0 } });

    it('미검사 LOT 은 409 LOT_OQC_NOT_PASSED 이고 예약이 없다 — OQC 에 합격하면 피킹하고 출하까지 완료된다', async () => {
      const lot = await makeLot([]);
      const made = await lotOnly();

      const { body } = await f.pickLot(made, 0, { lotId: lot.lotId }).expect(409);
      expect(body).toMatchObject({ code: 'LOT_OQC_NOT_PASSED', message: 'OQC 합격 전인 LOT 은 피킹할 수 없습니다. OQC 판정을 먼저 하세요.' });
      expect(await prisma.inventory_reservation.count({ where: { lot_id: BigInt(lot.lotId) } })).toBe(0);

      await judge(lot.lotId, 'ACCEPTED');
      await f.pickLot(made, 0, { lotId: lot.lotId }).expect(200);
      await f.complete(made).expect(200);
    });

    it('PDA 피킹 목록은 집을 OQC 합격 LOT 이 생길 때까지 지시서를 숨기고, 피킹한 뒤에는 계속 보인다 — POP 목록은 그대로다', async () => {
      const made = await lotOnly();
      await emptyStock();
      const lot = await makeLot([]);
      expect([await listed(made), await listed(made, f.pop)]).toEqual([false, true]);

      await judge(lot.lotId, 'HELD');
      expect(await listed(made)).toBe(false);
      await judge(lot.lotId, 'ACCEPTED');
      expect(await listed(made)).toBe(true);

      await f.pickLot(made, 0, { lotId: lot.lotId }).expect(200);
      expect(await listed(made)).toBe(true);
    });

    it('「자동 의뢰」를 끈 품목(지시서에 출하 OQC 의뢰가 있고 LOT 에는 없다)도 합격 전에는 숨기고 막는다 — LOT 을 먼저 합격시키면 출하까지 완료된다', async () => {
      const made = await lotOnly('REQUESTED');
      await emptyStock();
      const lot = await makeLot([]);
      expect(await prisma.inspection_request.count({ where: { lot_id: BigInt(lot.lotId) } })).toBe(0);
      expect(await listed(made)).toBe(false);
      expect((await f.pickLot(made, 0, { lotId: lot.lotId }).expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');

      await judge(lot.lotId, 'ACCEPTED');
      expect(await listed(made)).toBe(true);
      await f.pickLot(made, 0, { lotId: lot.lotId }).expect(200);
      await f.complete(made).expect(200);
    });

    it('생략으로 만든 지시서라도 LOT 자신의 OQC 의뢰가 판정을 기다리면 숨기고 막는다', async () => {
      const made = await lotOnly('SKIPPED');
      await emptyStock();
      const lot = await makeLot([]);
      expect(await listed(made)).toBe(true);
      await prisma.inspection_request.create({ data: {
        inspection_request_no: `${f.run}-LQ-${lot.lotId}`, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: BigInt(lot.lotId),
        lot_id: BigInt(lot.lotId), item_id: f.ids.itemA, target_qty: 25, uom_id: f.ids.uom, status_code: 'REQUESTED', requested_at: new Date(),
      } });
      expect(await listed(made)).toBe(false);
      expect((await f.pickLot(made, 0, { lotId: lot.lotId }).expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');
      await judge(lot.lotId, 'ACCEPTED');
      expect(await listed(made)).toBe(true);
      await f.pickLot(made, 0, { lotId: lot.lotId }).expect(200);
    });

    it('마지막 OQC 가 불합격이면 LOT 이 정상으로 돌아와도 막는다(생략 지시서도) · 취소된 헤더 의뢰는 없는 것과 같다', async () => {
      await emptyStock();
      const lot = await makeLot(['REJECTED']);
      await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { status_code: 'NORMAL' } });
      await prisma.lot_hold.updateMany({ where: { lot_id: BigInt(lot.lotId), released_at: null }, data: { released_at: new Date() } });

      for (const made of [await lotOnly('CANCELLED'), await lotOnly('SKIPPED')]) {
        expect(await listed(made)).toBe(false);
        expect((await f.pickLot(made, 0, { lotId: lot.lotId }).expect(409)).body.code).toBe('LOT_OQC_NOT_PASSED');
      }
    });

    it('OQC 생략 지시서와 검사 불필요 줄은 미검사 LOT 도 피킹하고 출하까지 완료된다', async () => {
      await emptyStock();
      for (const made of [await lotOnly('SKIPPED'), await lotOnly(undefined, false)]) {
        expect(await listed(made)).toBe(true);
        await f.pickLot(made, 0, { lotId: (await makeLot([])).lotId }).expect(200);
        await f.complete(made).expect(200);
      }
    });
  });

  it('이 지시서의 출하 OQC 결과가 있으면 미리 한 합격보다 우선한다', async () => {
    const lot = await makeLot(['ACCEPTED']);
    const made = await picked([lot.lotId]);
    await f.oqcResult(made.oqcRequestIds.A, { matchedLotIds: [lot.lotId], overallJudgmentCode: 'REJECTED' }).expect(201);

    expect((await f.lotsOf(made))[0]).toMatchObject({ oqcLotStatus: 'REJECTED', oqcResult: { sourceCode: 'SHIPMENT' } });
    expect(await isReady(made)).toBe(false);
  });

  it('출하 OQC 결과에 판정을 아직 고르지 않았으면 미리 한 합격으로 넘기지 않는다', async () => {
    const lot = await makeLot(['ACCEPTED']);
    const made = await picked([lot.lotId]);
    const { body } = await f.oqcResult(made.oqcRequestIds.A, { matchedLotIds: [lot.lotId], overallJudgmentCode: 'ACCEPTED' }).expect(201);
    await prisma.inspection_result.update({ where: { inspection_result_id: BigInt(body.inspectionResultId) }, data: { overall_judgment_code: null } });

    expect([await statuses(made), await isReady(made)]).toEqual([['NOT_INSPECTED'], false]);
  });

  it('미리 한 OQC 가 불합격이면 LOT 이 정상으로 돌아와도 출하 OQC 를 받아야 한다', async () => {
    const lot = await makeLot(['REJECTED']);
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { status_code: 'NORMAL' } });
    const made = await pickedBefore([lot.lotId]);

    expect([await statuses(made), await isReady(made)]).toEqual([['NOT_INSPECTED'], false]);
  });

  describe('라벨 발행 판단(shippingInspectionStatusCode · oqcPassed)', () => {
    const rollup = async (made: MadeRequest) =>
      (await f.asSession(f.http().get(`/api/logistics/shipment-requests/${made.requestId}`)).expect(200)).body.shippingInspectionStatusCode;

    it('LOT 이 모두 미리 합격했을 때만 통과다 — 나눈 LOT 은 원래 LOT 의 합격을 잇고, 뺀 LOT 은 보지 않는다', async () => {
      const accepted = await makeLot(['ACCEPTED']);
      const child = await makeLot([], 25, accepted.lotId);
      const unchecked = await makeLot([]);
      const made = await pickedBefore([accepted.lotId, child.lotId, unchecked.lotId], 100);
      expect(await rollup(made)).toBe('PENDING');

      const row = (await f.lotsOf(made)).find((lot) => lot.lotId === unchecked.lotId);
      await f.unpickLot(row?.shipmentRequestLotId ?? 0).expect(200);
      expect(await rollup(made)).toBe('PASSED');
    });

    it('LOT 하나를 빼고 완료한 출하도 배분이 oqcPassed 다', async () => {
      const unchecked = await makeLot([]);
      const accepted = await makeLot(['ACCEPTED']);
      const made = await pickedBefore([unchecked.lotId]);
      await f.unpickLot((await f.lotsOf(made))[0].shipmentRequestLotId).expect(200);
      await f.pickLot(made, 0, { lotId: accepted.lotId }).expect(200);
      const { body: done } = await f.complete(made).expect(200);

      const { body } = await f.shipment(done.shipmentId);
      const allocations = (body.lines as { allocations: { oqcPassed: boolean }[] }[]).flatMap((line) => line.allocations);
      expect(allocations.map((allocation) => allocation.oqcPassed)).toEqual([true]);
    });
  });

  it('OQC 대기 목록은 미리 한 합격만으로 검사할 것이 없어진 의뢰만 뺀다', async () => {
    const lots = [];
    for (let index = 0; index < 4; index += 1) lots.push((await makeLot(['ACCEPTED'])).lotId);
    const unchecked = await makeLot([]);
    const cleared = await picked([lots[0]]);
    const short = await picked([lots[1]], 50);
    const mixed = await pickedBefore([lots[2], unchecked.lotId]);
    const judged = await picked([lots[3]]);
    await f.oqcResult(judged.oqcRequestIds.A, { matchedLotIds: [lots[3]], overallJudgmentCode: 'ACCEPTED' }).expect(201);
    const empty = await f.request([{ allocated: 25 }]);
    const all = [cleared, short, mixed, judged, empty];
    const listed = async (query: object) => {
      const { body } = await f.asTerminal(f.http().get('/api/quality/inspection-requests')
        .query({ inspectionTypeCode: 'OQC', q: `${f.run}-IRQ`, size: 200, ...query }), f.pop).expect(200);
      const ids = (body.items as { inspectionRequestId: number }[]).map((row) => row.inspectionRequestId);
      return all.map((made) => ids.includes(made.oqcRequestIds.A));
    };

    expect(await listed({ pendingOnly: true })).toEqual([false, true, true, true, true]);
    expect(await listed({})).toEqual([true, true, true, true, true]);
  });
});
