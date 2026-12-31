/**
 * 이미 배포한 W/O 의 자재 요청 정리(사용자 결정 2026-12-26) — 담는 자재 유형을 정하기 전에 배포해 부자재(W)가 원자재 생산 창고(A)로 잡힌
 * 요청 줄을 부자재 생산 창고(B)의 요청으로 옮기고, 모자란 자재를 자재창고에 요청한다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { DocumentStateService } from '../src/core/document-state';
import { NumberingService } from '../src/core/numbering';
import { PickingHandoverNotifier } from '../src/core/picking';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { ReleaseMaterialRequest } from '../src/logistics/material-readiness/release-material-request';
import { ReleasedWorkOrderRequests } from '../src/logistics/material-readiness/released-work-order-requests';
import { ITEMS } from './support/material-issue-fixture';
import { ReplenishmentFixture } from './support/replenishment-fixture';

const PREFIX = `RWR${randomUUID().slice(0, 6)}`;

describe('이미 배포한 W/O 의 자재 요청 정리 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  let service: ReleasedWorkOrderRequests;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    await prisma.item.update({ where: { item_id: fx.items.W }, data: { item_type_code: 'SUBSIDIARY_MATERIAL' } });
    // 배포가 자재창고에 요청하기 전의 W/O — 옛 배포다.
    jest.spyOn(app.get(ReleaseMaterialRequest), 'afterRelease').mockResolvedValue();
    service = new ReleasedWorkOrderRequests(prisma, app.get(NumberingService), app.get(DocumentStateService), app.get(PickingHandoverNotifier));
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  /** 원자재 A ← matA, 부자재 B ← matB. W/O 소요는 W 20 · V 10 · X 30 이고 W 만 부자재다. */
  async function site(key: string) {
    const plantId = await fx.plant(key);
    const [A, B] = [await fx.warehouse(plantId, `${key}-A`), await fx.warehouse(plantId, `${key}-B`)];
    const [matA, matB] = [await fx.warehouse(plantId, `${key}-MA`, 'MATERIAL'), await fx.warehouse(plantId, `${key}-MB`, 'MATERIAL')];
    const lineId = await fx.line(key, `${key}-L`, await fx.department(`${key}-D`, [A.warehouseId, B.warehouseId]));
    for (const [production, material] of [[A, matA], [B, matB]]) {
      await prisma.warehouse.update({ where: { warehouse_id: production.warehouseId }, data: { replenish_source_warehouse_id: material.warehouseId } });
    }
    return {
      plantId, A, B, matA, matB,
      release: async (productionDate = localDate(new Date(), 'Asia/Ho_Chi_Minh')) => {
        const id = await fx.workOrder({ plantKey: key, lineId: await fx.lineBeside(lineId), operation: 'WVX', productionDate });
        await fx.release(id).expect(200);
        return id;
      },
      assignTypes: () => prisma.warehouse.update({ where: { warehouse_id: B.warehouseId }, data: { handled_item_type_codes: ['SUBSIDIARY_MATERIAL'] } }),
    };
  }

  /** W/O 출고 요청 — [창고, 상태, 줄, 열린 지시서 수]. */
  async function requestsOf(workOrderId: bigint) {
    const rows = await fx.requests(workOrderId);
    return Promise.all(rows.map(async (row) => [
      row.source_warehouse_id, row.status_code,
      row.material_issue_request_line.map((line) => `${ITEMS.find((key) => fx.items[key] === line.item_id)}${line.requested_qty.toNumber()}`).sort().join(' '),
      (await fx.pickings(row.material_issue_request_id)).filter((order) => order.status_code === 'REGISTERED').length,
    ]));
  }
  const demandOf = async (workOrderId: bigint) => (await prisma.material_issue_request.findMany({
    where: { demand_work_order_id: workOrderId }, include: { material_issue_request_line: { orderBy: { item_id: 'asc' } }, location: true }, orderBy: { source_warehouse_id: 'asc' },
  })).flatMap((row) => row.material_issue_request_line.map((line) => [row.source_warehouse_id, row.location?.warehouse_id, line.item_id, line.requested_qty.toNumber()]));

  it('부자재 줄을 부자재 생산 창고의 새 요청으로 옮겨 배포하고, 모자란 자재를 짝 자재창고에 요청한다 — 다시 돌려도 그대로다', async () => {
    const s = await site('P1');
    const wo = await s.release();
    expect(await requestsOf(wo)).toEqual([[s.A.warehouseId, 'REGISTERED', 'V10 W20 X30', 1]]);
    await s.assignTypes();
    await fx.stock(s.matA, 'X', 100);
    await fx.stock(s.matB, 'W', 100);

    const plan = await service.plan(s.plantId);
    expect(plan.moves).toEqual([expect.objectContaining({ itemCode: `${PREFIX}-W`, qty: 20, from: `${PREFIX}-P1-A`, to: `${PREFIX}-P1-B` })]);
    expect((await requestsOf(wo)).length).toBe(1);

    const done = await service.apply(s.plantId);
    expect(done).toMatchObject({ movedLines: 1, failures: [] });
    const moved = [[s.A.warehouseId, 'REGISTERED', 'V10 X30', 1], [s.B.warehouseId, 'REGISTERED', 'W20', 1]];
    expect(await requestsOf(wo)).toEqual(moved);
    // V 는 자재창고에 재고가 없어도 요청한다.
    const asked = [
      [s.matA.warehouseId, s.A.warehouseId, fx.items.X, 30], [s.matA.warehouseId, s.A.warehouseId, fx.items.V, 10], [s.matB.warehouseId, s.B.warehouseId, fx.items.W, 20],
    ];
    expect(await demandOf(wo)).toEqual(asked);

    expect(await service.apply(s.plantId)).toEqual({ movedLines: 0, requestNos: [], failures: [] });
    expect(await requestsOf(wo)).toEqual(moved);
    expect(await demandOf(wo)).toEqual(asked);
  });

  it('이미 집은 줄과 지금 창고에 재고가 있는 줄은 옮기지 않는다', async () => {
    const s = await site('P2');
    const picked = await s.release();
    const [request] = await fx.requests(picked);
    const lot = await fx.stock(s.A, 'W', 20);
    await s.assignTypes();
    await fx.stock(s.B, 'W', 500);
    // 지금 규칙으로 배포하면 재고가 더 많은 B 지만, A 에도 있으니 옮길 까닭이 없다.
    expect((await service.plan(s.plantId)).moves).toEqual([]);

    await fx.pickingLineFor(request.material_issue_request_line.find((row) => row.item_id === fx.items.W)?.material_issue_request_line_id as bigint);
    await prisma.inventory_balance.updateMany({ where: { lot_id: lot }, data: { picked_qty: 20 } });
    expect((await service.plan(s.plantId)).moves).toEqual([]);
    expect(await service.apply(s.plantId)).toMatchObject({ movedLines: 0 });
    expect(await requestsOf(picked)).toEqual([[s.A.warehouseId, 'REGISTERED', 'V10 W20 X30', 1]]);
  });

  it('대기 요청은 대기로 옮기고, 줄이 남지 않은 요청은 취소한다', async () => {
    const s = await site('P3');
    const wo = await s.release(fx.nextWeekday('P3', 2));
    await prisma.material_issue_request_line.deleteMany({ where: { material_issue_request: { work_order_id: wo }, item_id: { not: fx.items.W } } });
    await s.assignTypes();

    expect(await service.apply(s.plantId)).toMatchObject({ movedLines: 1, failures: [] });

    expect(await requestsOf(wo)).toEqual([[s.A.warehouseId, 'CANCELLED', '', 0], [s.B.warehouseId, 'WAITING', 'W20', 0]]);
  });

  it('남은 줄이 다 나간 요청은 출고 완료로 닫는다', async () => {
    const s = await site('P4');
    const wo = await s.release();
    await prisma.material_issue_request_line.updateMany({
      where: { material_issue_request: { work_order_id: wo }, item_id: { not: fx.items.W } }, data: { issued_qty: 30, requested_qty: 30 },
    });
    await s.assignTypes();

    await service.apply(s.plantId);

    expect(await requestsOf(wo)).toEqual([[s.A.warehouseId, 'POSTED', 'V30 X30', 0], [s.B.warehouseId, 'REGISTERED', 'W20', 1]]);
  });
});
