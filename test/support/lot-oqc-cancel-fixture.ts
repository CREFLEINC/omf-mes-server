/** 생산 창고 OQC 판정 취소 e2e 의 바탕 — 앱 · 검사 기준 · 판정 · 스캔 조회 · 창고 이동. */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { PrismaService } from '../../src/prisma/prisma.service';
import { ShipmentSimplifiedFixture } from './shipment-simplified-fixture';
import { ensureSystemProcess } from './system-process';
import { contractValidator } from './wip-lot-fixture';

const AT = '2026-12-25T03:00:00.000Z';

export async function lotOqcCancelFixture() {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  configureApp(app, 'api');
  await app.init();
  const prisma = app.get(PrismaService);
  const f = new ShipmentSimplifiedFixture(app, prisma);
  await f.setup();
  await ensureSystemProcess(prisma, f.ids.plant, 'OQC');
  await prisma.inspection_plan.create({ data: {
    inspection_plan_code: `${f.run}-CAN`, inspection_plan_name: '판정취소', inspection_type_code: 'OQC', item_id: f.ids.itemA,
    inspection_plan_version: { create: { plan_version: 1, sampling_method_code: 'FULL', status_code: 'CONFIRMED', effective_from: new Date('2026-01-01T00:00:00.000Z') } },
  } });
  const lookedUp = contractValidator('quality-03품질.json', 'GET /quality/lot-oqc-inspections:lookup');

  async function makeLot({ workOrder, location = 'loc1a' }: { workOrder?: bigint; location?: 'loc1a' | 'loc1b' } = {}) {
    const lot = await f.lot({ balances: [{ warehouse: 'wh1', location, qty: 25 }], workOrder: workOrder ?? await f.workOrder() });
    await prisma.lot.update({ where: { lot_id: BigInt(lot.lotId) }, data: { lot_type_code: 'PRODUCTION', lifecycle_status_code: 'ACTIVE', initial_qty: 25 } });
    return lot;
  }
  const judge = async (lotId: number, overallJudgmentCode: string, extra: Record<string, unknown> = {}) =>
    (await f.asTerminal(f.http().post('/api/quality/lot-oqc-inspections').set('Idempotency-Key', randomUUID()), f.pop)
      .send({ lotId, overallJudgmentCode, inspectedAt: AT, reinspectionReasonCode: 'REMEASURE', ...extra }).expect(201)).body as { inspectionResultId: number; inspectionRequestId: number; round: number; nonconformanceNo: string | null };
  async function look(lotNo: string) {
    const { body } = await f.asTerminal(f.http().get('/api/quality/lot-oqc-inspections:lookup').query({ lotNo }), f.pop).expect(200);
    expect(lookedUp(body)).toBe(true);
    return body;
  }
  const nonconformancesOf = (lotId: number) => prisma.nonconformance.findMany({
    where: { nonconformance_lot: { some: { lot_id: BigInt(lotId) } } }, orderBy: { nonconformance_id: 'asc' },
  });
  const move = (lotId: number, from: 'wh1' | 'rework', to: 'wh2' | 'defect', qty = 25) =>
    f.asTerminal(f.http().post('/api/logistics/stock-transfers').set('Idempotency-Key', randomUUID()), f.pda).send({
      transferTypeCode: 'NORMAL', fromBusinessUnitId: Number(f.ids.unit), toBusinessUnitId: Number(f.ids.unit),
      fromWarehouseId: Number(f.ids[from]), toWarehouseId: Number(f.ids[to]), businessDate: '2026-12-25', occurredAt: AT,
      lines: [{
        itemId: Number(f.ids.itemA), lotId, requestedQty: qty, uomId: Number(f.ids.uom),
        fromLocationId: Number(from === 'wh1' ? f.ids.loc1a : f.ids.locRework), toLocationId: Number(to === 'wh2' ? f.ids.loc2 : f.ids.locDefect),
      }],
    }).expect(201);
  const close = async () => {
    await prisma.inspection_plan.updateMany({ where: { inspection_plan_code: { startsWith: `${f.run}-` } }, data: { is_active: false } });
    await app.close();
  };
  return { app, prisma, f, makeLot, judge, look, nonconformancesOf, move, close };
}

export type LotOqcCancelFixture = Awaited<ReturnType<typeof lotOqcCancelFixture>>;
