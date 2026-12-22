/**
 * 생산 창고 OQC 스캔 조회(POP P-04-11 · 사용자 결정 2026-12-16) — `GET /quality/lot-oqc-inspections:lookup`.
 * 바탕(공장·창고·품목·단말)은 출하 단순화 픽스처를 쓴다. 판정 행은 여기서 직접 넣는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { ShipmentSimplifiedFixture, TerminalSession } from './support/shipment-simplified-fixture';
import { contractValidator } from './support/wip-lot-fixture';

// 이 스위트의 LOT 은 「OQC 합격 LOT 만 피킹」(omf-all-around#518) 전에 피킹된 것이다 — 그 뒤의 출하 OQC·교체·빼기·완료를 본다.
// 관문은 `lot-oqc-shipment` e2e 가 켜 둔 채 확인한다.
jest.mock('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate', () => ({
  ...jest.requireActual<object>('../src/logistics/shipment-request/shipment-lot-pick-oqc-gate'),
  assertLotOqcBeforePick: () => Promise.resolve(),
}));

describe('생산 창고 OQC 스캔 조회 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let f: ShipmentSimplifiedFixture;
  let planVersionId: bigint;
  const validate = contractValidator('quality-03품질.json', 'GET /quality/lot-oqc-inspections:lookup');

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    f = new ShipmentSimplifiedFixture(app, prisma);
    await f.setup();
    planVersionId = await oqcPlan('OQC1');
  }, 120_000);

  afterAll(async () => {
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_code: { startsWith: `${f.run}-` } }, data: { is_active: false } });
    await app.close();
  });

  async function oqcPlan(code: string, type = 'OQC'): Promise<bigint> {
    const plan = await prisma.inspection_plan.create({ data: {
      inspection_plan_code: `${f.run}-${code}`, inspection_plan_name: code, inspection_type_code: type, item_id: f.ids.itemA,
      inspection_plan_version: { create: { plan_version: 1, sampling_method_code: 'FULL', effective_from: new Date('2026-01-01T00:00:00.000Z'), status_code: 'CONFIRMED' } },
    }, include: { inspection_plan_version: true } });
    return plan.inspection_plan_version[0].inspection_plan_version_id;
  }

  async function judge(lotId: number, ...judgments: string[]): Promise<void> {
    const requestRow = await prisma.inspection_request.create({ data: {
      inspection_request_no: `IRQ-${randomUUID()}`, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: BigInt(lotId), lot_id: BigInt(lotId),
      item_id: f.ids.itemA, target_qty: 10, uom_id: f.ids.uom, status_code: 'COMPLETED', requested_at: new Date(),
    } });
    for (const [index, judgment] of judgments.entries()) {
      await prisma.inspection_result.create({ data: {
        inspection_result_no: `IRS-${randomUUID()}`, inspection_request_id: requestRow.inspection_request_id, inspection_round: index + 1,
        inspected_qty: 10, accepted_qty: judgment === 'ACCEPTED' ? 10 : 0, rejected_qty: judgment === 'REJECTED' ? 10 : 0, held_qty: judgment === 'HELD' ? 10 : 0,
        uom_id: f.ids.uom, overall_judgment_code: judgment, inspector_id: f.pop.workerId, inspected_at: new Date(), confirmed_at: new Date(),
        status_code: 'CONFIRMED', idempotency_key: randomUUID(),
      } });
    }
  }

  /** 픽스처의 LOT 유형은 시드에 없는 값이라 실제 유형으로 바꾼다. */
  async function makeLot(spec: Parameters<ShipmentSimplifiedFixture['lot']>[0], type = 'PRODUCTION') {
    const lot = await f.lot(spec);
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: type } });
    return lot;
  }

  const scan = (lotNo: string, session: TerminalSession = f.pop) =>
    f.asTerminal(f.http().get('/api/quality/lot-oqc-inspections:lookup').query({ lotNo }), session);
  async function look(lotNo: string) {
    const { body } = await scan(lotNo).expect(200);
    expect(validate(body)).toBe(true);
    return body as { receivableQty: number; blockedCode: string | null; lastJudgment: { judgmentCode: string; round: number; lotNo: string } | null; stocks: unknown[]; inspectionPlanVersionId: number | null };
  }
  const stocked = (status?: string) => makeLot({ balances: [{ warehouse: 'wh1', qty: 40 }], status });

  it('출하작업지시가 없어도 제품 창고 LOT 은 판정할 수 있다 — 재고는 창고마다 합치고 불량창고 몫은 뺀다', async () => {
    const lot = await makeLot({ balances: [
      { warehouse: 'wh1', location: 'loc1a', qty: 10 }, { warehouse: 'wh1', location: 'loc1b', qty: 15 },
      { warehouse: 'wh2', qty: 20 }, { warehouse: 'defect', qty: 5 },
    ] });

    expect(await look(lot.lotNo)).toMatchObject({
      blockedCode: null, lastJudgment: null, inspectionPlanVersionId: Number(planVersionId),
      stocks: [{ warehouseId: Number(f.ids.wh1), qty: 25 }, { warehouseId: Number(f.ids.wh2), qty: 20 }],
    });
  });

  it('PQC 판정 전인 LOT 은 PQC_PENDING · OQC 보류로 검사 대기가 된 LOT 은 다시 판정할 수 있다', async () => {
    const waiting = await stocked('INSPECTION_PENDING');
    const held = await stocked('INSPECTION_PENDING');
    await judge(held.lotId, 'HELD');

    expect((await look(waiting.lotNo)).blockedCode).toBe('PQC_PENDING');
    expect(await look(held.lotNo)).toMatchObject({ blockedCode: null, lastJudgment: { judgmentCode: 'HELD' } });
  });

  it('불량 LOT 과 불합격 뒤 재작업 처분 없이 검사 대기가 된 LOT 은 LOT_DEFECTIVE 다', async () => {
    const defective = await stocked('DEFECTIVE');
    const reworking = await stocked('INSPECTION_PENDING');
    await judge(reworking.lotId, 'ACCEPTED', 'REJECTED');

    expect((await look(defective.lotNo)).blockedCode).toBe('LOT_DEFECTIVE');
    expect(await look(reworking.lotNo)).toMatchObject({ blockedCode: 'LOT_DEFECTIVE', lastJudgment: { judgmentCode: 'REJECTED', round: 2 } });
  });

  it('열린 보류 LOT_ON_HOLD · 출하 피킹됨 LOT_ALREADY_PICKED · 불량창고에만 있거나 이동 중이면 NO_STOCK', async () => {
    const held = await stocked();
    await prisma.lot_hold.create({ data: {
      lot_id: BigInt(held.lotId), reason_code: 'SSE2E-HOLD', status_code: 'HELD', held_by: f.ids.userId, held_at: new Date(),
    } });
    const picked = await stocked();
    await f.pickLot(await f.request([{ allocated: 40 }]), 0, { lotId: picked.lotId }).expect(200);
    const inDefect = await makeLot({ balances: [{ warehouse: 'defect', qty: 5 }] });
    const moving = await stocked();
    await prisma.inventory_balance.updateMany({ where: { lot_id: BigInt(moving.lotId) }, data: { inventory_status_code: 'IN_TRANSIT' } });

    expect((await look(held.lotNo)).blockedCode).toBe('LOT_ON_HOLD');
    expect((await look(picked.lotNo)).blockedCode).toBe('LOT_ALREADY_PICKED');
    expect((await look(inDefect.lotNo)).blockedCode).toBe('NO_STOCK');
    expect((await look(moving.lotNo)).blockedCode).toBe('NO_STOCK');
  });

  /** 라인에서 나와 아직 제품 창고에 넣지 않은 LOT — 실적 배분만 있고 재고는 없다(사용자 결정 2026-12-21). */
  async function producedLot(goodQty: number) {
    const lot = await makeLot({ balances: [] });
    const worker = await prisma.worker.findFirstOrThrow({ where: { worker_no: f.pop.workerNo } });
    const result = await prisma.production_result.create({ data: {
      production_result_no: `${f.run}-R-${lot.lotId}`, work_order_id: f.ids.workOrder, result_sequence: lot.lotId, good_qty: goodQty, uom_id: f.ids.uom,
      result_source_code: 'MANUAL', occurred_at: new Date(), worker_id: worker.worker_id, status_code: 'CONFIRMED', idempotency_key: `${f.run}-R-${lot.lotId}`,
    } });
    await prisma.production_result_lot_allocation.create({ data: {
      production_result_id: result.production_result_id, lot_id: BigInt(lot.lotId), allocated_qty: goodQty, uom_id: f.ids.uom,
    } });
    return lot;
  }

  it('제품 입고 전 LOT 도 판정할 수 있다 — 제품 창고 재고는 없어도 입고 전 수량이 있으면 NO_STOCK 이 아니다', async () => {
    const produced = await producedLot(30);
    const nothing = await makeLot({ balances: [] });

    expect(await look(produced.lotNo)).toMatchObject({ blockedCode: null, stocks: [], receivableQty: 30 });
    expect(await look(nothing.lotNo)).toMatchObject({ blockedCode: 'NO_STOCK', receivableQty: 0 });
  });

  it('보류 LOT 은 불량창고 재고도 세어 거기서 다시 판정할 수 있다 — 불합격 LOT 은 아니다', async () => {
    const [held, rejected] = [await makeLot({ balances: [{ warehouse: 'defect', qty: 5 }], status: 'INSPECTION_PENDING' }), await makeLot({ balances: [{ warehouse: 'defect', qty: 5 }] })];
    await judge(held.lotId, 'HELD');
    await judge(rejected.lotId, 'REJECTED');

    expect(await look(held.lotNo)).toMatchObject({ blockedCode: null, stocks: [{ warehouseId: Number(f.ids.defect), qty: 5 }] });
    expect(await look(rejected.lotNo)).toMatchObject({ blockedCode: 'NO_STOCK', stocks: [] });
  });

  it('공정 반제품 LOT 은 NOT_PRODUCTION_LOT 다', async () => {
    const wip = await makeLot({ balances: [{ warehouse: 'wh1', qty: 40 }] }, 'WIP');

    expect((await look(wip.lotNo)).blockedCode).toBe('NOT_PRODUCTION_LOT');
  });

  it('OQC 기준이 없거나 둘이면 PLAN_NOT_FOUND 다', async () => {
    const none = await makeLot({ item: 'B', balances: [{ warehouse: 'wh1', qty: 40 }] });
    const lot = await stocked();
    const second = await oqcPlan('OQC2');

    expect(await look(none.lotNo)).toMatchObject({ blockedCode: 'PLAN_NOT_FOUND', inspectionPlanVersionId: null });
    expect((await look(lot.lotNo)).blockedCode).toBe('PLAN_NOT_FOUND');
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_version: { some: { inspection_plan_version_id: second } } }, data: { is_active: false } });
    expect((await look(lot.lotNo)).blockedCode).toBeNull();
  });

  it('나눈 LOT 은 나뉘기 전 판정만 이어받는다 — 나뉜 뒤 원래 LOT 이 받은 판정은 잇지 않고, 자기 판정이 있으면 그것이 먼저다', async () => {
    const child = async (parent: { lotId: number }) => {
      const made = await stocked();
      await prisma.lot.update({ where: { lot_id: BigInt(made.lotId) }, data: { parent_lot_id: BigInt(parent.lotId) } });
      return made;
    };
    const before = await stocked();
    await judge(before.lotId, 'ACCEPTED');
    const inherited = await child(before);
    const after = await stocked();
    const separate = await child(after);
    await judge(after.lotId, 'ACCEPTED');

    expect((await look(inherited.lotNo)).lastJudgment).toMatchObject({ judgmentCode: 'ACCEPTED', lotNo: before.lotNo });
    expect((await look(separate.lotNo)).lastJudgment).toBeNull();
    await judge(inherited.lotId, 'HELD');
    expect((await look(inherited.lotNo)).lastJudgment).toMatchObject({ judgmentCode: 'HELD', lotNo: inherited.lotNo });
  });

  it('다른 공장 LOT 은 404 · PDA 는 401 · 계정 세션은 403', async () => {
    const foreign = await makeLot({ balances: [], plant: f.ids.plant2 });
    const lot = await stocked();

    await scan(foreign.lotNo).expect(404);
    await scan(lot.lotNo, f.pda).expect(401);
    await f.asSession(f.http().get('/api/quality/lot-oqc-inspections:lookup').query({ lotNo: lot.lotNo })).expect(403);
  });

  it('POP 은 첫 판정 전에도 OQC 기준의 검사 항목을 읽는다 — 다른 유형 기준은 의뢰가 없으면 401', async () => {
    const pqc = await oqcPlan('PQC1', 'PQC');
    const read = (id: bigint, rest = '') => f.asTerminal(f.http().get(`/api/quality/inspection-plan-versions/${id}${rest}`), f.pop);

    await read(planVersionId).expect(200);
    await read(planVersionId, '/items').expect(200);
    await read(pqc, '/items').expect(401);
  });
});
