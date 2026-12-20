/**
 * 피처 017 배포 데이터 — 배포 전 마감 W/O(LEGACY)의 추적이 그대로인가, 진행 중 W/O 의 옛 시각 창 계보가 바뀌는가, Routing 「투입 스캔 사용」
 * 기본값·일괄 켬·연동 자동 Routing, 배포된 W/O 가 그때 설정을 따르는가(omf-all-around#363 · Q20). 연동 마감 → TRACKING 최종 마감(FR-024)은
 * `tracking-system-close-report.e2e-spec.ts` S410 이 본다.
 *
 * ⭐ 마이그레이션 SQL 은 이 시험 W/O·Routing 이 든 트랜잭션 안에서 다시 돌리고 되돌린다 — 같은 DB 의 다른 검사 데이터를 바꾸지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { createAutoRouting } from '../src/planning/routing/auto-routing';
import { PrismaService } from '../src/prisma/prisma.service';
import { WorkOrderFinalizeService } from '../src/production/work-order/work-order-finalize.service';
import { FinalCloseFixture } from './support/final-close-fixture';

const AT = (hour: number) => `2026-11-27T${String(hour).padStart(2, '0')}:00:00.000Z`;
const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const statement = (dir: string, starts: string): string => {
  const sql = readFileSync(join(MIGRATIONS, dir, 'migration.sql'), 'utf8');
  const at = sql.indexOf(starts);
  if (at < 0) throw new Error(`${dir} 에 ${starts} 가 없다`);
  return sql.slice(at, sql.indexOf(';', at));
};
class Rollback extends Error {}

describe('피처 017 배포 데이터 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: FinalCloseFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new FinalCloseFixture(app, prisma, 'FCG17');
    await fx.setup();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  /** 017 전 모양 — 실적이 시각 창 계보(INPUT_TIME_WINDOW)를 남긴 W/O. */
  async function oldShape(withGenealogy: boolean) {
    const { workOrderId, slots } = await fx.released('x_10', 100, 1);
    const lot = await fx.materialLot('A');
    await fx.consume(workOrderId, lot, 100, AT(1)).expect(201);
    const result = await fx.result(workOrderId, slots[0].lot_id, 100, AT(2)).expect(201);
    if (withGenealogy) {
      await prisma.lot_relation.create({ data: {
        source_lot_id: lot.lotId, target_lot_id: slots[0].lot_id, relation_type_code: 'CONSUMED', relation_qty: 100, uom_id: fx.uom,
        source_event_type_code: 'PRODUCTION_RESULT', source_event_id: BigInt(result.body.productionResultId), allocation_method_code: 'INPUT_TIME_WINDOW',
        trace_accuracy_code: 'ESTIMATED', occurred_at: new Date(AT(2)),
      } });
    }
    return { workOrderId, product: slots[0].lot_id, lot };
  }

  const backward = async (lotId: bigint) => (await fx.http().get('/api/trace/backward-tree').set('Cookie', fx.cookie)
    .query({ plantId: Number(fx.wip.ids.plant), lotId: Number(lotId) }).expect(200)).body as { edges: { from: string; to: string; kind: string; basis: string }[] };

  it('Q20·SC-007 배포 전에 마감된 W/O — 마이그레이션이 LEGACY 줄을 넣고, 추적은 배포 전 규칙 그대로(계보 있으면 계보, 없으면 W/O 단위)', async () => {
    const traced = await oldShape(true);
    const untraced = await oldShape(false);
    for (const wo of [traced, untraced]) expect((await fx.close(wo.workOrderId)).status).toBe(200);
    const legacy = statement('20261129100000_work_order_final_close', 'INSERT INTO production.work_order_final_close');
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(legacy);
      for (const wo of [traced, untraced]) {
        expect(await tx.work_order_final_close.findUnique({ where: { work_order_id: wo.workOrderId } })).toMatchObject({ method_code: 'LEGACY', finalized_by: null });
      }
      throw new Rollback();
    }).catch((error: unknown) => { if (!(error instanceof Rollback)) throw error; });

    for (const wo of [traced, untraced]) await fx.markFinalized(wo.workOrderId, 'LEGACY');
    const genealogy = (await backward(traced.product)).edges.filter((edge) => edge.kind === 'CONSUMED');
    expect(genealogy.map((edge) => [edge.to, edge.basis])).toEqual([[`L:${traced.lot.lotId}`, 'LOT_GENEALOGY_ESTIMATE']]);
    const fallback = (await backward(untraced.product)).edges.filter((edge) => edge.kind === 'CONSUMED');
    expect(fallback.map((edge) => [edge.to, edge.basis])).toEqual([[`L:${untraced.lot.lotId}`, 'WORK_ORDER_ESTIMATE']]);
  });

  it('Q20·R-11 배포 때 진행 중이던 W/O — 최종 마감이 옛 시각 창 계보를 지우고 일괄 매칭으로 바꾼다', async () => {
    const wo = await oldShape(true);
    expect((await fx.finalize(wo.workOrderId)).status).toBe(200);
    expect(await fx.matches(wo.workOrderId)).toEqual([[wo.product, wo.lot.lotId, 100, 'FINAL_CLOSE_ISSUE_ORDER']]);
    expect(await prisma.lot_relation.count({ where: { target_lot_id: wo.product, allocation_method_code: 'INPUT_TIME_WINDOW' } })).toBe(0);
  });

  it('Q20·FR-025·FR-026 Routing — 새 공정 줄은 투입 스캔 켜짐, 일괄 켬은 연동 자동 Routing(RT-<품목>-01)만 남긴다, 자동 Routing 은 꺼짐', async () => {
    const item = await prisma.item.create({ data: {
      item_code: `${fx.prefix}-${fx.run}-AUTO`, item_name: '자동 라우팅 품목', item_type_code: 'FINISHED', base_uom_id: fx.uom, lot_controlled: true,
    } });
    const autoRouting = await prisma.$transaction((tx) => createAutoRouting(tx, {
      itemId: item.item_id, itemCode: item.item_code, processId: fx.wip.ids.p10, operationName: 'OA',
    }));
    const manual = await prisma.routing.create({ data: { item_id: item.item_id, routing_code: `${fx.prefix}-${fx.run}-RT`, routing_version: 1, status_code: 'CONFIRMED' } });
    const fresh = await prisma.routing_operation.create({ data: { routing_id: manual.routing_id, operation_seq: 10, process_id: fx.wip.ids.p10, operation_name: '새 줄' } });
    expect(fresh.material_input_managed).toBe(true);
    const [autoOperation] = await prisma.routing_operation.findMany({ where: { routing_id: autoRouting } });
    expect(autoOperation.material_input_managed).toBe(false);

    const old = await prisma.routing_operation.create({ data: {
      routing_id: manual.routing_id, operation_seq: 20, process_id: fx.wip.ids.p20, operation_name: '옛 줄', material_input_managed: false,
    } });
    const update = statement('20261129110000_routing_input_scan_default', 'UPDATE planning.routing_operation');
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(update);
      expect((await tx.routing_operation.findUniqueOrThrow({ where: { routing_operation_id: old.routing_operation_id } })).material_input_managed).toBe(true);
      expect((await tx.routing_operation.findUniqueOrThrow({ where: { routing_operation_id: autoOperation.routing_operation_id } })).material_input_managed).toBe(false);
      throw new Rollback();
    }).catch((error: unknown) => { if (!(error instanceof Rollback)) throw error; });
  });

  it('Q20·FR-027 배포된 W/O 는 그때 가리킨 공정 줄을 따른다 — 새 Rev 에서 끈 값은 배포된 W/O 의 투입을 바꾸지 않는다', async () => {
    const { workOrderId } = await fx.released('x_10', 100, 1);
    const current = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: workOrderId }, include: { routing_operation: true } });
    const next = await prisma.routing.create({ data: {
      item_id: fx.wip.ids.itemX, routing_code: `${fx.prefix}-${fx.run}-RT2`, routing_version: 2, status_code: 'CONFIRMED',
    } });
    await prisma.routing_operation.create({ data: {
      routing_id: next.routing_id, operation_seq: current.routing_operation.operation_seq, process_id: current.routing_operation.process_id,
      operation_name: '새 Rev — 투입 스캔 끔', material_input_managed: false,
    } });
    const lot = await fx.materialLot('A');
    await fx.consume(workOrderId, lot, 10, AT(3)).expect(201);
    // 실적이 없어 기대 0 — 나간 10 을 현장 반납으로 맞춘다(피처 020 대조).
    await fx.http().post(`/api/production/work-orders/${workOrderId}/close-adjustments`).set('Cookie', fx.cookie).set('Idempotency-Key', randomUUID())
      .send({ kind: 'FIELD_RETURN', lotId: Number(lot.lotId), qty: 10 }).expect(201);
    await fx.returnLot(lot.lotId, 10).expect(201);
    // 확정 Rev 줄 자체는 고칠 수 없다(400 「신규 Rev 를 발행하세요」) — `planning-routing-operation.e2e-spec.ts` 「⛔ 확정된 Rev 는 라인·선후행 저장이 400 STATE_LOCKED 다」.
    await prisma.$transaction((tx) => app.get(WorkOrderFinalizeService).finalizeWithin(tx, workOrderId, 'AUTO'));
  });
});
