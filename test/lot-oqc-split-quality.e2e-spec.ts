/**
 * 품질 상태로 갈린 재공 LOT 의 OQC 수량 — 검사 대기일 때 올린 실적과 정상일 때 올린 실적이 재공 잔액 두 행으로 남는다.
 * 제품 입고는 한 줄이 원장 줄 하나라 첫 행까지만 받지만, OQC 는 그 LOT 을 통째로 검사한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture, PopTerminal } from './support/final-close-fixture';
import { InProcessPlace, ensureInProcessWarehouse, inProcessWorkOrder } from './support/in-process-fixture';
import { ensureSystemProcess } from './support/system-process';

const AT = '2026-11-25T01:00:00.000Z';

describe('품질 상태로 갈린 재공 LOT 의 OQC 수량 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;
  let place: InProcessPlace;
  let pop: PopTerminal;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'OQCSPL', ['P-04-11', 'W-04-03']);
    await fx.setup();
    place = await ensureInProcessWarehouse(prisma, fx.wip);
    pop = await fx.pop('OQC', { can_print_label: true });
    await ensureSystemProcess(prisma, fx.wip.ids.plant, 'OQC');
    await prisma.worker.updateMany({ where: { worker_no: fx.wip.workerNo }, data: { app_user_id: fx.wip.ids.userId } });
    const itemX = fx.wip.ids.itemX;
    if ((await prisma.inspection_plan.count({ where: { item_id: itemX, inspection_type_code: 'OQC' } })) === 0) {
      await prisma.inspection_plan.create({ data: {
        inspection_plan_code: `${fx.prefix}-OQC`, inspection_plan_name: 'OQC', inspection_type_code: 'OQC', item_id: itemX,
        inspection_plan_version: { create: { plan_version: 1, sampling_method_code: 'FULL', status_code: 'CONFIRMED', effective_from: new Date('2026-01-01T00:00:00.000Z') } },
      } });
    }
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 재공에 검사 대기 60 · 정상 40 으로 갈린 LOT(완료됨). PQC 의뢰가 열려 있는 동안의 실적이 검사 대기다. */
  async function splitLot(): Promise<bigint> {
    const { workOrderId, lots } = await inProcessWorkOrder(prisma, fx.wip, place, 100, 100);
    const lotId = lots[0].lot_id;
    const pqc = await prisma.inspection_request.create({ data: {
      inspection_request_no: `IRQ-${randomUUID()}`, inspection_type_code: 'PQC', target_type_code: 'WORK_ORDER', target_id: workOrderId, work_order_id: workOrderId,
      item_id: fx.wip.ids.itemX, target_qty: 100, uom_id: fx.uom, status_code: 'REQUESTED', requested_at: new Date(),
    } });
    await fx.wip.result(workOrderId, lotId, 60, AT).expect(201);
    await prisma.inspection_request.update({ where: { inspection_request_id: pqc.inspection_request_id }, data: { status_code: 'CANCELLED' } });
    await prisma.lot.update({ where: { lot_id: lotId }, data: { status_code: 'NORMAL' } });
    await fx.wip.result(workOrderId, lotId, 40, AT).expect(201);
    await prisma.lot.update({ where: { lot_id: lotId }, data: { completed_at: new Date() } });
    const rows = await prisma.inventory_balance.findMany({ where: { lot_id: lotId }, orderBy: { inventory_balance_id: 'asc' } });
    expect(rows.map((row) => [row.quality_status_code, row.on_hand_qty.toNumber()])).toEqual([['INSPECTION_PENDING', 60], ['NORMAL', 40]]);
    return lotId;
  }

  it('검사 대기 60개와 정상 40개로 나뉜 LOT 을 100개로 검사한다', async () => {
    const lotId = await splitLot();
    const lotNo = (await prisma.lot.findUniqueOrThrow({ where: { lot_id: lotId } })).lot_no;

    const look = await fx.asPop(fx.http().get('/api/quality/lot-oqc-inspections:lookup').query({ lotNo }), pop).expect(200);
    expect(look.body).toMatchObject({ receivableQty: 100, stocks: [], blockedCode: null });

    await fx.http().post('/api/quality/lot-oqc-inspections').set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
      .send({ lotId: Number(lotId), overallJudgmentCode: 'REJECTED', inspectedAt: AT }).expect(201);
    const result = await prisma.inspection_result.findFirstOrThrow({ where: { inspection_request: { lot_id: lotId, inspection_type_code: 'OQC' } } });
    expect([result.inspected_qty.toNumber(), result.rejected_qty.toNumber()]).toEqual([100, 100]);
    // 재작업·폐기 처분의 상한이 이 수량이다.
    const [bad] = await prisma.nonconformance_lot.findMany({ where: { lot_id: lotId } });
    expect(bad.affected_qty?.toNumber()).toBe(100);
  });

  it('합격 판정에서 뺀 불량 70개는 재공창고 두 행에서 차례로 빠지고, 생산 실적은 그대로다', async () => {
    const lotId = await splitLot();
    const group = await prisma.defect_code.create({ data: { defect_code: `${fx.prefix}-RG-${lotId}`, defect_name: '선검사' } });
    const code = await prisma.defect_code.create({ data: { defect_code: `${fx.prefix}-R-${lotId}`, defect_name: '긁힘', parent_defect_code_id: group.defect_code_id } });
    const { body } = await fx.asPop(fx.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), pop).send({
      lotId: Number(lotId), overallJudgmentCode: 'ACCEPTED', inspectedAt: AT, removedQty: 70, businessDate: '2026-11-25',
      defects: [{ defectCodeId: Number(code.defect_code_id), defectQty: 70 }],
    }).expect(201);
    const rowsOf = async (id: bigint) => (await prisma.inventory_balance.findMany({ where: { lot_id: id }, orderBy: { inventory_balance_id: 'asc' } }))
      .map((row) => [row.location_id, row.quality_status_code, row.on_hand_qty.toNumber()]);
    expect(await rowsOf(lotId)).toEqual([[place.locationId, 'INSPECTION_PENDING', 0], [place.locationId, 'NORMAL', 30]]);
    expect(await rowsOf(BigInt(body.defectLot.lotId))).toEqual([[place.locationId, 'INSPECTION_PENDING', 60], [place.locationId, 'NORMAL', 10]]);
    const made = await prisma.production_result_lot_allocation.aggregate({ where: { lot_id: lotId }, _sum: { allocated_qty: true } });
    expect(made._sum.allocated_qty?.toNumber()).toBe(100);
  });

  it('제품 입고 한 줄의 상한은 첫 상태의 60개 그대로다', async () => {
    const lotId = await splitLot();
    const { body } = await fx.http().get(`/api/trace/lots/${lotId}`).query({ withProgress: true }).set('Cookie', fx.cookie).expect(200);
    expect((body as { lot: { progress: { receivableQty: number } } }).lot.progress.receivableQty).toBe(60);
  });
});
