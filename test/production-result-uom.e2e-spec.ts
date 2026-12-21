/**
 * 실적 단위(사용자 결정 2026-12-21) — 실적은 W/O 단위로만 받는다. 전에는 EA 4 와 KG 6 을 더해 10 으로 정상 마감되고,
 * 마감 뒤 ERP 생산입고가 단위 불일치로 멈췄다. 재공 위치가 없는 W/O 라 재공 재고 단위 검사도 거치지 않는 자리다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { PrismaService } from '../src/prisma/prisma.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number) => `2026-12-21T${String(hour).padStart(2, '0')}:00:00.000Z`;

describe('실적 단위 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'RESUOM');
    await fx.setup();
  });

  afterAll(async () => {
    await app.close();
  });

  const record = (workOrderId: bigint, lotId: bigint, goodQty: number, uomId: bigint) => fx.http().post('/api/production/production-results')
    .set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID()).set('X-Worker-No', fx.wip.workerNo)
    .send({
      workOrderId: Number(workOrderId), uomId: Number(uomId), resultSourceCode: 'MANUAL', occurredAt: AT(2), goodQty,
      lotAllocations: [{ lotId: Number(lotId), allocatedQty: goodQty }],
    });
  const allocated = async (lotId: bigint) => (await prisma.production_result_lot_allocation.findMany({
    where: { lot_id: lotId }, orderBy: { production_result_lot_allocation_id: 'asc' }, select: { allocated_qty: true },
  })).map((row) => Number(row.allocated_qty));
  const stock = (lotId: bigint) => prisma.inventory_balance.findMany({
    where: { lot_id: lotId }, orderBy: { inventory_balance_id: 'asc' }, select: { location_id: true, on_hand_qty: true },
  });

  it('W/O 단위가 아닌 단위로 보낸 실적은 400 이고 실적·LOT 배분·재고가 그대로다 — 진척은 W/O 단위 실적만 센다', async () => {
    const workOrderUom = await prisma.uom.findUniqueOrThrow({ where: { uom_id: fx.uom } });
    const other = await prisma.uom.findFirstOrThrow({ where: { uom_code: 'KG' } });
    expect(other.uom_id).not.toBe(fx.uom);
    const { workOrderId, slots } = await fx.released('x_10', 10, 1);
    const lotId = slots[0].lot_id;
    await record(workOrderId, lotId, 4, fx.uom).expect(201);
    const before = await stock(lotId);

    const rejected = await record(workOrderId, lotId, 6, other.uom_id).expect(400);

    expect(rejected.body.errors).toEqual([expect.objectContaining({
      field: 'uomId', code: 'INVALID', message: `실적 단위는 W/O 단위(${workOrderUom.uom_code})여야 합니다.`,
    })]);
    expect(await prisma.production_result.count({ where: { work_order_id: workOrderId } })).toBe(1);
    expect(await allocated(lotId)).toEqual([4]);
    expect(await stock(lotId)).toEqual(before);
    const accepted = await record(workOrderId, lotId, 6, fx.uom).expect(201);
    expect(accepted.body.workOrderProgress).toMatchObject({ goodQty: 10, completionJudgmentCode: 'NORMAL' });
  });
});
