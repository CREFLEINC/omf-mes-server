/**
 * POP 실적 수량 정정 — 마감 전 · 승인 없음 · 정정 양품이 LOT 수량·라벨 수량에 반영된다(사용자 결정 2026-12-02).
 * 사유 대조·마감 후 거절·상신 경로 없음은 `production-production-result.e2e-spec.ts`, 마감 후 지연 실적은 `final-close-lock.e2e-spec.ts` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { productionLotLabelQty } from '../src/app/document-issue/production-lot-label-qty';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { expectOnceAfterFailure, sameKey } from './support/resend-after-failure';

const AT = (hour: number, minute = 0) => `2026-11-27T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const RESULTS = '/api/production/production-results';

describe('POP 실적 수량 정정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let pop: PopTerminal;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'RC389');
    await fx.setup();
    pop = await fx.pop(`RC-${fx.wip.next()}`, { can_input_result: true });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 실적 한 건을 여러 LOT 에 배분해 등록한다. */
  const record = (workOrderId: bigint, good: number, allocations: [bigint, number][], at = AT(2)) =>
    fx.http().post(RESULTS).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({
        workOrderId: Number(workOrderId), uomId: Number(fx.uom), resultSourceCode: 'MANUAL', occurredAt: at, goodQty: good,
        lotAllocations: allocations.map(([lotId, allocatedQty]) => ({ lotId: Number(lotId), allocatedQty })),
      }).expect(201);

  /** POP 단말의 정정 — 단말 토큰 + 작업자 사번. */
  const correct = (resultId: number, body: Record<string, unknown>) =>
    fx.asPop(fx.http().post(`${RESULTS}/${resultId}:correct`).set('Idempotency-Key', randomUUID()), pop)
      .send({ reasonCode: 'MISENTRY', ...body });

  const lotQty = async (lotId: bigint): Promise<number> =>
    (await fx.http().get(`/api/trace/lots/${lotId}?withProgress=true`).set('Cookie', fx.cookie).expect(200)).body.lot.progress.goodQty as number;
  const labelQty = async (lotIds: bigint[]): Promise<number[]> => {
    const labels = await productionLotLabelQty(prisma, lotIds);
    return lotIds.map((lotId) => (labels.get(lotId) as Prisma.Decimal).toNumber());
  };
  const allocationsOf = async (resultId: number): Promise<[bigint, number][]> =>
    (await prisma.production_result_lot_allocation.findMany({
      where: { production_result_id: BigInt(resultId) }, orderBy: { lot_id: 'asc' },
    })).map((row) => [row.lot_id, row.allocated_qty.toNumber()]);

  type History = 'received' | 'shipped' | 'split' | 'consumed' | 'oqcGiven' | 'oqcRemoved';
  const LABEL: Record<History, [string, string]> = {
    received: ['입고', '입고를'], shipped: ['출하', '출하를'], split: ['제품 분리', '제품 분리를'],
    consumed: ['다음 공정 투입', '다음 공정 투입을'],
    oqcGiven: ['다른 LOT 을 채우는 데 사용', '제품을 받은 LOT 의 OQC 판정을'], oqcRemoved: ['OQC 에서 불량이 분리', 'OQC 판정을'],
  };

  /** 생산 창고 OQC 가 `judged` 에서 불량을 빼 `defect` 로 나누고 `source` 의 제품으로 채운 기록. */
  async function oqcRemoval(judged: bigint, defect: bigint, source: bigint | null): Promise<bigint> {
    const n = `${fx.prefix}-${fx.run}-${fx.wip.next()}`;
    const { item_id } = await prisma.lot.findUniqueOrThrow({ where: { lot_id: judged } });
    const { worker_id } = await prisma.worker.findUniqueOrThrow({ where: { worker_no: fx.wip.workerNo } });
    const result = await prisma.inspection_result.create({ data: {
      inspection_result_no: n, inspection_round: 1, inspected_qty: 10, accepted_qty: 9, rejected_qty: 1, uom: { connect: { uom_id: fx.uom } },
      overall_judgment_code: 'ACCEPTED', worker: { connect: { worker_id } }, inspected_at: new Date(AT(3)), confirmed_at: new Date(AT(3)), status_code: 'CONFIRMED', idempotency_key: n,
      inspection_request: { create: {
        inspection_request_no: n, inspection_type_code: 'OQC', target_type_code: 'LOT', target_id: judged, lot_id: judged, item_id, uom_id: fx.uom,
        target_qty: 10, status_code: 'COMPLETED', requested_at: new Date(AT(3)),
      } },
    } });
    await prisma.lot_oqc_removal.create({ data: {
      inspection_result_id: result.inspection_result_id, lot_id: judged, defect_lot_id: defect, location_id: fx.ids.gLocation, removed_qty: 1, uom_id: fx.uom,
      ...(source === null ? {} : { lot_oqc_refill: { create: { source_lot_id: source, source_location_id: fx.ids.gLocation, refill_qty: 1 } } }),
    } });
    return result.inspection_result_id;
  }

  async function withHistory(kind: History, lotId: bigint, other: bigint, workOrderId: bigint, spare = other): Promise<void> {
    if (kind === 'oqcRemoved') return void await oqcRemoval(lotId, other, null);
    if (kind === 'oqcGiven') return void await oqcRemoval(other, spare, lotId);
    const n = `${fx.prefix}-${fx.run}-${fx.wip.next()}`;
    const item = (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).item_id;
    const location = await prisma.location.findUniqueOrThrow({ where: { location_id: fx.ids.gLocation } });
    if (kind === 'received') {
      const receipt = await prisma.goods_receipt.create({ data: {
        goods_receipt_no: n, receipt_type_code: 'PRODUCT', plant_id: fx.wip.ids.plant, warehouse_id: location.warehouse_id,
        receipt_datetime: new Date(AT(3)), status_code: 'POSTED',
      } });
      await prisma.goods_receipt_line.create({ data: {
        goods_receipt_id: receipt.goods_receipt_id, line_no: 1, item_id: item, lot_id: lotId, receipt_qty: 10, uom_id: fx.uom,
        quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', destination_location_id: location.location_id,
      } });
    } else if (kind === 'shipped') {
      const partner = await prisma.partner.create({ data: { partner_code: n, partner_name: n } });
      const shipmentRequest = await prisma.shipment_request.create({ data: {
        shipment_request_no: n, customer_id: partner.partner_id, ship_to_partner_id: partner.partner_id,
        requested_ship_date: new Date('2026-11-28T00:00:00.000Z'), status_code: 'REGISTERED',
      } });
      const requestLine = await prisma.shipment_request_line.create({ data: {
        shipment_request_id: shipmentRequest.shipment_request_id, line_no: 1, item_id: item, requested_qty: 10, uom_id: fx.uom,
      } });
      const shipment = await prisma.shipment.create({ data: { shipment_no: n, shipment_request_id: shipmentRequest.shipment_request_id, status_code: 'CONFIRMED', warehouse_id: location.warehouse_id } });
      const line = await prisma.shipment_line.create({ data: {
        shipment_id: shipment.shipment_id, shipment_request_line_id: requestLine.shipment_request_line_id, line_no: 1, item_id: item, shipped_qty: 10, uom_id: fx.uom,
      } });
      await prisma.shipment_lot_allocation.create({ data: { shipment_line_id: line.shipment_line_id, lot_id: lotId, allocated_qty: 10, uom_id: fx.uom } });
    } else if (kind === 'split') {
      await prisma.product_lot_split.create({ data: {
        plant_id: fx.wip.ids.plant, parent_lot_id: lotId, child_lot_id: other, warehouse_id: location.warehouse_id, location_id: location.location_id,
        split_qty: 3, uom_id: fx.uom,
      } });
    } else {
      await prisma.material_consumption.create({ data: {
        consumption_no: n, work_order_id: workOrderId, item_id: item, lot_id: lotId, consumption_type_code: 'NORMAL', input_qty: 4, uom_id: fx.uom,
        occurred_at: new Date(AT(3)), status_code: 'CONFIRMED', idempotency_key: n,
        worker_id: (await prisma.worker.findUniqueOrThrow({ where: { worker_no: fx.wip.workerNo } })).worker_id,
      } });
    }
  }

  it('여러 LOT 에 배분한 실적 — 같은 비율로 나누고 끝수는 최대 잔여, 정정의 정정(2단)도 정정 값이 LOT·라벨 수량이다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 3);
    const [a, b, c] = slots.map((slot) => slot.lot_id);
    const original = await record(workOrderId, 10, [[a, 4], [b, 3], [c, 3]]);

    // 7 × 0.4 = 2.8 · 7 × 0.3 = 2.1 · 2.1 — 2·2·2 를 주고 남은 1 은 끝수가 큰 a 가 받는다.
    const first = await correct(original.body.productionResultId, { goodQty: 7 }).expect(201);
    expect(await allocationsOf(first.body.productionResultId)).toEqual([[a, 3], [b, 2], [c, 2]]);
    // 응답에 정정본의 LOT 배분이 실린다 — 재출력 화면이 바뀐 LOT 을 고른다.
    expect(first.body.lotAllocations).toEqual(slots.map((slot, index) => ({ lotId: Number(slot.lot_id), lotNo: slot.lot_no, allocatedQty: [3, 2, 2][index] })));
    expect([await lotQty(a), await lotQty(b), await lotQty(c)]).toEqual([3, 2, 2]);
    expect(await labelQty([a, b, c])).toEqual([3, 2, 2]);

    // 2단 — 비율은 직전 정정본(3:2:2)이다. 11 × 3/7 = 4.71 · 3.14 · 3.14 → 4·3·3, 남은 1 은 a.
    const second = await correct(first.body.productionResultId, { reasonCode: 'ACTUAL_QTY_DIFF', goodQty: 11 }).expect(201);
    expect(await allocationsOf(second.body.productionResultId)).toEqual([[a, 5], [b, 3], [c, 3]]);
    expect([await lotQty(a), await lotQty(b), await lotQty(c)]).toEqual([5, 3, 3]);
    expect(await labelQty([a, b, c])).toEqual([5, 3, 3]);
    // 원본 배분 행은 그대로 남는다 — 이력이다.
    expect(await allocationsOf(original.body.productionResultId)).toEqual([[a, 4], [b, 3], [c, 3]]);
    const wo = await fx.http().get(`/api/production/work-orders/${workOrderId}`).set('Cookie', fx.cookie).expect(200);
    expect(wo.body.progress.goodQty).toBe(11);

    // 목록 latestOnly — 정정 체인의 끝만. 끄면 원본·정정본 셋이 다 보이고 각 행이 자기 배분을 싣는다.
    // POP 정정 화면이 단말 토큰으로 읽는다.
    const list = (latestOnly: boolean) => fx.asPop(fx.http().get(`${RESULTS}?workOrderId=${workOrderId}&latestOnly=${String(latestOnly)}`), pop)
      .expect(200);
    const latest = await list(true);
    expect(latest.body.items.map((item: { productionResultId: number }) => item.productionResultId)).toEqual([second.body.productionResultId]);
    expect(latest.body.page.total).toBe(1);
    expect(latest.body.items[0].lotAllocations.map((row: { allocatedQty: number }) => row.allocatedQty)).toEqual([5, 3, 3]);
    const all = await list(false);
    expect(all.body.page.total).toBe(3);
    const originalRow = all.body.items.find((item: { productionResultId: number }) => item.productionResultId === original.body.productionResultId);
    expect(originalRow.lotAllocations.map((row: { allocatedQty: number }) => row.allocatedQty)).toEqual([4, 3, 3]);
  });

  it('사유만·불량만 바꾸는 정정도 정정본에 같은 수량의 배분 행을 쓴다 — LOT 수량은 그대로', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    const lot = slots[0].lot_id;
    const original = await record(workOrderId, 10, [[lot, 10]]);

    const reasonOnly = await correct(original.body.productionResultId, { note: '사유만' }).expect(201);
    expect(await allocationsOf(reasonOnly.body.productionResultId)).toEqual([[lot, 10]]);
    const defectOnly = await correct(reasonOnly.body.productionResultId, { reasonCode: 'REJUDGE', defectQty: 2 }).expect(201);
    expect(defectOnly.body).toMatchObject({ goodQty: 10, defectQty: 2 });
    expect(await allocationsOf(defectOnly.body.productionResultId)).toEqual([[lot, 10]]);
    expect(await lotQty(lot)).toBe(10);
    expect(await labelQty([lot])).toEqual([10]);
  });

  it('단말 정정은 정정한 작업자·단말을 감사에 남긴다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    const original = await record(workOrderId, 10, [[slots[0].lot_id, 10]]);

    const corrected = await expectOnceAfterFailure(prisma, sameKey(() => correct(original.body.productionResultId, { goodQty: 9 })), 201);

    const audit = await prisma.audit_event.findFirstOrThrow({
      where: { target_type_code: 'PRODUCTION_RESULT', target_id: BigInt(corrected.body.productionResultId) },
    });
    expect(audit).toMatchObject({ event_type_code: 'CORRECTED', terminal_id: pop.terminalId });
    expect(audit.after_value).toMatchObject({ workerNo: fx.wip.workerNo });
  });

  describe('이력이 있는 LOT 은 수량 정정을 막고 안내한다 — 사유만 정정은 된다', () => {
    it.each(['received', 'shipped', 'split', 'consumed', 'oqcGiven', 'oqcRemoved'] as const)('%s', async (kind) => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 3);
      const lot = slots[0].lot_id;
      const original = await record(workOrderId, 10, [[lot, 10]]);
      await withHistory(kind, lot, slots[1].lot_id, workOrderId, slots[2].lot_id);

      const rejected = await correct(original.body.productionResultId, { goodQty: 8 }).expect(400);

      expect(rejected.body.errors).toEqual([expect.objectContaining({
        scope: 'screen', code: 'STATE_LOCKED',
        message: `이 LOT은 이미 ${LABEL[kind][0]}되어 수량을 정정할 수 없습니다. ${LABEL[kind][1]} 취소한 뒤 정정해 주세요.`,
      })]);
      expect(await prisma.production_result.count({ where: { corrects_production_result_id: BigInt(original.body.productionResultId) } })).toBe(0);
      // LOT 수량이 그대로인 정정(사유만)은 받는다.
      await correct(original.body.productionResultId, { note: '사유만' }).expect(201);
      expect(await lotQty(lot)).toBe(10);
    });

    it('양품 일부만 배분한 실적(양품 100 · 배분 60)의 사유만 정정 — 지금 배분 60 을 그대로 옮기고 이력이 있어도 받는다', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 1);
      const lot = slots[0].lot_id;
      const original = await record(workOrderId, 100, [[lot, 60]]);
      await withHistory('received', lot, lot, workOrderId);

      const corrected = await correct(original.body.productionResultId, { note: '사유만' }).expect(201);

      expect(await allocationsOf(corrected.body.productionResultId)).toEqual([[lot, 60]]);
      expect(await lotQty(lot)).toBe(60);
    });

    it.each(['oqcGiven', 'oqcRemoved'] as const)('취소한 OQC 판정은 이력이 아니다 — %s', async (kind) => {
      const { workOrderId, slots: [a, b, c] } = await fx.released('q_10', 100, 3);
      const original = await record(workOrderId, 10, [[a.lot_id, 10]]);
      const resultId = kind === 'oqcRemoved' ? await oqcRemoval(a.lot_id, b.lot_id, null) : await oqcRemoval(b.lot_id, c.lot_id, a.lot_id);
      const { inspection_request_id } = await prisma.inspection_result.update({ where: { inspection_result_id: resultId }, data: { status_code: 'CANCELLED' } });
      await prisma.inspection_request.update({ where: { inspection_request_id }, data: { status_code: 'CANCELLED' } });

      await correct(original.body.productionResultId, { goodQty: 8 }).expect(201);
      expect(await lotQty(a.lot_id)).toBe(8);
    });

    it('취소된 입고는 이력이 아니다', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 1);
      const lot = slots[0].lot_id;
      const original = await record(workOrderId, 10, [[lot, 10]]);
      await withHistory('received', lot, lot, workOrderId);
      await prisma.goods_receipt.updateMany({ where: { goods_receipt_line: { some: { lot_id: lot } } }, data: { status_code: 'CANCELLED' } });

      await correct(original.body.productionResultId, { goodQty: 8 }).expect(201);
      expect(await lotQty(lot)).toBe(8);
    });
  });

  describe('이미 완료된 LOT 의 재판정', () => {
    const complete = (lotId: bigint, completionVarianceReasonCode?: string) =>
      fx.asPop(fx.http().post(`/api/trace/lots/${lotId}:complete`).set('Idempotency-Key', randomUUID()), pop)
        .send({ businessDate: '2026-11-27', occurredAt: AT(4), ...(completionVarianceReasonCode === undefined ? {} : { completionVarianceReasonCode }) });
    const completedAt = async (lotId: bigint) => (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).completed_at;

    it('초과면 완료를 두고 판정만 바뀐다 · 미달이 됐는데 W/O 미달 사유가 없으면 완료가 풀린다', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 1);
      const lot = slots[0].lot_id;
      const original = await record(workOrderId, 100, [[lot, 100]]);
      await complete(lot).expect(200);

      // LOT 크기를 넘는 실적을 받던 때에 이미 넘긴 LOT.
      await prisma.lot.update({ where: { lot_id: lot }, data: { initial_qty: 90 } });
      const over = await correct(original.body.productionResultId, { goodQty: 95 }).expect(201);
      expect(await completedAt(lot)).not.toBeNull();
      const progress = (await fx.http().get(`/api/trace/lots/${lot}?withProgress=true`).set('Cookie', fx.cookie).expect(200)).body.lot.progress;
      expect(progress).toMatchObject({ goodQty: 95, completionJudgmentCode: 'OVER' });

      await correct(over.body.productionResultId, { goodQty: 80 }).expect(201);
      expect(await completedAt(lot)).toBeNull();
      // 다시 완료하면서 미달 사유를 고른다.
      await fx.asPop(fx.http().post(`/api/trace/lots/${lot}:complete`).set('Idempotency-Key', randomUUID()), pop)
        .send({ businessDate: '2026-11-27', occurredAt: AT(5), completionVarianceReasonCode: 'MATERIAL_SHORTAGE' }).expect(200);
    });

    it('양품이 0 이 되면 완료가 풀리고, 마감 때 그 슬롯을 폐번한다', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 2);
      const [kept, zeroed] = slots.map((slot) => slot.lot_id);
      await record(workOrderId, 100, [[kept, 100]]);
      const second = await record(workOrderId, 50, [[zeroed, 50]], AT(3));
      await complete(zeroed, 'MATERIAL_SHORTAGE').expect(200);

      const zeroedResult = await correct(second.body.productionResultId, { reasonCode: 'DUPLICATE_ENTRY', goodQty: 0, defectQty: 50 }).expect(201);
      // 0 이 된 LOT 도 응답 배분에 0 으로 실린다.
      expect(zeroedResult.body.lotAllocations).toEqual([expect.objectContaining({ lotId: Number(zeroed), allocatedQty: 0 })]);
      expect(await completedAt(zeroed)).toBeNull();
      expect(await lotQty(zeroed)).toBe(0);
      expect(await labelQty([zeroed])).toEqual([0]);
      const wo = await fx.http().get(`/api/production/work-orders/${workOrderId}?withPreIssuedLots=true`).set('Cookie', fx.cookie).expect(200);
      expect(wo.body.preIssuedLots).toMatchObject({ slotCount: 2, withResultCount: 1, withoutResultCount: 1 });

      expect((await fx.close(workOrderId, FinalCloseFixture.UNDER)).status).toBe(200);
      const lifecycle = await prisma.lot.findMany({ where: { lot_id: { in: [kept, zeroed] } }, orderBy: { lot_id: 'asc' }, select: { lot_id: true, lifecycle_status_code: true } });
      expect(lifecycle.map((row) => row.lifecycle_status_code)).toEqual(kept < zeroed ? ['ACTIVE', 'VOIDED'] : ['VOIDED', 'ACTIVE']);
      const history = await prisma.lot_lifecycle_history.findFirstOrThrow({ where: { lot_id: zeroed, to_lifecycle_status_code: 'VOIDED' } });
      expect(history).toMatchObject({ from_lifecycle_status_code: 'ACTIVE', transition_code: 'L2' });
    });
  });

  it('배분 없는 옛 정정본 — 가장 가까운 조상의 배분으로 읽고, 그 정정본을 다시 정정하면 조상의 비율로 새 배분을 쓴다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    const lot = slots[0].lot_id;
    const original = await record(workOrderId, 10, [[lot, 10]]);
    const source = await prisma.production_result.findUniqueOrThrow({ where: { production_result_id: BigInt(original.body.productionResultId) } });
    // 배포 전 정정 — 배분 행 없이 정정본만 섰다.
    const legacy = await prisma.production_result.create({ data: {
      production_result_no: `${fx.prefix}-${fx.run}-LEG${fx.wip.next()}`, work_order_id: workOrderId, result_sequence: source.result_sequence + 100,
      corrects_production_result_id: source.production_result_id, good_qty: 6, uom_id: fx.uom, result_source_code: 'MANUAL',
      occurred_at: source.occurred_at, worker_id: source.worker_id, status_code: 'CONFIRMED', correct_reason_code: 'MISENTRY', idempotency_key: randomUUID(),
    } });
    expect(await lotQty(lot)).toBe(10);
    expect(await labelQty([lot])).toEqual([10]);

    const corrected = await correct(Number(legacy.production_result_id), { goodQty: 8 }).expect(201);
    expect(await allocationsOf(corrected.body.productionResultId)).toEqual([[lot, 8]]);
    expect(await lotQty(lot)).toBe(8);
    expect(await labelQty([lot])).toEqual([8]);
  });

  it('마감된 W/O 에 POP 이 실적을 보내면(오프라인 큐의 늦은 재전송) 400 이다 — 401 이 아니다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 2);
    await record(workOrderId, 100, [[slots[0].lot_id, 100]]);
    await record(workOrderId, 100, [[slots[1].lot_id, 100]], AT(3));
    expect((await fx.close(workOrderId)).status).toBe(200);

    const late = await fx.asPop(fx.http().post(RESULTS).set('Idempotency-Key', randomUUID()), pop).send({
      workOrderId: Number(workOrderId), uomId: Number(fx.uom), resultSourceCode: 'MANUAL', occurredAt: AT(4), goodQty: 5,
    }).expect(400);

    expect(late.body.errors).toEqual([expect.objectContaining({
      field: 'workOrderId', code: 'STATE_LOCKED', message: '마감된 작업지시에는 실적을 추가할 수 없습니다.',
    })]);
  });

  describe('양품 0 원본을 양품 있게 정정 — 고른 LOT 에 전량 (사용자 결정 2026-12-03 (가))', () => {
    /** 양품 0 · 불량 5 — LOT 배분이 없다. */
    const defectOnly = (workOrderId: bigint) =>
      fx.http().post(RESULTS).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
        .send({ workOrderId: Number(workOrderId), uomId: Number(fx.uom), resultSourceCode: 'MANUAL', occurredAt: AT(2), goodQty: 0, defectQty: 5 })
        .expect(201);

    it('LOT 을 고르면 그 LOT 에 정정 양품 전량이 가고 LOT·라벨 수량에 반영된다 — 대기 슬롯은 활성이 된다', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 1);
      const lot = slots[0].lot_id;
      const original = await defectOnly(workOrderId);
      expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: lot } })).lifecycle_status_code).toBe('WAITING');

      const corrected = await correct(original.body.productionResultId, { reasonCode: 'REJUDGE', goodQty: 3, defectQty: 2, lotId: Number(lot) }).expect(201);

      expect(corrected.body.lotAllocations).toEqual([{ lotId: Number(lot), lotNo: slots[0].lot_no, allocatedQty: 3 }]);
      expect(await lotQty(lot)).toBe(3);
      expect(await labelQty([lot])).toEqual([3]);
      expect((await prisma.lot.findUniqueOrThrow({ where: { lot_id: lot } })).lifecycle_status_code).toBe('ACTIVE');
    });

    it('LOT 이 없으면 400 REQUIRED · 남의 W/O LOT 이면 400 INVALID · 이력 LOT 이면 이력 안내 400', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 1);
      const other = await fx.released('q_10', 100, 1);
      const original = await defectOnly(workOrderId);
      const id = original.body.productionResultId;

      const missing = await correct(id, { reasonCode: 'REJUDGE', goodQty: 3, defectQty: 2 }).expect(400);
      expect(missing.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'REQUIRED' })]);
      const foreign = await correct(id, { reasonCode: 'REJUDGE', goodQty: 3, defectQty: 2, lotId: Number(other.slots[0].lot_id) }).expect(400);
      expect(foreign.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID' })]);
      await withHistory('received', slots[0].lot_id, slots[0].lot_id, workOrderId);
      const history = await correct(id, { reasonCode: 'REJUDGE', goodQty: 3, defectQty: 2, lotId: Number(slots[0].lot_id) }).expect(400);
      expect(history.body.errors[0].message).toBe('이 LOT은 이미 입고되어 수량을 정정할 수 없습니다. 입고를 취소한 뒤 정정해 주세요.');
      expect(await prisma.production_result.count({ where: { corrects_production_result_id: BigInt(id) } })).toBe(0);
    });

    it('이미 LOT 에 배분된 실적에 LOT 을 실으면 400 INVALID 다 — 무시하지 않는다', async () => {
      const { workOrderId, slots } = await fx.released('q_10', 100, 1);
      const original = await record(workOrderId, 10, [[slots[0].lot_id, 10]]);

      const rejected = await correct(original.body.productionResultId, { goodQty: 8, lotId: Number(slots[0].lot_id) }).expect(400);

      expect(rejected.body.errors).toEqual([expect.objectContaining({ field: 'lotId', code: 'INVALID' })]);
      expect(await lotQty(slots[0].lot_id)).toBe(10);
    });
  });

  it('POP 단말의 실적 목록 — W/O 필수 · 「실적 입력」 매핑 · 마감 W/O 도 읽는다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    const original = await record(workOrderId, 100, [[slots[0].lot_id, 100]]);
    const read = (terminal: PopTerminal, query: string) => fx.asPop(fx.http().get(`${RESULTS}${query}`), terminal);

    const own = await read(pop, `?workOrderId=${workOrderId}&latestOnly=true`).expect(200);
    expect(own.body.items.map((item: { productionResultId: number }) => item.productionResultId)).toEqual([original.body.productionResultId]);
    const missing = await read(pop, '?latestOnly=true').expect(400);
    expect(missing.body.errors).toEqual([expect.objectContaining({ field: 'workOrderId', code: 'REQUIRED' })]);
    // 매핑은 있는데 「실적 입력」만 꺼졌으면 켤 곳을 알린다 — 쓰기 경로와 같은 문구.
    const flagOff = await read(await fx.pop(`RC-${fx.wip.next()}`, { can_start_work: true }), `?workOrderId=${workOrderId}`).expect(401);
    expect(flagOff.body.errors[0].message).toContain('단말기-공정 매핑에서 해당 공정의 「실적 입력」을 켜세요');
    // 매핑이 없는 공정의 단말은 일반 문구다.
    const unmapped = await read(await fx.pop(`RC-${fx.wip.next()}`, { can_input_result: true }, fx.wip.ids.p20), `?workOrderId=${workOrderId}`).expect(401);
    expect(unmapped.body.errors[0].message).toBe('단말 인증 범위 밖입니다.');

    expect((await fx.close(workOrderId)).status).toBe(200);
    const closed = await read(pop, `?workOrderId=${workOrderId}&latestOnly=true`).expect(200);
    expect(closed.body.page.total).toBe(1);
  });

  it('단말 범위 — 그 공정의 「실적 입력」이 꺼진 단말은 정정하지 못한다', async () => {
    const { workOrderId, slots } = await fx.released('q_10', 100, 1);
    const original = await record(workOrderId, 10, [[slots[0].lot_id, 10]]);
    const startOnly = await fx.pop(`RC-${fx.wip.next()}`, { can_start_work: true });

    const denied = await fx.asPop(fx.http().post(`${RESULTS}/${original.body.productionResultId}:correct`).set('Idempotency-Key', randomUUID()), startOnly)
      .send({ reasonCode: 'MISENTRY' }).expect(401);
    expect(denied.body.errors[0].message).toContain('실적 입력');
  });
});
