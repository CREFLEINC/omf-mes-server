/**
 * 생산에 모자란 자재(사용자 결정 2026-12-25) — 적치 대기 목록의 두 칸 · 찾기 · 정렬, 받은 LOT 을 뺀 라벨 발행 · 입하 목록의 두 칸.
 * 공장 P1: 생산 창고 PROD · PROD2, 자재창고 MAT. W/O 는 d1 에 XYZ(X 20 · Y 10 · Z 10 · PROD), d2 에 X50(X 50 · PROD2), 그 다음 주에 X20(X 20 · PROD2).
 * X 는 PROD 5 · MAT 30, Z 는 MAT 10, Y 는 어디에도 없다. 공장 T 는 추적 W/O(출고 요청 줄 없음)만 있다.
 * 공장 R 은 X 20 · Y 10 · Z 10 이 필요한데 재고가 없고, 시험마다 받은 LOT 을 바꿔 세운다.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { weeklyWorkingDays } from '../src/app/policy/working-days';
import { issueWorkDate } from '../src/core/calendar/issue-work-date';
import { localDate } from '../src/planning/production-plan/plan-window';
import { PrismaService } from '../src/prisma/prisma.service';
import { ItemKey } from './support/material-issue-fixture';
import { Place, ReplenishmentFixture } from './support/replenishment-fixture';
import { contractValidator } from './support/wip-lot-fixture';

const PREFIX = `MSH${randomUUID().slice(0, 6)}`;
const HANOI = 'Asia/Ho_Chi_Minh';
const PENDING = '/api/logistics/putaway-pending-lots';
const PO_LINES = '/api/logistics/purchase-order-lines';
const LABEL_LINES = '/api/logistics/material-lot-purchase-order-lines';

interface Row { lotNo: string; itemCode: string; shortageQty: number; shortageDate: string | null }

describe('생산에 모자란 자재 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fx: ReplenishmentFixture;
  const w: Record<string, Place> = {};
  let due1: string;
  let due2: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, 'api');
    await app.init();
    prisma = app.get(PrismaService);
    fx = new ReplenishmentFixture(app, prisma, PREFIX);
    await fx.setup();
    const role = await prisma.role.findUniqueOrThrow({ where: { role_code: `${PREFIX}-R12` } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'M-01-05' } });
    await prisma.role_permission.create({ data: { role_id: role.role_id, permission_code: 'W-01-14' } });
    await prisma.item.update({ where: { item_id: fx.items.Y }, data: { item_name: '육각 볼트' } });

    fx.ids.p1 = await fx.plant('P1');
    w.PROD = await fx.warehouse(fx.ids.p1, 'PROD');
    w.PROD2 = await fx.warehouse(fx.ids.p1, 'PROD2');
    w.MAT = await fx.warehouse(fx.ids.p1, 'MAT', 'MATERIAL');
    const line = await fx.line('P1', 'L', await fx.department('D', [w.PROD.warehouseId, w.PROD2.warehouseId]));
    const d1 = fx.nextWeekday('P1', 2);
    const d2 = fx.nextWeekday('P1', 4);
    const [first, second] = d1 < d2 ? [d1, d2] : [d2, d1];
    const days = await weeklyWorkingDays(prisma, fx.ids.p1, localDate(new Date(), HANOI));
    [due1, due2] = [issueWorkDate(first, days, 2), issueWorkDate(second, days, 2)];
    const release = async (operation: string, productionDate: string, from: Place) => {
      const id = await fx.workOrder({ plantKey: 'P1', lineId: await fx.lineBeside(line), operation, productionDate });
      await fx.release(id).expect(200);
      await prisma.material_issue_request.updateMany({ where: { work_order_id: id }, data: { source_warehouse_id: from.warehouseId } });
    };
    // 늦은 W/O 를 먼저 배포한다 — 덮는 순서가 만든 순서가 아니라 생산일 순인지 본다.
    await release('X20', fx.nextWeekday('P1', 3, 15), w.PROD2);
    await release('X50', second, w.PROD2);
    await release('XYZ', first, w.PROD);
    await fx.stock(w.PROD, 'X', 5);
    await fx.stock(w.MAT, 'X', 30);
    await fx.stock(w.MAT, 'Z', 10);

    await pendingLot(fx.ids.p1, '1Z', 'Z');
    await pendingLot(fx.ids.p1, '2V', 'V');
    await pendingLot(fx.ids.p1, '3X', 'X');
    await pendingLot(fx.ids.p1, '4XD', 'X', 'DEFECTIVE');
    await pendingLot(fx.ids.p1, '5Y', 'Y');
  }, 120_000);

  afterAll(async () => {
    await fx.cleanup();
    await app.close();
  });

  /** 받아서 마감한 적치 대기 LOT(입하 LOT 없는 이전 흐름 — LOT 번호 순으로 나온다). */
  async function pendingLot(plantId: bigint, tag: string, item: ItemKey, status = 'NORMAL'): Promise<bigint> {
    return (await prisma.lot.create({
      data: { lot_no: `${PREFIX}-${tag}`, item_id: fx.items[item], lot_type_code: 'MATERIAL', plant_id: plantId, initial_qty: 10, uom_id: fx.ids.uom,
        source_type_code: 'INBOUND_RECEIPT_LINE', source_id: 0, status_code: status },
    })).lot_id;
  }

  async function pending(query: Record<string, string | number> = {}, plantId = fx.ids.p1): Promise<{ items: Row[]; page: { total: number } }> {
    const res = await request(app.getHttpServer()).get(PENDING).query({ plantId: Number(plantId), ...query }).set('Cookie', fx.replenishmentCookie).expect(200);
    const validate = contractValidator('logistics-01자재창고.json', 'GET /logistics/putaway-pending-lots');
    expect(validate(res.body)).toBe(true);
    return res.body as { items: Row[]; page: { total: number } };
  }
  const tags = (rows: Row[]) => rows.map((row) => row.lotNo.slice(PREFIX.length + 1));
  const shortage = async (tag: string, plantId = fx.ids.p1) => {
    const row = (await pending({}, plantId)).items.find((item) => item.lotNo === `${PREFIX}-${tag}`) as Row;
    return [row.shortageQty, row.shortageDate];
  };

  it('생산 창고와 자재창고 재고로 다 채워지면 0 이고 날짜가 없다 — 필요한 W/O 가 없는 자재도', async () => {
    expect(await shortage('1Z')).toEqual([0, null]);
    expect(await shortage('2V')).toEqual([0, null]);
  });

  it('생산 창고가 둘이어도 자재창고 재고를 두 번 쓰지 않고, 날짜는 처음 모자라는 W/O 의 도착 기한이다', async () => {
    // d1 은 PROD 5 + MAT 15 로 되고, d2 는 50 가운데 남은 MAT 15 만 받아 35, 그 다음 주는 20 전부 모자라다.
    expect(await shortage('3X')).toEqual([55, due2]);
  });

  it('자재창고에 재고가 없어 보충 요청이 없는 자재도 모자란 양이 나온다 — 자재창고 단말에서도 같다', async () => {
    const asked = await fx.create({ productionWarehouseId: w.PROD.warehouseId, lines: [{ item: 'Y', qty: 10, source: w.MAT.warehouseId }] });
    expect(asked.status).toBe(409);
    expect(await shortage('5Y')).toEqual([10, due1]);
    const terminal = await prisma.terminal.create({
      data: { terminal_code: `${PREFIX}-T1`, plant_id: fx.ids.p1, terminal_type_code: 'MOBILE', status_code: 'RUNNING', warehouse_id: w.MAT.warehouseId },
    });
    const token = app.get(JwtService).sign({
      sub: Number(terminal.terminal_id), typ: 'terminal', tv: terminal.token_version, terminalCode: terminal.terminal_code, plantId: Number(fx.ids.p1),
    });
    const res = await request(app.getHttpServer()).get(PENDING).query({ sort: 'shortage' }).set('Authorization', `Bearer ${token}`).expect(200);
    expect(res.body.items[0]).toMatchObject({ lotNo: `${PREFIX}-5Y`, shortageQty: 10, shortageDate: due1 });
  });

  it('불량 LOT 은 모자란 자재여도 0 이다', async () => {
    expect(await shortage('4XD')).toEqual([0, null]);
  });

  it('sort=shortage 는 쪽을 나누기 전에 모자란 자재 → 이른 날 → 원래 순서로 세운다', async () => {
    expect(tags((await pending()).items)).toEqual(['1Z', '2V', '3X', '4XD', '5Y']);
    expect(tags((await pending({ sort: 'shortage' })).items)).toEqual(['5Y', '3X', '1Z', '2V', '4XD']);
    const page = await pending({ sort: 'shortage', size: 2 });
    expect(tags(page.items)).toEqual(['5Y', '3X']);
    expect(page.page.total).toBe(5);
  });

  it('q 는 품목코드 · 품목명 일부로 찾고 전체 건수도 찾은 것만 센다', async () => {
    const byCode = await pending({ q: `${PREFIX}-x`.toLowerCase(), size: 1 });
    expect(tags(byCode.items)).toEqual(['3X']);
    expect(byCode.page.total).toBe(2);
    expect(tags((await pending({ q: '볼트' })).items)).toEqual(['5Y']);
  });

  it('출고 요청이 없는 추적 W/O 의 자재도 모자란 양이 나온다', async () => {
    const plantId = await fx.plant('T');
    const prod = await fx.warehouse(plantId, 'T-PROD');
    const line = await fx.line('T', 'T-L', await fx.department('T-D', [prod.warehouseId]));
    await prisma.operation_policy.create({
      data: { policy_code: 'BACKFLUSH_WAREHOUSE', plant_id: plantId, value_text: `${PREFIX}-T-PROD`, effective_from: new Date('2026-01-01') },
    });
    const bom = await prisma.bom.create({
      data: { parent_item_id: fx.ids.fg, bom_code: `${PREFIX}-BOM-TR`, bom_version: 1, status_code: 'CONFIRMED', effective_from: new Date('2026-01-01T00:00:00.000Z'),
        base_qty: 1, base_uom_id: fx.ids.uom, bom_component: { create: [{ component_item_id: fx.items.X, required_qty: 2, uom_id: fx.ids.uom, sequence_no: 1 }] } },
    });
    const planId = await fx.plan(plantId, 'T-TR', fx.ids.unit);
    await prisma.production_plan.update({ where: { production_plan_id: planId }, data: { created_automatically: true, bom_id: bom.bom_id } });
    const productionDate = fx.nextWeekday('T', 3);
    const id = await fx.workOrder({ plantKey: 'T', lineId: line, operation: 'XYZ', productionDate, planId });
    await prisma.work_order.update({ where: { work_order_id: id }, data: { order_qty: 10, status_code: 'RELEASED' } });
    await fx.stock(await fx.warehouse(plantId, 'T-MAT', 'MATERIAL'), 'X', 5);
    await pendingLot(plantId, 'T1', 'X');

    expect(await prisma.material_issue_request.count({ where: { work_order_id: id } })).toBe(0);
    expect(await shortage('T1', plantId)).toEqual([15, issueWorkDate(productionDate, await weeklyWorkingDays(prisma, plantId, localDate(new Date(), HANOI)), 2)]);
  });

  describe('라벨 발행 · 입하 목록 — 받은 LOT 을 뺀다', () => {
    let plantId: bigint;
    let supplierId: bigint;
    let mat: Place;
    let due: string;
    const orders: Record<string, bigint> = {};
    let seq = 0;

    beforeAll(async () => {
      plantId = await fx.plant('R');
      const prod = await fx.warehouse(plantId, 'R-PROD');
      mat = await fx.warehouse(plantId, 'R-MAT', 'MATERIAL');
      const line = await fx.line('R', 'R-L', await fx.department('R-D', [prod.warehouseId]));
      const productionDate = fx.nextWeekday('R', 2);
      await fx.release(await fx.workOrder({ plantKey: 'R', lineId: line, operation: 'XYZ', productionDate })).expect(200);
      due = issueWorkDate(productionDate, await weeklyWorkingDays(prisma, plantId, localDate(new Date(), HANOI)), 2);
      supplierId = (await prisma.partner.create({ data: { partner_code: `${PREFIX}-S`, partner_name: '공급사' } })).partner_id;
      orders.R = await order(plantId, 'R');
      orders.P1 = await order(fx.ids.p1, 'P1');
    });

    afterEach(clearReceived);
    afterAll(async () => {
      const own = { purchase_order: { purchase_order_no: { startsWith: PREFIX } } };
      await prisma.purchase_order_line.deleteMany({ where: own });
      await prisma.purchase_order.deleteMany({ where: own.purchase_order });
      await prisma.partner.delete({ where: { partner_id: supplierId } });
    });

    async function order(plant: bigint, key: string): Promise<bigint> {
      return (await prisma.purchase_order.create({
        data: { purchase_order_no: `${PREFIX}-PO-${key}`, supplier_id: supplierId, business_unit_id: fx.ids.unit, plant_id: plant, order_date: new Date('2026-12-01'),
          status_code: 'CONFIRMED',
          purchase_order_line: { create: (['X', 'Y', 'Z'] as const).map((item, i) => ({ line_no: i + 1, item_id: fx.items[item], ordered_qty: 1000, uom_id: fx.ids.uom })) } },
      })).purchase_order_id;
    }

    /** 공장 R 이 받은 LOT 하나 — `inbound` 는 입하 LOT 의 상태. */
    async function received(item: ItemKey, qty: number, inbound: 'RECEIVING' | 'RECEIVED', status: string, cancelled = false): Promise<bigint> {
      seq += 1;
      const now = new Date();
      const header = await prisma.inbound_receipt.create({
        data: { inbound_receipt_no: `${PREFIX}-IR${seq}`, supplier_id: supplierId, plant_id: plantId, receipt_datetime: now, status_code: cancelled ? 'CANCELLED' : 'REGISTERED' },
      });
      const line = await prisma.inbound_receipt_line.create({
        data: { inbound_receipt_id: header.inbound_receipt_id, line_no: 1, item_id: fx.items[item], received_qty: qty, uom_id: fx.ids.uom,
          supplier_lot_missing: false, supplier_lot_label_attached: true, inspection_required: true, status_code: 'REGISTERED' },
      });
      const inboundLot = await prisma.inbound_lot.create({
        data: { inbound_lot_no: `${PREFIX}-IL${seq}`, plant_id: plantId, item_id: fx.items[item], supplier_id: supplierId, uom_id: fx.ids.uom, status_code: inbound,
          receiving_date: now, open_since_date: now, received_closed_at: inbound === 'RECEIVED' ? now : null, erp_send_mode_code: 'ON_FINALIZE',
          inbound_receipt_line_id: line.inbound_receipt_line_id },
      });
      const { lot_id: lotId } = await prisma.lot.create({
        data: { lot_no: `${PREFIX}-R${seq}`, item_id: fx.items[item], lot_type_code: 'MATERIAL', plant_id: plantId, initial_qty: qty, uom_id: fx.ids.uom,
          source_type_code: 'INBOUND_RECEIPT_LINE', source_id: line.inbound_receipt_line_id, inbound_lot_id: inboundLot.inbound_lot_id, status_code: status },
      });
      // 검사 대상을 받으면 코어가 수입검사 대기 보류를 건다(`inbound-lot-register.ts`).
      if (status === 'INSPECTION_PENDING') {
        await prisma.lot_hold.create({ data: { lot_id: lotId, reason_code: 'INCOMING_INSPECTION_WAIT', status_code: 'HELD', held_by: fx.ids.user, held_at: now } });
      }
      return lotId;
    }

    async function clearReceived(): Promise<void> {
      const lots = { lot_no: { startsWith: `${PREFIX}-R` } };
      const receipts = { inbound_receipt_no: { startsWith: PREFIX } };
      await prisma.goods_receipt_line.deleteMany({ where: { lot: lots } });
      await prisma.goods_receipt.deleteMany({ where: { goods_receipt_no: { startsWith: PREFIX } } });
      await prisma.inventory_balance.deleteMany({ where: { lot: lots } });
      await prisma.lot_hold.deleteMany({ where: { lot: lots } });
      await prisma.lot.deleteMany({ where: lots });
      await prisma.inbound_lot.deleteMany({ where: { inbound_lot_no: { startsWith: PREFIX } } });
      await prisma.inbound_receipt_line.deleteMany({ where: { inbound_receipt: receipts } });
      await prisma.inbound_receipt.deleteMany({ where: receipts });
    }

    async function linesOf(path: string, query: Record<string, string | number>): Promise<(Row & { purchaseOrderNo: string })[]> {
      const res = await request(app.getHttpServer()).get(path).query(query).set('Cookie', fx.replenishmentCookie).expect(200);
      const validate = contractValidator('logistics-01자재창고.json', `GET ${path.slice('/api'.length)}`);
      expect(validate(res.body)).toBe(true);
      return res.body.items as (Row & { purchaseOrderNo: string })[];
    }
    /** 두 목록이 같은 값을 낸다 — X · Y · Z 순. */
    async function shortages(): Promise<[number, string | null][]> {
      const query = { plantId: Number(plantId), purchaseOrderId: Number(orders.R) };
      const [labels, inbound] = [await linesOf(LABEL_LINES, query), await linesOf(PO_LINES, query)];
      const values = labels.map((row): [number, string | null] => [row.shortageQty, row.shortageDate]);
      expect(inbound.map((row) => [row.shortageQty, row.shortageDate])).toEqual(values);
      return values;
    }

    it('입하 마감 전 · IQC 대기 · 적치 대기 LOT 을 받은 것으로 보고 뺀다 — 다 받았으면 날짜도 없다', async () => {
      expect(await shortages()).toEqual([[20, due], [10, due], [10, due]]);
      await received('X', 3, 'RECEIVING', 'INSPECTION_PENDING');
      await received('X', 4, 'RECEIVED', 'INSPECTION_PENDING');
      await received('X', 2, 'RECEIVED', 'NORMAL');
      await received('Y', 10, 'RECEIVED', 'NORMAL');
      expect(await shortages()).toEqual([[11, due], [0, null], [10, due]]);
      // 적치 대기 목록은 빼지 않는다 — 적치하면 풀릴 부족이다.
      expect((await pending({}, plantId)).items.map((row) => [row.itemCode, row.shortageQty])).toEqual([[`${PREFIX}-X`, 20], [`${PREFIX}-Y`, 10]]);
    });

    it('불합격 · 보류 LOT 은 빼지 않고, IQC 불합격이 나오면 다시 모자란다', async () => {
      const waiting = await received('X', 5, 'RECEIVED', 'INSPECTION_PENDING');
      const held = await received('Y', 6, 'RECEIVED', 'NORMAL');
      await prisma.lot_hold.create({ data: { lot_id: held, reason_code: 'ETC', status_code: 'HELD', held_by: fx.ids.user, held_at: new Date() } });
      expect(await shortages()).toEqual([[15, due], [10, due], [10, due]]);
      await prisma.lot.update({ where: { lot_id: waiting }, data: { status_code: 'DEFECTIVE' } });
      expect(await shortages()).toEqual([[20, due], [10, due], [10, due]]);
    });

    it('적치한 LOT 은 재고로만 센다 — 받은 양으로 또 빼지 않는다', async () => {
      const lotId = await received('X', 5, 'RECEIVED', 'NORMAL');
      const receipt = await prisma.goods_receipt.create({
        data: { goods_receipt_no: `${PREFIX}-GR`, receipt_type_code: 'PURCHASE', plant_id: plantId, warehouse_id: mat.warehouseId, receipt_datetime: new Date(), status_code: 'POSTED' },
      });
      await prisma.goods_receipt_line.create({
        data: { goods_receipt_id: receipt.goods_receipt_id, line_no: 1, item_id: fx.items.X, lot_id: lotId, receipt_qty: 5, uom_id: fx.ids.uom,
          quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', destination_location_id: mat.locationId },
      });
      await prisma.inventory_balance.create({
        data: { legal_entity_id: fx.ids.entity, business_unit_id: fx.ids.unit, plant_id: plantId, warehouse_id: mat.warehouseId, location_id: mat.locationId, item_id: fx.items.X,
          lot_id: lotId, quality_status_code: 'NORMAL', inventory_status_code: 'AVAILABLE', ownership_type_code: 'OWNED', on_hand_qty: 5, uom_id: fx.ids.uom },
      });
      expect((await shortages())[0]).toEqual([15, due]);
    });

    it('취소한 입하의 LOT 은 빼지 않는다', async () => {
      await received('X', 5, 'RECEIVED', 'NORMAL', true);
      expect((await shortages())[0]).toEqual([20, due]);
    });

    it('여러 공장의 발주가 섞인 입하 목록은 줄마다 자기 공장 값을 낸다', async () => {
      const rows = await linesOf(PO_LINES, { supplierId: Number(supplierId) });
      expect(rows.map((row) => [row.purchaseOrderNo.slice(PREFIX.length + 4), row.shortageQty, row.shortageDate])).toEqual([
        // P1 은 적치 대기 LOT(3X · 5Y)이 10 씩 있다.
        ['P1', 45, due2], ['P1', 0, null], ['P1', 0, null],
        ['R', 20, due], ['R', 10, due], ['R', 10, due],
      ]);
    });
  });
});
