/**
 * 생산 창고 요청 줄의 준비 상태 — incomingQty · shortageQty(W/O 배포 자재 부족 개편 · 사용자 결정 2026-12-09).
 *
 * 소요 전량 요청이라 「예정 > 가용」은 아직 안 온 양이다. 부족은 자재창고에도 없는 양, 그리고 채울 날(생산일 D-2)이
 * 지났으면 아직 안 온 양 전부다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { workDateAfter } from '../src/core/calendar/issue-work-date';
import { ReplenishmentRunService } from '../src/logistics/replenishment/replenishment-run.service';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { MaterialIssueFixture } from './support/material-issue-fixture';

const PREFIX = `MRD${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';
const BASE = '/api/logistics/material-issue-requests';

describe('출고 요청 줄 준비 상태 (e2e)', () => {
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
    fx = new MaterialIssueFixture(app, prisma, PREFIX);
    await fx.setup();
    fx.ids.p1 = await fx.plant('P1', HANOI);
    fx.ids.p2 = await fx.plant('P2', HANOI);
  });

  afterAll(async () => {
    const own = { source_warehouse_id: { in: warehouseIds } };
    await prisma.replenishment_run_line.deleteMany({ where: { replenishment_run: { warehouse_id: { in: warehouseIds } } } });
    await prisma.picking_line.deleteMany({ where: { picking_order: { warehouse_id: { in: warehouseIds } } } });
    await prisma.picking_order.deleteMany({ where: { warehouse_id: { in: warehouseIds } } });
    await prisma.material_issue_request_line.deleteMany({ where: { material_issue_request: { ...own, work_order_id: null } } });
    await prisma.material_issue_request.deleteMany({ where: { ...own, work_order_id: null } });
    await prisma.replenishment_run.deleteMany({ where: { warehouse_id: { in: warehouseIds } } });
    await fx.cleanup();
    await app.close();
  });

  async function plantWith(plantKey: 'P1' | 'P2', material: [('X' | 'Z'), number][]) {
    const plantId = plantKey === 'P1' ? fx.ids.p1 : fx.ids.p2;
    const production = await fx.warehouse(plantId, `${plantKey}PROD`);
    const source = await fx.warehouse(plantId, `${plantKey}MAT`, 'MATERIAL');
    warehouseIds.push(production.warehouseId, source.warehouseId);
    const lineId = await fx.line(plantKey, 'L', await fx.department(`${plantKey}D`, [production.warehouseId]));
    // 자재창고 재고는 배포 뒤에 넣는다 — 배포 때 있으면 배포가 바로 요청해 「보충이 나가기 전」이 없다.
    const arrive = async () => {
      for (const [item, qty] of material) await fx.stock(source, item, qty);
    };
    return { production, lineId, arrive };
  }

  async function linesOf(workOrderId: bigint) {
    const [row] = await fx.requests(workOrderId);
    const detail = await request(app.getHttpServer()).get(`${BASE}/${row.material_issue_request_id}`).set('Cookie', fx.cookie).expect(200);
    const of = (key: 'X' | 'Y' | 'Z') => detail.body.lines.find((l: { itemId: number }) => l.itemId === Number(fx.items[key]));
    return { requestId: Number(row.material_issue_request_id), X: of('X'), Y: of('Y'), Z: of('Z'), total: detail.body.materialIssueRequest.shortageQtyTotal };
  }

  it('채울 날 전 — 자재창고에 있으면 부족이 아니고, 없는 만큼만 부족 · 보충이 나가면 그 양이 들어오는 중', async () => {
    const { production, lineId, arrive } = await plantWith('P1', [['X', 30], ['Z', 4]]);
    const today = localDate(new Date(), HANOI);
    // 생산일 3근무일 뒤 — 채울 날(D-2)이 내일 이후라 아직 늦지 않았다.
    const workOrder = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'XYZ', productionDate: workDateAfter(today, 5, 3) });
    await fx.release(workOrder).expect(200);
    await arrive();

    let lines = await linesOf(workOrder);
    expect(lines.X).toMatchObject({ requestedQty: 20, incomingQty: 0, shortageQty: 0, dynamicShortageQty: 0 });
    expect(lines.Y).toMatchObject({ incomingQty: 0, shortageQty: 10 });
    expect(lines.Z).toMatchObject({ incomingQty: 0, shortageQty: 6 });
    expect(lines.total).toBe(16);
    const found = await request(app.getHttpServer()).get(BASE).query({ hasShortage: true, sourceWarehouseId: Number(production.warehouseId) }).set('Cookie', fx.cookie).expect(200);
    expect(found.body.items.map((i: { materialIssueRequestId: number }) => i.materialIssueRequestId)).toEqual([lines.requestId]);

    await app.get(ReplenishmentRunService).runNow(Number(production.warehouseId), Number(fx.ids.user));
    lines = await linesOf(workOrder);
    expect(lines.X).toMatchObject({ incomingQty: 20, shortageQty: 0 });
    expect(lines.Z).toMatchObject({ incomingQty: 4, shortageQty: 6 });
    expect(lines.Y).toMatchObject({ incomingQty: 0, shortageQty: 10 });
  });

  it('채울 날이 지났으면 자재창고에 있어도 생산 창고에 없는 양 전부가 부족', async () => {
    const { lineId, arrive } = await plantWith('P2', [['X', 100]]);
    const today = localDate(new Date(), HANOI);
    const workOrder = await fx.workOrder({ plantKey: 'P2', lineId, operation: 'XYZ', productionDate: workDateAfter(today, 5, 1) });
    await fx.release(workOrder).expect(200);
    await arrive();

    const lines = await linesOf(workOrder);
    expect(lines.X).toMatchObject({ incomingQty: 0, shortageQty: 20 });
    expect(lines.Y).toMatchObject({ shortageQty: 10 });
  });
});
