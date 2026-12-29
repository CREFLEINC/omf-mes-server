/**
 * 라인에 남을 양(사용자 결정 2026-12-28) — 앞 W/O 가 라인에 남길 양은 같은 라인의 뒤 W/O 가 이어 쓰므로 자재 창고에 다시 요청하지 않는다.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { workDateAfter } from '../src/core/calendar/issue-work-date';
import { readinessLines } from '../src/logistics/material-readiness/readiness-allocation';
import { ReplenishmentRunService } from '../src/logistics/replenishment/replenishment-run.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { AUTO_ISSUE_REMARK } from '../src/production/material-consumption/bag-auto-issue';
import { HANOI, Place, Scene, WholeLotFixture } from './support/whole-lot-fixture';

const PREFIX = `LLO${randomUUID().slice(0, 6)}`;
const HOUR = 3_600_000;

describe('라인에 남을 양 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: WholeLotFixture;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new WholeLotFixture(app, prisma, PREFIX);
    await fx.setup();
    await prisma.item.update({
      where: { item_id: fx.items.X },
      data: { default_production_lot_size: 1000, default_lot_storage_uom_id: fx.ids.uom, default_package_count: 1, default_package_uom_id: fx.ids.uom },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  /** 생산 창고 · 라인과 1,000 들이 X 가 쌓인 자재 창고. */
  async function scene(): Promise<Scene & { mat: Place }> {
    const s = await fx.scene();
    const mat = await fx.warehouse(fx.ids.p1, `${s.code}-MAT`, 'MATERIAL');
    await fx.stock(mat, 'X', 5000);
    await fx.manage(s.wh, 'X', mat.warehouseId);
    return { ...s, mat };
  }

  /** 라인의 `turn` 번째 W/O 를 배포한다 — X 20 을 쓴다. */
  async function release(lineId: bigint, turn: number, productionDate = fx.today): Promise<bigint> {
    const id = await fx.workOrder({ plantKey: 'P1', lineId, operation: 'X20', productionDate });
    await prisma.work_order.update({ where: { work_order_id: id }, data: { planned_start_at: new Date(Date.parse(`${productionDate}T01:00:00.000Z`) + turn * HOUR) } });
    await fx.release(id).expect(200);
    return id;
  }

  /** 이 생산 창고로 낸 자재 창고 요청의 수량 — 낸 순서. */
  const asked = async (s: Scene) => (await prisma.material_issue_request_line.findMany({
    where: { material_issue_request: { request_type_code: 'REPLENISHMENT', location: { warehouse_id: s.wh } } }, orderBy: { material_issue_request_line_id: 'asc' },
  })).map((line) => line.requested_qty.toNumber());

  /** W/O 마다 [필요, 라인에 남을 양, 재고, 출고 대기, 부족]. */
  async function readiness(s: Scene, workOrderIds: bigint[]): Promise<number[][]> {
    const lines = await readinessLines(prisma, { plantId: fx.ids.p1, timezone: HANOI, days: 5 }, { productionWarehouseId: s.wh });
    return workOrderIds.map((id) => lines.filter((line) => line.workOrderId === id)
      .flatMap((line) => [line.requiredQty, line.lineLeftoverQty, line.stockQty, line.pendingIssueQty, line.shortageQty].map(Number)));
  }

  /** 생산 창고에 온 봉지를 W/O 가 통째로 가져간다. */
  async function takeBag(s: Scene, workOrderId: bigint): Promise<bigint> {
    const { lotId, lotNo } = await fx.lot(s.l1, 'X', 1000);
    const [request] = await fx.requests(workOrderId);
    const [order] = await fx.pickings(request.material_issue_request_id);
    const orderId = Number(order.picking_order_id);
    await fx.pickLot(orderId, lotNo).expect(200);
    await fx.complete(orderId, { token: (await fx.preview(orderId).expect(200)).body.token }).expect(200);
    return lotId;
  }

  it('여러 라인의 W/O 여섯은 1,000 봉지 하나만 요청한다 — 라인마다 따로 보내지 않는다(PL13 답변 2026-12-28)', async () => {
    const s = await scene();
    const beside = await fx.lineBeside(s.lineId);
    for (const turn of [0, 1, 2, 3, 4, 5]) await release(turn % 2 === 0 ? s.lineId : beside, turn);
    expect(await asked(s)).toEqual([1000]);
  });

  it('⭐ 앞 W/O 가 봉지를 가져간 뒤 배포한 같은 라인 W/O 는 요청하지 않고, 그 봉지가 보류되면 다시 모자라다', async () => {
    const s = await scene();
    const first = await release(s.lineId, 0);
    await prisma.material_issue_request.updateMany({ where: { location: { warehouse_id: s.wh } }, data: { closed_at: new Date() } });
    const bag = await takeBag(s, first);

    const [second, third] = [await release(s.lineId, 1), await release(s.lineId, 2)];

    expect(await asked(s)).toEqual([1000]);
    expect(await readiness(s, [second, third])).toEqual([[20, 20, 0, 0, 0], [20, 20, 0, 0, 0]]);
    const elsewhere = await release(await fx.lineBeside(s.lineId), 1);
    expect(await asked(s)).toEqual([1000, 1000]);
    expect(await readiness(s, [elsewhere])).toEqual([[20, 0, 0, 20, 0]]);

    await prisma.lot.update({ where: { lot_id: bag }, data: { status_code: 'DEFECTIVE' } });
    expect((await readiness(s, [second, third])).map(([, leftover]) => leftover)).toEqual([0, 0]);
  });

  it('앞 W/O 를 마감해도 남은 자재를 넘기기 전(살아 있는 이관 예정)이면 남을 양을 세고, 정리하면 세지 않는다(#537)', async () => {
    const s = await scene();
    const first = await release(s.lineId, 0);
    await takeBag(s, first);
    const second = await release(s.lineId, 1);
    expect(await prisma.work_order_transfer_plan.count({ where: { from_work_order_id: first, status_code: 'PLANNED' } })).toBe(1);

    await prisma.work_order.update({ where: { work_order_id: first }, data: { status_code: 'CLOSED' } });
    expect((await readiness(s, [second])).map(([, leftover]) => leftover)).toEqual([20]);

    await prisma.work_order_transfer_plan.updateMany({ where: { from_work_order_id: first }, data: { status_code: 'SETTLED', settle_reason_code: 'STEP_DONE', settled_at: new Date() } });
    expect((await readiness(s, [second])).map(([, leftover]) => leftover)).toEqual([0]);
  });

  it('라인에 남을 양으로 다 덮이는 W/O 를 배포할 때 다른 라인의 부족을 대신 요청하지 않는다', async () => {
    const s = await scene();
    const first = await release(s.lineId, 0);
    await release(await fx.lineBeside(s.lineId), 1);
    await prisma.material_issue_request.updateMany({ where: { location: { warehouse_id: s.wh } }, data: { closed_at: new Date() } });
    await takeBag(s, first);

    await release(s.lineId, 2);

    expect(await asked(s)).toEqual([1000]);
  });

  it('투입 스캔이 봉지째 만든 자동 출고 요청은 앞 W/O 의 필요량으로 세지 않는다', async () => {
    const s = await scene();
    const first = await release(s.lineId, 0);
    await takeBag(s, first);
    await prisma.material_issue_request.create({
      data: {
        issue_request_no: `${PREFIX}-AUTO`, work_order_id: first, status_code: 'REGISTERED', source_warehouse_id: s.wh, whole_lot: true, closed_at: new Date(),
        remarks: AUTO_ISSUE_REMARK, material_issue_request_line: { create: [{ line_no: 1, item_id: fx.items.X, requested_qty: 1000, uom_id: fx.ids.uom, whole_lot: true }] },
      },
    });

    expect(await readiness(s, [await release(s.lineId, 1)])).toEqual([[20, 20, 0, 0, 0]]);
  });

  describe('자동 보충', () => {
    /** 앞 W/O 가 봉지를 가져가 980 을 남기고, 같은 라인의 뒤 W/O 를 배포했다 — 출고 작업일 전이라 이관 예정이 아직 없다. */
    async function carried(): Promise<{ s: Scene; bag: bigint }> {
      const s = await scene();
      const first = await release(s.lineId, 0);
      await prisma.material_issue_request.updateMany({ where: { location: { warehouse_id: s.wh } }, data: { closed_at: new Date() } });
      const bag = await takeBag(s, first);
      const second = await release(s.lineId, 1, workDateAfter(fx.today, 5, 2));
      expect(await prisma.work_order_transfer_plan.count({ where: { to_work_order_id: second } })).toBe(0);
      return { s, bag };
    }
    const run = (s: Scene) => app.get(ReplenishmentRunService).runNow(Number(s.wh), Number(fx.ids.user));

    it('⭐ 라인에 남을 양으로 덮이는 W/O 때문에 요청하지 않고, 그 봉지가 불량이 되면 요청한다', async () => {
      const { s, bag } = await carried();
      await prisma.replenishment_item.deleteMany({ where: { warehouse_id: s.wh } });

      expect((await run(s)).lines).toEqual([]);

      await prisma.lot.update({ where: { lot_id: bag }, data: { status_code: 'DEFECTIVE' } });
      expect((await run(s)).lines).toMatchObject([{ resultCode: 'CREATED', requestedQty: 1000, demandQty: 20 }]);
    });

    it('최소 재고를 볼 때도 라인에 남을 양으로 덮이는 W/O 몫은 나갈 양에서 뺀다', async () => {
      const { s } = await carried();
      expect((await run(s)).lines).toMatchObject([{ basisCode: 'MANAGED', usableQty: 0, demandQty: 0 }]);
    });
  });
});
