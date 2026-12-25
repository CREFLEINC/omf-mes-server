/**
 * 자재창고가 받는 출고 요청 · 피킹 지시의 「자재를 쓸 W/O」(`demandWorkOrders` · client#2727 · 사용자 결정 2026-12-25).
 * 요청을 만들 때 W/O 를 정하는 규칙은 `material-readiness` · `replenishment-demand` 가 본다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `DWO${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';

interface WorkOrder { workOrderId: number; workOrderNo: string }
interface Row { itemId?: number; demandWorkOrders: WorkOrder[] }

describe('자재를 쓸 W/O (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
  });

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  interface Site { key: string; plantId: bigint; prod: Place; mat: Place; lineId: bigint }
  async function site(key: string): Promise<Site> {
    const plantId = await fx.plant(key, HANOI);
    const prod = await fx.warehouse(plantId, `${key}-PROD`);
    const mat = await fx.warehouse(plantId, `${key}-MAT`, 'MATERIAL');
    return { key, plantId, prod, mat, lineId: await fx.line(key, `${key}-L`, await fx.department(`${key}-D`, [prod.warehouseId])) };
  }

  async function released(s: Site, operation: string, productionDate: string): Promise<bigint> {
    const id = await fx.workOrder({ plantKey: s.key, lineId: await fx.lineBeside(s.lineId), operation, productionDate });
    await fx.release(id).expect(200);
    return id;
  }

  async function get(path: string, contract: string, query: object = {}) {
    const res = await request(app.getHttpServer()).get(`/api/logistics/${path}`).query(query).set('Cookie', fx.cookie).expect(200);
    const validate = contractValidator('logistics-01자재창고.json', `GET /logistics/${contract}`);
    validate(res.body);
    expect(validate.errors ?? []).toEqual([]);
    return res.body;
  }

  const ids = (row: Row): bigint[] => row.demandWorkOrders.map((wo) => BigInt(wo.workOrderId));
  const byItem = (rows: Row[]) => new Map(rows.map((row) => [BigInt(row.itemId ?? 0), ids(row)]));

  /** 관리웹 요청 목록 · 상세와 PDA 지시서 목록 · 상세 — 목록과 상세의 머리는 같다. */
  async function seen(requestId: bigint) {
    const row = await prisma.material_issue_request.findUniqueOrThrow({ where: { material_issue_request_id: requestId } });
    const [picking] = await fx.pickings(requestId);
    const pickingId = Number(picking.picking_order_id);
    const web = await get(`material-issue-requests/${requestId}`, 'material-issue-requests/{materialIssueRequestId}');
    const webList = await get('material-issue-requests', 'material-issue-requests', { q: row.issue_request_no, requestTypeCode: row.request_type_code });
    const pda = await get(`picking-orders/${pickingId}`, 'picking-orders/{pickingOrderId}');
    const pdaList = await get('picking-orders', 'picking-orders', { sourceDocumentId: Number(requestId) });
    const listed = (pdaList.items as (Row & { pickingOrderId: number })[]).find((order) => order.pickingOrderId === pickingId);
    expect(webList.items[0].demandWorkOrders).toEqual(web.materialIssueRequest.demandWorkOrders);
    expect(listed?.demandWorkOrders).toEqual(pda.pickingOrder.demandWorkOrders);
    expect(pda.pickingOrder.demandWorkOrders).toEqual(web.materialIssueRequest.demandWorkOrders);
    return { header: ids(pda.pickingOrder), webLines: byItem(web.lines), pdaLines: byItem(pda.lines), first: pda.pickingOrder.demandWorkOrders[0], pickingId };
  }

  it('W/O 출고 요청은 그 W/O — 번호 · 계획 날짜 · 라인 · 만들 품목을 함께 싣는다', async () => {
    const s = await site('S1');
    await fx.stock(s.prod, 'X', 100);
    const wo = await released(s, 'X20', localDate(new Date(), HANOI));
    const [made] = await fx.requests(wo);
    await fx.pickingLineFor(made.material_issue_request_line[0].material_issue_request_line_id);

    const view = await seen(made.material_issue_request_id);
    expect(view.header).toEqual([wo]);
    expect([view.webLines.get(fx.items.X), view.pdaLines.get(fx.items.X)]).toEqual([[wo], [wo]]);
    const row = await prisma.work_order.findUniqueOrThrow({ where: { work_order_id: wo }, include: { production_line: true, item: true } });
    expect(view.first).toEqual({
      workOrderId: Number(wo), workOrderNo: row.work_order_no, planDate: '2026-09-15', plannedStartAt: row.planned_start_at?.toISOString(),
      productionLine: {
        productionLineId: Number(row.production_line_id), lineCode: row.production_line?.line_code, lineName: row.production_line?.line_name, nameVi: null,
      },
      item: { itemId: Number(fx.ids.fg), itemCode: row.item?.item_code, itemName: 'FG', nameVi: null },
    });
  });

  it('직접 만든 보충 요청은 빈 목록이고, 추적 W/O 배포 요청은 배포한 W/O 다', async () => {
    const s = await site('S2');
    await fx.stock(s.mat, 'X', 100);
    const res = await fx.create({ productionWarehouseId: s.prod.warehouseId, lines: [{ item: 'X', qty: 5 }] }).expect(201);
    const requestId = BigInt(res.body.requests[0].materialIssueRequestId);
    const direct = await seen(requestId);
    expect([direct.header, direct.webLines.get(fx.items.X), direct.pdaLines.get(fx.items.X)]).toEqual([[], [], []]);

    // 추적 W/O 배포가 적는 칸 — 배포 자체는 `release-material-request` 가 본다.
    const wo = await fx.workOrder({ plantKey: s.key, lineId: s.lineId, operation: 'X20', productionDate: fx.nextWeekday(s.key, 2) });
    await prisma.material_issue_request.update({ where: { material_issue_request_id: requestId }, data: { demand_work_order_id: wo } });
    const tracked = await seen(requestId);
    expect([tracked.header, tracked.webLines.get(fx.items.X), tracked.pdaLines.get(fx.items.X)]).toEqual([[wo], [wo], [wo]]);
  });

  describe('자재 준비 화면에서 만든 요청 하나 — X 는 두 W/O, Y 는 한 W/O 가 쓴다', () => {
    let s: Site;
    let late: bigint;
    let early: bigint;
    let requestId: bigint;

    beforeAll(async () => {
      s = await site('S3');
      await fx.stock(s.mat, 'X', 100);
      await fx.stock(s.mat, 'Y', 100);
      // 늦은 W/O 를 먼저 만든다 — 번호 순이 아니라 생산일 순으로 나오는지 본다.
      const from = fx.nextWeekday(s.key, 2);
      const to = fx.nextWeekday(s.key, 4);
      const [first, last] = [from, to].sort();
      late = await released(s, 'XYZ', last);
      early = await released(s, 'X20', first);
      const res = await request(app.getHttpServer()).post('/api/logistics/material-readiness/requests')
        .set('Cookie', fx.replenishmentCookie).set('Idempotency-Key', randomUUID())
        .send({
          plantId: Number(s.plantId), productionDateFrom: first, productionDateTo: last,
          lines: ([['X', 40], ['Y', 10]] as const).map(([item, requestedQty]) => ({
            productionWarehouseId: Number(s.prod.warehouseId), itemId: Number(fx.items[item]), requestedQty, carryUnitCount: null, workOrderId: null,
          })),
        })
        .expect(201);
      requestId = (await prisma.material_issue_request.findUniqueOrThrow({ where: { issue_request_no: res.body.issueRequestNos[0] } })).material_issue_request_id;
    });

    it('줄마다 그 자재를 쓸 W/O, 머리는 합친 것 — 생산일이 이른 순', async () => {
      const view = await seen(requestId);
      expect(view.header).toEqual([early, late]);
      for (const lines of [view.webLines, view.pdaLines]) {
        expect(lines.get(fx.items.X)).toEqual([early, late]);
        expect(lines.get(fx.items.Y)).toEqual([late]);
      }
    });

    it('요청 뒤에 생산 창고 재고가 들어와도 그대로다', async () => {
      await fx.stock(s.prod, 'X', 500);
      expect((await seen(requestId)).header).toEqual([early, late]);
    });

    it('취소한 W/O 는 빠진다', async () => {
      await prisma.work_order.update({ where: { work_order_id: late }, data: { status_code: 'CANCELLED' } });
      const view = await seen(requestId);
      expect(view.header).toEqual([early]);
      expect([view.webLines.get(fx.items.X), view.webLines.get(fx.items.Y)]).toEqual([[early], []]);
    });
  });
});
