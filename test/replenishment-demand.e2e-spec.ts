/**
 * 생산 창고 채우기 — 배포된 W/O 의 출고 예정(사용자 결정 2026-12-09).
 *
 * 관리 품목이 아니어도 생산일이 3근무일 뒤까지인 W/O 의 출고 예정이 생산 창고 재고 + 들어오는 중을 넘으면 그만큼 채운다.
 * 원천은 재고가 가장 많은 자재창고이고, 모자라면 있는 만큼만 요청하고 나머지는 다음 실행 때 다시 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { workDateAfter } from '../src/core/calendar/issue-work-date';
import { ReplenishmentRunService } from '../src/logistics/replenishment/replenishment-run.service';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { ReleaseMaterialRequest } from '../src/production/work-order/release-material-request';
import { MaterialIssueFixture } from './support/material-issue-fixture';

const PREFIX = `RPD${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

describe('생산 창고 채우기 — 출고 예정 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: MaterialIssueFixture;
  const warehouseIds: bigint[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    // 배포가 바로 요청하면 채울 부족이 없다 — 배포 때 요청을 못 만든 W/O 로 둔다.
    jest.spyOn(app.get(ReleaseMaterialRequest), 'afterRelease').mockResolvedValue();
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1', HANOI);
  });

  afterAll(async () => {
    const own = { source_warehouse_id: { in: warehouseIds } };
    await prisma.replenishment_item.deleteMany({ where: { warehouse_id: { in: warehouseIds } } });
    await prisma.replenishment_run_line.deleteMany({ where: { replenishment_run: { warehouse_id: { in: warehouseIds } } } });
    await prisma.picking_line.deleteMany({ where: { picking_order: { warehouse_id: { in: warehouseIds } } } });
    await prisma.picking_order.deleteMany({ where: { warehouse_id: { in: warehouseIds } } });
    await prisma.material_issue_request_line.deleteMany({ where: { material_issue_request: { ...own, work_order_id: null } } });
    await prisma.material_issue_request.deleteMany({ where: { ...own, work_order_id: null } });
    await prisma.replenishment_run.deleteMany({ where: { warehouse_id: { in: warehouseIds } } });
    await fx.cleanup();
    await app.close();
  });

  it('생산일 3근무일 안 W/O 의 출고 예정만 센다 — 재고 많은 자재창고에서 모자란 만큼, 자재창고에 모자라면 있는 만큼 · 다음 실행은 들어오는 중을 뺀다', async () => {
    const production = await fx.warehouse(fx.ids.p1, 'PROD');
    const small = await fx.warehouse(fx.ids.p1, 'M1', 'MATERIAL');
    const large = await fx.warehouse(fx.ids.p1, 'M2', 'MATERIAL');
    warehouseIds.push(production.warehouseId, small.warehouseId, large.warehouseId);
    await fx.stock(production, 'X', 5);
    await fx.stock(small, 'X', 30);
    await fx.stock(small, 'Z', 4);
    await fx.stock(large, 'X', 100);
    const department = await fx.department('D', [production.warehouseId]);
    const lineId = await fx.line('P1', 'L', department);

    const today = localDate(new Date(), HANOI);
    // 생산일 2근무일 뒤 — 출고 작업일이 내일이라 대기로 남는다(피킹이 재고를 집지 않는다).
    const soon = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: workDateAfter(today, 5, 2) });
    const later = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X50', productionDate: workDateAfter(today, 5, 10) });
    await fx.release(soon).expect(200);
    await fx.release(later).expect(200);

    const runs = app.get(ReplenishmentRunService);
    const first = await runs.runNow(Number(production.warehouseId), Number(fx.ids.user));
    const lineOf = (body: typeof first, key: 'X' | 'Y' | 'Z') => body.lines.find((l) => l.itemId === Number(fx.items[key]));
    expect(first.checkedItemCount).toBe(3);
    // X: 예정 20(뒤의 50 은 3근무일 밖) − 가용 5 = 15 → 많은 M2 에서.
    expect(lineOf(first, 'X')).toMatchObject({ resultCode: 'CREATED', requestedQty: 15, shortageQty: 0, basisCode: 'DEMAND', demandQty: 20 });
    // Z: 10 모자란데 M1 에 4 뿐 → 4 만 · 부족 6. Y: 어느 자재창고에도 없다 → 요청 없이 부족 10.
    expect(lineOf(first, 'Z')).toMatchObject({ resultCode: 'SHORTAGE', requestedQty: 4, shortageQty: 6, basisCode: 'DEMAND' });
    expect(lineOf(first, 'Y')).toMatchObject({ resultCode: 'NO_SOURCE_STOCK', requestedQty: 0, shortageQty: 10, issueRequestNo: null });
    const sources = await prisma.material_issue_request.findMany({
      where: { replenishment_origin_code: 'AUTO', location: { warehouse_id: production.warehouseId } },
      select: { source_warehouse_id: true, material_issue_request_line: { select: { item_id: true } } },
      orderBy: { source_warehouse_id: 'asc' },
    });
    expect(sources.map((r) => [r.source_warehouse_id, r.material_issue_request_line.map((l) => l.item_id)])).toEqual([
      [small.warehouseId, [fx.items.Z]],
      [large.warehouseId, [fx.items.X]],
    ]);

    // 다음 실행 — X 는 들어오는 중 15 로 채워져 줄이 없다. Z 는 M1 에 더 없어 부족 6 이 그대로, Y 도 그대로.
    const second = await runs.runNow(Number(production.warehouseId), Number(fx.ids.user));
    expect(lineOf(second, 'X')).toBeUndefined();
    expect(lineOf(second, 'Z')).toMatchObject({ resultCode: 'NO_SOURCE_STOCK', shortageQty: 6 });
    expect(lineOf(second, 'Y')).toMatchObject({ resultCode: 'NO_SOURCE_STOCK', shortageQty: 10 });
  });

  it('요청 줄에 그 자재가 모자란 W/O 를 남긴다 — 생산일이 이른 W/O 부터 재고로 덮고, 최소 재고만 채우는 줄에는 남기지 않는다', async () => {
    const production = await fx.warehouse(fx.ids.p1, 'PRODW');
    const material = await fx.warehouse(fx.ids.p1, 'M3', 'MATERIAL');
    warehouseIds.push(production.warehouseId, material.warehouseId);
    await fx.stock(production, 'X', 25);
    await fx.stock(production, 'Y', 20);
    for (const item of ['X', 'Y', 'Z'] as const) await fx.stock(material, item, 1_000);
    // Y 는 재고가 수요를 딱 덮지만 최소 재고(5) 아래라 유지량까지 채운다.
    await prisma.replenishment_item.create({
      data: { warehouse_id: production.warehouseId, item_id: fx.items.Y, reorder_point_qty: 5, target_qty: 50, source_warehouse_id: material.warehouseId },
    });
    const line = await fx.line('P1', 'LW', await fx.department('DW', [production.warehouseId]));
    const today = localDate(new Date(), HANOI);
    const release = async () => {
      const workOrderId = await fx.workOrder({ plantKey: 'P1', lineId: await fx.lineBeside(line), operation: 'XYZ', productionDate: workDateAfter(today, 5, 2) });
      await fx.release(workOrderId).expect(200);
      return workOrderId;
    };
    const late = await release();
    const early = await release();
    // 나중에 만든 W/O 의 생산일을 앞당긴다 — 만든 순서가 아니라 생산일 순으로 덮는다.
    await prisma.work_order.update({ where: { work_order_id: early }, data: { planned_start_at: new Date() } });

    await app.get(ReplenishmentRunService).runNow(Number(production.warehouseId), Number(fx.ids.user));
    const linesOf = () => prisma.material_issue_request_line.findMany({
      where: { material_issue_request: { source_warehouse_id: material.warehouseId } },
      select: { item_id: true, requested_qty: true, demand: { select: { work_order_id: true }, orderBy: { work_order_id: 'asc' } } },
      orderBy: { material_issue_request_line_id: 'asc' },
    });
    const made = await linesOf();
    const of = (key: 'X' | 'Y' | 'Z', rows = made) => {
      const row = rows.findLast((l) => l.item_id === fx.items[key]);
      return [row?.requested_qty.toNumber(), row?.demand.map((d) => d.work_order_id)];
    };
    expect(of('X')).toEqual([15, [late]]);
    expect(of('Y')).toEqual([50, []]);
    expect(of('Z')).toEqual([20, [late, early]]);

    // 다음 실행 — 들어오는 중인 15 도 앞의 두 W/O 를 덮는다. 새 W/O 만 남는다.
    const next = await release();
    await app.get(ReplenishmentRunService).runNow(Number(production.warehouseId), Number(fx.ids.user));
    expect(of('X', await linesOf())).toEqual([20, [next]]);
  });
});
